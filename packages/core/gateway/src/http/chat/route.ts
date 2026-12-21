/**
 * 池路由解析：把请求里的裸模型名解析成候选渠道序列。
 *
 * 关键约束：
 *   - 只放行注册表 `expose` 开放的裸模型名：不在开放集合一律 400（**请求问题**）
 *   - 候选渠道由 `poolCandidates()` 按账号池剩余额度降序排好（网关挑渠道，客户端不指定）
 *   - 未登录 / 账号池无健康账号的渠道不进路由；全部不可用时回 503（**可用性问题**）
 *   - 渠道冷却只影响排序候选的剔除；模型级偏好在**池内仍有可用账号**时保持锁定
 *
 * 铁律：只读渠道目录与账本，不发上游请求。
 */

import type { ServerResponse } from "node:http";

import { activeAccountHealth, hasUsableAccount } from "../../runtime/account-pool.js";
import { getRequestLog, noteRequestRoute, type RouteSkipReason } from "../../runtime/log-store.js";
import { poolCandidates, type PoolCandidate } from "../../pool/pool-targets.js";
import { channelContextWindowOf } from "../../pool/model-registry.js";
import { resolveInboundModel } from "../../pool/inbound-model.js";
import { preferredChannelOf } from "../../pool/model-prefs.js";
import { isCooling, maybeRefreshBilling } from "../../pool/pool-usage.js";
import { maxPoolAttempts } from "./candidates.js";
import { loadCredentialSafe } from "./queue.js";
import { writeJsonError } from "./errors.js";

/** 一次请求的路由结果。 */
export interface PoolRoute {
  /** 规范模型名（注册表在册名，已过 `expose` 放行）。 */
  target: string;
  /** 本次要试的候选（已排除未登录、无健康账号、冷却、窗口不足与条数超限），按剩余额度降序。 */
  attempts: PoolCandidate[];
}

/** `resolvePoolRoute` 的可选输入（省略时不做对应过滤，保持既有行为）。 */
export interface RouteInput {
  /** 请求的消息条数：超过渠道声明的 `maxMessages()` 时跳过该候选。 */
  messageCount?: number;
  /** 输入 token 估算。 */
  estimateInput: number;
}

/**
 * 解析模型名 → 候选渠道序列；**已应答**（400 / 503）时返回 null。
 *
 * 口径：
 * - 模型名先过入站解析（`resolveInboundModel`：剥 `modelmux/` 前缀与 `[1m]` 后缀、
 *   别名归并到 canonical），解析不出 → 400
 * - 没有任何渠道供给这个模型 → 400（模型没货，换模型是客户端的决定）
 * - 候选渠道全都登录不了 → 503（**可用性问题**：没登录）
 * - 输入估算超过候选渠道窗口的渠道跳过；全部超窗 → 400 `input_exceeds_context`
 *   （硬事实，不参与冷却回退 —— 回退把超窗渠道放回来也一定失败）
 * - 消息条数超过渠道声明的 `maxMessages()` 的渠道跳过（同上：换一家本来能跑）
 */
