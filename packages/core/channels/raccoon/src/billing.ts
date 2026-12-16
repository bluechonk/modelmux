/**
 * Raccoon 额度：只读余额、每日积分领取状态与登录奖励。
 *
 * 关键约束（端点/字段/实测见 docs/channels/raccoon/PROTOCOL.md）：
 *   - 每日积分自 2026-12-09 只能网页端手动领（含滑块验证）：只读 `daily_point_claim`，不代领。
 *   - 「今天」按北京时间（UTC+8 零点）判定，跟机器时区走会让账单整体错位。
 *   - 登录奖励是幂等一次性端点，不与签到混跑；「查不到」不得显示成 0（缺字段即抛错）。
 *   - 401/403 或业务码 200003 必须先续期一次再判「未登录」：`getJson` 把它们当普通返回，
 *     续期判定只能由 `getJsonAuthed` 按状态码做。
 *
 * 铁律：高频路径（如打开面板）绝不触碰写端点。
 */

import * as cred from "./cred.js";
import * as upstream from "./upstream.js";

/** 额度单位。 */
const UNIT = "积分";

/** 登录奖励的伪 campaign id（本地编排用，服务端没有这个字段）。 */
const LOGIN_REWARD_CAMPAIGN_ID = "desktop-login-reward";

/** 默认额度（服务端只回 `granted` 与 `popup.points` 时兜底展示）。 */
const LOGIN_REWARD_POINTS = 3000;

/** 已领判据：账单里存在这条记录（`biz_type` + `event_name` 缺一不可）。 */
const REWARD_BIZ_TYPE = "reward_grant";
const REWARD_EVENT_NAME = "桌面端登录奖励";

/** 额度查询/领取失败。 */
export class CreditsError extends Error {
  override name = "CreditsError";
}

interface CreditPackage {
  name: string;
  remain: number;
  size: number;
  used: number;
  unit: string;
  days_left: number | null;
  [key: string]: unknown;
}

interface CreditsResult {
  ok: true;
  total: {
    remain: number;
    size: number;
    used: number;
    unit: string;
    remain_percent: number;
    /** 上游只给剩余，没有总量 → 显式标记 size 是回填值。 */
    size_known: boolean;
  };
  packages: CreditPackage[];
  claimable: Array<Record<string, unknown>>;
}