export function resolvePoolRoute(
  model: string,
  input: number | RouteInput,
  res: ServerResponse,
  logger: (m: string) => void,
): PoolRoute | null {
  const estimateInput = typeof input === "number" ? input : input.estimateInput;
  const messageCount = typeof input === "number" ? undefined : input.messageCount;
  maybeRefreshBilling(logger); // 账单额度到期就在后台刷，不阻塞本次请求

  const resolved = resolveInboundModel(model);
  if (!resolved.target) {
    writeJsonError(res, 400, "unknown_model", resolved.error ?? `unknown model ${model}`);
    return null;
  }
  const target = resolved.target;
  // 日志的 model 统一写规范名（客户端写别名也归并）；cid 在候选被实际下发时写
  const reqLog = getRequestLog(res);
  if (reqLog) reqLog.model = target;

  const candidates = poolCandidates(target);
  if (candidates.length === 0) {
    writeJsonError(
      res,
      400,
      "unknown_model",
      `no channel provides ${target} (catalog may not be ready; see GET /v1/models)`,
    );
    return null;
  }

  // 选候选：**未登录的渠道直接退出路由**（凭据读不出 ⇒ 不可能成功，只会白耗一次
  // 尝试预算）；其余按剩余额度降序（`poolCandidates` 已排好），冷却中的渠道硬排除
  // （额度耗尽，等窗口刷新），全部冷却时回退完整候选 —— 冷却只是短暂状态，
  // 服务不能因此不可用。凭据读取的「真实故障」（文件损坏等，非未登录）逐渠道记日志
  // 并剔除：不能静默当未登录（误导用户去 login），也不该整条请求 500。
  // 剔除原因逐条留痕：只写进访问日志（`RouteTrace`），不复用上面的 logger ——
  // 逐请求输出会在冷却窗口里刷屏，而「为什么走了这家」恰恰只有事后才需要
  const skipped: Array<{ cid: string; why: RouteSkipReason }> = [];
  const authed = candidates.filter((c) => {
    try {
      if (loadCredentialSafe(c.channel) === null) {
        skipped.push({ cid: c.cid, why: "auth" });
        return false;
      }
      return true;
    } catch (err) {
      logger(`pool: credential load failed (channel ${c.cid}): ${String(err)}`);
      // 读盘故障不是「未登录」：日志筛选与展示要能区分（Logs 页「凭据读取失败」），
      // 否则用户照「未登录」提示去重新登录，修不了权限 / 占用类问题
      skipped.push({ cid: c.cid, why: "cred_error" });
      return false;
    }
  });
  if (authed.length === 0) {
    writeJsonError(
      res,
      503,
      "not_authenticated",
      `no available channel for ${target}（该模型的候选渠道当前都不可用）`,
    );
    return null;
  }
  // 凭据失效（`unauthorized`）是**终态**：token 已被上游撤销，换账号 / 重登之前
  // 重试永远不会成功 —— 与冷却一致地提前剔除，省掉每次请求白跑一趟这条候选
  // （有的渠道令牌失效后仍因「额度最多」排在候选首位，每个请求先撞一次它的
  // 鉴权错误才落到下一个渠道）。
  // `error`（熔断）**不剔除**：它有半开试探时刻，到点必须放行一次自检。
  // 上下文窗口过滤：输入估算超过渠道窗口的候选直接跳过。窗口数据缺失（undefined）
  // 不过滤 —— 没有数据不能当没有能力。**强于冷却回退**：输入超窗是硬事实，回退把
  // 超窗渠道放回来也一定失败，所以过滤基于 authed、兜底范围也是 authed 减去超窗
  // （unauthorized 渠道保持原有回退语义 —— 服务可用性优先于终态判定）。
  const contextOk = authed.filter((c) => {
    const window = channelContextWindowOf(target, c.cid);
    if (window === undefined || estimateInput <= 0) return true;
    if (estimateInput > window) {
      logger(`pool: skip ${c.cid} for ${target}: estimated input ${estimateInput} > context ${window}`);
      skipped.push({ cid: c.cid, why: "window" });
      return false;
    }
    return true;
  });
  if (contextOk.length === 0 && authed.length > 0) {
    writeJsonError(
      res,
      400,
      "input_exceeds_context",
      `estimated input ${estimateInput} tokens exceeds every candidate channel's context window for ${target}`,
    );
    return null;
  }
  // 消息条数上限：渠道声明的硬上限（如 CodeBuddy 511 条）。与窗口同理是**渠道能力**，
  // 不是用户输入非法 —— 换一家本来能跑，故在选路阶段剔除，不让长会话先白撞一次上游。
  const fit = contextOk.filter((c) => {
    if (messageCount === undefined || messageCount <= 0) return true;
    const limit = c.channel.upstream.maxMessages?.();
    if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) return true;
    if (messageCount > limit) {
      logger(`pool: skip ${c.cid} for ${target}: ${messageCount} messages > upstream limit ${limit}`);
      skipped.push({ cid: c.cid, why: "messages" });
      return false;
    }
    return true;
  });
  if (fit.length === 0 && contextOk.length > 0) {
    writeJsonError(
      res,
      400,
      "input_exceeds_context",
      `${messageCount ?? 0} messages exceeds every candidate channel's per-request message limit for ${target}`,
    );
    return null;
  }

  // 两层剔除：`healthy` 只剔终态（凭据失效），`available` 再剔渠道级瞬时冷却。
  // 分成两层是为了让模型级偏好能复核后者 —— 渠道冷却只是「刚失败过」的回退信号，
  // 不等于整家不能服务。
  const healthy = fit.filter((c) => {
    if (activeAccountHealth(c.cid) === "unauthorized") {
      skipped.push({ cid: c.cid, why: "unauthorized" });
      return false;
    }
    return true;
  });
  const available = healthy.filter((c) => {
    if (isCooling(c.cid)) {
      skipped.push({ cid: c.cid, why: "cooling" });
      return false;
    }
    return true;
  });
  // 模型级偏好是**锁定**而不是「置顶」：用户表达的是「这个模型只走这家」。
  // 顺延的条件是「整家真不可用」—— 凭据终态、池里没有任何可用账号、渠道关闭 / 未注册；
  // 渠道级瞬时冷却（`noteFailure` 的 60 秒回退）**不构成**顺延理由，只要池里还有可用账号
  // 就守住锁定，由账号轮换去避开坏账号。否则多账号池会被一次上游抖动整家踢出 60 秒
  //（实测 2026-12-21：本机 DNS 中断把全部渠道打成冷却，锁了 loomy 却顺延到额度耗尽的
  // raccoon，用户看到「锁了还跑到别家」）。
  const preferred = preferredChannelOf(target);
  const findPreferred = (list: PoolCandidate[]): PoolCandidate | null =>
    preferred === null
      ? null
      : list.find((c) => c.cid.toLowerCase() === preferred.toLowerCase()) ?? null;
  let pinned = findPreferred(available);
  if (pinned === null) {
    const coolingPreferred = findPreferred(healthy);
    if (coolingPreferred !== null && hasUsableAccount(coolingPreferred.cid)) {
      pinned = coolingPreferred;
      // 复核通过：它没被终态剔掉，只是瞬时冷却，不该记成「已跳过」
      const at = skipped.findIndex((s) => s.cid === coolingPreferred.cid && s.why === "cooling");
      if (at >= 0) skipped.splice(at, 1);
    }
  }
  if (pinned !== null) {
    logger(`pool: pinned ${pinned.cid} for ${target}（模型级偏好：只走这一家）`);
  } else if (preferred !== null && available.length > 0) {
    logger(
      `pool: preferred channel ${preferred} unusable for ${target}（无可用账号 / 凭据失效 / 未注册）；顺延到其余候选`,
    );
  }
  const attempts = (pinned !== null ? [pinned] : available.length > 0 ? available : fit).slice(
    0,
    maxPoolAttempts(),
  );
  if (available.length === 0 && pinned === null) {
    // 只记录异常路径：候选被过滤属设计内行为，逐请求输出会在冷却窗口内产生大量重复日志
    logger(
      `pool: all ${authed.length} logged-in candidate(s) unavailable (cooling down or unauthorized) (${target}); falling back to retry`,
    );
  }
  // 选路快照：候选顺序 + 实际尝试 + 剔除原因。冷却回退时注释掉的那批会在 `skipped` 里
  // 表现为 cooling，正是事后要看的「当时为什么没走它」
  noteRequestRoute(res, {
    est: estimateInput,
    candidates: candidates.map((c) => c.cid),
    attempts: attempts.map((c) => c.cid),
    skipped,
  });
  return { target, attempts };
}