function num(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function headers(c: cred.Credentials, platform: boolean): Record<string, string> {
  return upstream.buildHeaders(
    { accessToken: c.accessToken, officeIdentity: c.officeIdentity },
    { jsonBody: false, platform },
  );
}

async function getJson(
  url: string,
  c: cred.Credentials,
  platform = false,
  timeoutMs = 20_000,
): Promise<{ status: number; code: number; data: Record<string, unknown>; message: string }> {
  let resp: Response;
  try {
    resp = await fetch(url, { headers: headers(c, platform), signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new CreditsError(`Request ${url} failed: ${String(err)}`);
  }
  let payload: unknown = null;
  try {
    payload = await resp.json();
  } catch {
    /* 非 JSON（网关错误页）→ 由状态码推导 */
  }
  const record = isRecord(payload) ? payload : {};
  const code =
    typeof record["code"] === "number" ? (record["code"] as number) : resp.status >= 400 ? resp.status : 0;
  const data = isRecord(record["data"]) ? (record["data"] as Record<string, unknown>) : {};
  return { status: resp.status, code, data, message: cred.envelopeMessage(payload) };
}

/** 上游拒绝了访问令牌：HTTP 401/403 或业务码 200003（`authorization_verify_error`）。 */
function isAuthRejected(status: number, code: number): boolean {
  return status === 401 || status === 403 || code === 200003;
}

/**
 * 带续期的读取：401/403/200003 时**续期一次并重试**，仍被拒才抛 `NotLoggedInError`。
 *
 * 为什么必须按状态码判而不是靠 `getJson` 抛错：`getJson` 把非 JSON 与错误码都收成
 * 普通返回值（它要给调用方判定业务码的自由），永远不会抛 `NotLoggedInError` ——
 * 在它外面包 `catch (err instanceof NotLoggedInError)` 是**死分支**，token 过期后
 * 既不续期也不报未登录，只能等用户手工重登（实测 2026-11-25）。
 */
async function getJsonAuthed(
  url: string,
  c: cred.Credentials,
  options: { platform?: boolean; timeoutMs?: number; refreshOn401?: boolean } = {},
): Promise<{ result: Awaited<ReturnType<typeof getJson>>; credential: cred.Credentials }> {
  const { platform = false, timeoutMs = 20_000, refreshOn401 = true } = options;
  const result = await getJson(url, c, platform, timeoutMs);
  if (!isAuthRejected(result.status, result.code)) return { result, credential: c };
  // 只对「凭据失效」续期：网络超时 / 5xx 也走这条会让 refresh_token 被上游轮换一次
  // （一次抖动就换票），且续期失败会盖掉原始的额度错误。
  if (!refreshOn401) throw new cred.NotLoggedInError("Raccoon rejected the access token (401/403 or code 200003)");
  const refreshed = await cred.refresh(c); // 续期失败会抛（终态），交由调用方提示重新登录
  const retry = await getJson(url, refreshed, platform, timeoutMs);
  if (isAuthRejected(retry.status, retry.code)) {
    throw new cred.NotLoggedInError("Raccoon rejected the access token (401/403 or code 200003)");
  }
  return { result: retry, credential: refreshed };
}

/**
 * 查余额（**只读**）。
 *
 * 各池**分开作 package**：奖励积分 / 每日积分 / 会员积分（**仅 > 0 时才加**）/ 充值积分。
 */
export async function fetchCredits(
  options: { refreshOn401?: boolean; credential?: cred.Credentials } = {},
): Promise<CreditsResult> {
  const { refreshOn401 = true } = options;
  const initial = options.credential ?? cred.load(); // 未登录 → NotLoggedInError
  const { result, credential: c } = await getJsonAuthed(upstream.balanceUrl(), initial, { refreshOn401 });
  if (result.code !== 0) {
    throw new CreditsError(`Balance query failed: code=${result.code} ${result.message}`);
  }

  // `total_chargeable_points` 优先：它含企业加油包等全部可计费额度，选路按账号池剩余
  // 额度排序，取 `available_points` 会漏掉这部分而提前判账号耗尽。回退字段是给
  // 老响应形态留的（两个参考实现同为这个优先级）。
  const available =
    num(result.data["total_chargeable_points"]) ?? num(result.data["available_points"]);
  if (available === null) {
    // 形状不对 → 抛错，绝不显示成 0
    throw new CreditsError(
      "Balance response has neither total_chargeable_points nor available_points (bad shape; not shown as 0)",
    );
  }

  const pools: Array<[string, number | null]> = [
    ["奖励积分", num(result.data["reward_points"])],
    ["每日积分", num(result.data["daily_points"])],
    ["会员积分", num(result.data["monthly_points"])],
    ["充值积分", num(result.data["topup_points"])],
  ];
  const packages: CreditPackage[] = [];
  for (const [name, value] of pools) {
    // 会员积分仅 > 0 时才出现（其余池恒显示，0 也是有意义的「本池为空」）
    if (name === "会员积分" && !(value !== null && value > 0)) continue;
    const amount = value ?? 0;
    packages.push({
      name,
      remain: round2(amount),
      size: round2(amount),
      used: 0,
      unit: UNIT,
      // 各池没有到期日概念 → 不编造天数
      days_left: null,
    });
  }

  const claimable: Array<Record<string, unknown>> = [];
  if (!(await loginRewardClaimed(c))) {
    claimable.push({
      campaign_id: LOGIN_REWARD_CAMPAIGN_ID,
      label: "桌面端登录奖励",
      amount: LOGIN_REWARD_POINTS,
    });
  }

  return {
    ok: true,
    total: {
      remain: round2(available),
      // 上游只给剩余：size 记作剩余、used 不编造
      size: round2(available),
      used: 0,
      unit: UNIT,
      remain_percent: available > 0 ? 100 : 0,
      size_known: false,
    },
    packages,
    claimable,
  };
}

/**
 * 查奖励是否已领。
 *
 * 判据：存在 `biz_type === 'reward_grant'` **且** `event_name === '桌面端登录奖励'` 的记录。
 *
 * **不能靠 `balance` 推断** —— 余额是多个来源的合计；
 * **不能只按 `biz_type === 'reward_grant'` 判定** —— 「新人注册礼包」也是 `reward_grant`；
 * 服务端没有单独的奖励状态端点，故只能查账单明细；
 * 查询失败时**保守返回 `claimed: false`**（宁可多显示一次领取按钮）。
 */
async function loginRewardClaimed(c?: cred.Credentials): Promise<boolean> {
  let credential: cred.Credentials;
  try {
    credential = c ?? cred.load();
  } catch {
    return false;
  }
  try {
    // 只读旁路：`fetchCredits` 传进来的是**已续期过**的凭据，这里再续一次只会多轮换
    // 一次 refresh_token，故 refreshOn401=false（被拒即抛，由下面的 catch 保守判「未领」）。
    const { result } = await getJsonAuthed(upstream.billsUrl(), credential, { refreshOn401: false });
    if (result.code !== 0) return false;
    const items = result.data["items"];
    if (!Array.isArray(items)) return false;
    return items.some(
      (item) =>
        isRecord(item) &&
        item["biz_type"] === REWARD_BIZ_TYPE &&
        item["event_name"] === REWARD_EVENT_NAME,
    );
  } catch {
    return false;
  }
}

// ── 每日积分领取（`setting_info` 的 daily_point_claim；上游已改为网页端手动领取）──────

/**
 * `setting_info.data.daily_point_claim` 的归一（纯函数，导出仅供测试）。
 *
 * 上游 2026-12-09 起不再「调触发器就发放」：每日积分要在网页端点「领取积分」并过
 * 阿里云滑块验证。这个字段是唯一权威判据 —— 实测 `{enabled: true, status:
 * "claimable", points: 300}`；`status: "claimed"` 表示今天已领。
 */
export interface DailyPointClaim {
  /** 活动是否开启（`enabled: false` = 上游今天没开这个活动）。 */
  enabled: boolean;
  /** 今天可领且还没领。 */
  claimable: boolean;
  /** 今天已领。 */
  claimedToday: boolean;
  /** 当日额度（`null` = 上游没给数字，不猜）。 */
  points: number | null;
}

export function parseDailyPointClaim(data: Record<string, unknown>): DailyPointClaim | null {
  const raw = data["daily_point_claim"];
  if (!isRecord(raw)) return null;
  const status = typeof raw["status"] === "string" ? raw["status"].trim().toLowerCase() : "";
  return {
    enabled: raw["enabled"] !== false,
    claimable: status === "claimable" || status === "available",
    claimedToday: status === "claimed" || status === "done" || status === "finished",
    points: num(raw["points"]),
  };
}

/** 读 `setting_info`（`platform` 头必需），返回 `data` 对象。 */
async function fetchSettingInfo(c?: cred.Credentials): Promise<Record<string, unknown>> {
  const credential = c ?? cred.load();
  const { result } = await getJsonAuthed(upstream.settingInfoUrl(), credential, {
    platform: true,
    timeoutMs: 25_000,
  });
  if (result.status >= 400 || result.code !== 0) {
    throw new CreditsError(`setting_info failed: HTTP ${result.status} code=${result.code} ${result.message}`);
  }
  return result.data;
}

// ── 签到 / 领取能力（共享层 CLI 的 `<cid> checkin` 用；见 SigninModule 契约）─────────

import type { QuotaPeriod, SigninModule } from "@modelmux/gateway";
import { isRecord } from "@modelmux/gateway";

/**
 * 每日积分（`<cid> checkin`）。
 *
 * 上游 2026-12-09 起把每日积分改成**网页端手动领取**（含阿里云滑块验证，见
 * PROTOCOL §6.2）：`setting_info` 不再发放，只回报 `daily_point_claim` 状态。因此：
 *
 *   - `status()` 按该字段报「可领 / 已领」，`claimable` 恒为 `false` —— 它的语义是
 *     「网关**不能**代领」；置 `true` 会让自动签到去调 `claim()`、连记失败并当日熔断
 *   - `claim()` 不再调触发器假装成功：那会在共享层台账里写进假签到（2026-12-16 实测
 *     触发回 200 但账单无入账，旧实现连续多日报 `ok: true`）
 *   - 人工入口由 summary 直接给出，不代替用户过验证码
 */

/** 每日发放额（积分）：PROTOCOL §6.1 账单实测的固定值（上游没给数字时报它）。 */
const RACCOON_DAILY_POINTS = 300;

/**
 * 每日积分人工领取入口。
 *
 * 上游 2026-12-09 起领取动作绑在网页端「领取积分」按钮上（滑块验证与领取在同一个
 * 官方回调里完成），纯 token 调不出结果 —— 见 PROTOCOL §6.2。
 */
export const MANUAL_CLAIM_URL = "https://xiaohuanxiong.com/work";

export const signin: SigninModule = {
  async status() {
    const c = cred.load(); // 未登录时抛 NotLoggedInError：别把"没登录"显示成"可领"
    let claim: DailyPointClaim | null;
    try {
      claim = parseDailyPointClaim(await fetchSettingInfo(c));
    } catch (err) {
      // 查不到 ≠ 没领 —— 报「不知道」，不报「可领」
      return {
        claimable: null,
        claimedToday: null,
        daily: true,
        summary: `领取状态查询失败，今日是否已签未知（${String(err)}）`,
      };
    }
    if (claim === null) {
      return {
        claimable: null,
        claimedToday: null,
        daily: true,
        summary: "上游未回报 daily_point_claim，无法判断今日领取状态",
      };
    }
    const amount = claim.points ?? RACCOON_DAILY_POINTS;
    if (claim.claimedToday) {
      return {
        claimable: false,
        claimedToday: true,
        daily: true,
        summary: `今日已领取 ${amount} 积分`,
        reward: { amount, unit: UNIT },
      };
    }
    if (claim.claimable) {
      return {
        claimable: false,
        claimedToday: false,
        daily: true,
        dailyReward: { amount, unit: UNIT },
        summary: `今日 ${amount} 积分可领，需在网页端手动领取（含滑块验证）：${MANUAL_CLAIM_URL}`,
      };
    }
    return {
      claimable: false,
      claimedToday: false,
      daily: true,
      summary: claim.enabled ? "上游今天没有可领的每日积分" : "上游未开启每日积分活动",
    };
  },
  async claim() {
    let c: cred.Credentials;
    try {
      c = cred.load();
    } catch (err) {
      return { ok: false, summary: String(err) };
    }
    let claim: DailyPointClaim | null;
    try {
      claim = parseDailyPointClaim(await fetchSettingInfo(c));
    } catch (err) {
      return { ok: false, summary: `领取状态查询失败: ${String(err)}` };
    }
    if (claim === null) {
      return {
        ok: false,
        summary: `上游未回报 daily_point_claim，请在 ${MANUAL_CLAIM_URL} 手动确认并领取`,
      };
    }
    const amount = claim.points ?? RACCOON_DAILY_POINTS;
    if (claim.claimedToday) {
      return { ok: true, summary: `今日已领取 ${amount} 积分`, reward: { amount, unit: UNIT } };
    }
    if (claim.claimable) {
      // 上游要求人工过阿里云滑块：这里绝不能返回 ok，否则共享层台账会记成「今天已签」
      return {
        ok: false,
        summary: `今日 ${amount} 积分需在网页端手动领取（含滑块验证）：${MANUAL_CLAIM_URL}`,
      };
    }
    return { ok: false, summary: "上游今天没有可领的每日积分" };
  },
};

// ── 额度周期（`BillingModule.quotaPeriod`，供共享层展示与冷却截止时间）────────

/**
 * 每日积分发放额（积分）。
 *
 * **本机实测值**：本地签到台账连续多日记到 300（`balance.before → after` 为
 * 261 → 561、565 → 865 等，`rewardSource: "channel"`，即账单里的当日入账额；
 * 2026-11-07 起每天一次）。此前 2026-11-07 单次探测拿不到样本（`setting_info`
 * 的 `point_grant_popups` 为空、账单未见入账），故曾按 `[参考]` 记 —— 现状见
 * `docs/channels/raccoon/PROTOCOL.md` §6.1。
 */
const DAILY_GRANT_POINTS = 300;

/**
 * 下一次**北京时间（UTC+8）**的 0 点（epoch ms）。
 *
 * 上游自然日即 UTC+8 零点（PROTOCOL §6.1 明确：账单按北京时间切日，
 * 跟机器时区走会让海外 / 容器部署把 16 小时的账单认成昨天）。
 */
function nextUtc8Midnight(now = Date.now()): number {
  const u8 = new Date(now + 8 * 3600_000);
  u8.setUTCHours(24, 0, 0, 0);
  return u8.getTime() - 8 * 3600_000;
}

/**
 * 额度周期：**每天签到送 300 积分**。
 *
 * 日界是上游实打实的（`setting_info` 按天幂等、账单按 UTC+8 切日）；
 * 数额是台账里连续多日的账单实测值（见 `DAILY_GRANT_POINTS`）。
 */
export function quotaPeriod(): QuotaPeriod {
  return {
    label: "每天签到送 300 积分",
    size: DAILY_GRANT_POINTS,
    unit: "积分",
    resets_at: nextUtc8Midnight(),
  };
}
