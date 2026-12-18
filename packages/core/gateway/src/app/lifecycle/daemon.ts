/**
 * 守护式网关管理：`start / stop / restart / logs / status / models / credits` 的实现。
 *
 * 进程模型（见 docs/DAEMON-SUPERVISOR.md）：`start` 拉起的是**监督进程**
 * （`supervise`，detached 常驻），worker（`serve`）由监督进程 spawn 与重生 ——
 * worker 意外死亡会被按指数退避自动拉回；`stop` 杀监督者即作废重生，再兜底清 worker。
 * `start` 幂等：先探测 `/health`，已在跑直接返回。
 *
 * 渠道差异由注册的 `Channel` 提供；本文件里的 CLI 名/日志前缀取自其 config。
 * 进程与端口工具（PID/进程树/健康探测）在 `process-utils.ts`。
 */

import { spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  channelCapabilities,
  channelCount,
  channels,
  getChannel,
  type Channel,
  type CreditPackage,
  type CreditsResult,
} from "../../runtime/channel.js";
import { defaultAddr, defaultUiPort, REPO_UI_PREFIX } from "../../runtime/cli-consts.js";
import { syncPool, listAccounts } from "../../runtime/account-pool.js";
import { claimedTodayPerLedger, ledgerExists } from "../../auth/signin-ledger.js";
import { runInChannel } from "../../runtime/channel-context.js";
import * as gateway from "../../http/server.js";
import * as paths from "../../runtime/paths.js";
import * as poolUsage from "../../pool/pool-usage.js";
import { baseUrlOf, displayBase } from "../../http/portfree.js";
import { detectStaleBuild, staleBuildHint } from "./stale-build.js";
import { setWatchdogPaused } from "../../runtime/watchdog-flag.js";
import {
  appendSystem,
  compactPayloads,
  listLogFiles,
  localDate,
  logsRoot,
  resolveLogPath,
  rotateIfNeeded,
} from "../../runtime/log-store.js";
import {
  HEALTH_TIMEOUT_MS,
  Scope,
  scopeOf,
  probe,
  gatewayHealthy,
  foreignServiceOnPort,
  isModelmuxRoleCommandLine,
  pidAlive,
  processCommandLine,
  readPid,
  killTree,
  cliEntry,
} from "./process.js";

// 公开面兼容：外部按 `@modelmux/gateway` 的 daemon 命名空间取用这些工具（实现落在 process.js）
export { gatewayHealthy, foreignServiceOnPort, pidAlive, killTree, cliEntry } from "./process.js";

/**
 * start 等待网关就绪的默认时长（毫秒）。
 *
 * 冷启动耗时随渠道数增长（每个渠道一次启动探测），而某个渠道的登录探测偶发
 * 超过 12s 时，supervisor 会在启动窗口内判定「从未就绪」并放弃，网关直接不可用
 * （实测踩过）。默认放宽到 30s；`MODELMUX_START_WAIT_MS` 可覆盖，
 * hook 场景仍可用 `--wait` 自行调小。
 */
export const DEFAULT_WAIT_MS = (() => {
  const raw = process.env["MODELMUX_START_WAIT_MS"];
  const value = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(value) && value > 0 ? value : 30_000;
})();

/** 范围内的渠道清单（仓库级 = 全部已注册渠道）。 */
function scopeChannels(scope: Scope): Channel[] {
  return scope.cid !== undefined ? [getChannel(scope.cid)] : channels();
}

/**
 * 网关子进程的环境：继承调用方，但**摘掉 `TZ`**。
 *
 * 为什么：网关的一切时间口径都是「本机时间」—— 日志按本地日期分目录（`localDate`）、
 * 额度窗口键按本地 0 点（`quotaPeriod().resets_at`）、冷却截止按本地次日。若 launcher
 * （Claude Code 的 settings.json env 里就有 `TZ: "UTC"`）带着 `TZ` 起网关，同一台机器
 * 在不同进程里会算出**不同**的窗口键（实测：`w:1794067200000` 与 `w:1794096000000`
 * 相差 8 小时），基线因此被判「换窗口」重置，签到到账的额度被当成新基线
 * （2026-11-07 实测 loomy 生效账号基线 201，而其余账号正确为 5000）。
 *
 * 只摘 `TZ`：其它变量（代理、调试开关、`MODELMUX_*`）都是调用方的正当意图。
 */
export function gatewayEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base };
  delete env["TZ"];
  return env;
}

/** 额度百分比的报表格式化（两位小数；`--json` 仍输出渠道原始值）。 */
function percentText(value: number): string {
  return String(Math.round(value * 100) / 100);
}

/** 确保范围内的目录存在（渠道级 = 渠道层；仓库级 = 根）。 */
function ensureScopeDir(scope: Scope): string {
  if (scope.cid !== undefined) return paths.ensureDir(scope.cid);
  if (channelCount() === 1) return paths.ensureDir();
  const root = paths.rootDir();
  mkdirSync(root, { recursive: true });
  return root;
}

function readPrefs(scope: Scope): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(scope.prefsPath(), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** hook 自动挂载开关；缺省开启，显式写入 false 才关闭。 */
export function autoStartEnabled(cid?: string): boolean {
  return readPrefs(scopeOf(cid))["auto_start"] !== false;
}

export interface StartOptions {
  addr?: string;
  uiPort?: number;
  waitMs?: number;
  quiet?: boolean;
  auto?: boolean;
  force?: boolean;
  strict?: boolean;
  /** 渠道级操作指定渠道；省略 = 单渠道模式或仓库级（多渠道路由）。 */
  cid?: string;
}

/**
 * 守护式启动网关：幂等；返回 0 表示「在跑或已交由后台处理」。
 *
 * `auto`（hook 场景）时受 prefs 的 auto_start 开关约束；
 * 退出码语义：**启动失败恒非零**（脚本 `mx start && 下一步` 不该拿到假成功），
 * 只有 `auto`（hook 场景）才吞掉失败 —— hook 不能卡住会话。`--strict` 仍被接受但
 * 已是幂等选项（默认即严格），保留以免旧脚本报「未知选项」。
 */
export async function start(options: StartOptions = {}): Promise<number> {
  const scope = scopeOf(options.cid);
  const addr = options.addr ?? defaultAddr(options.cid);
  const uiPort = options.uiPort ?? defaultUiPort(options.cid);
  const waitMs = options.waitMs ?? DEFAULT_WAIT_MS;
  const { quiet = false, auto = false, force = false } = options;
  const name = scope.name;
  // 显式启动 = 撤销「用户明确要停」的标记，让外层守护恢复保护（见 runtime/watchdog-flag.ts）
  setWatchdogPaused(false);
  const log = (m: string): void => {
    if (!quiet) console.log(`[${name}] ${m}`);
  };

  if (auto && !autoStartEnabled(options.cid)) {
    log("auto_start 已关闭，跳过自动挂载");
    return 0;
  }

  if ((await gatewayHealthy(addr)) && !force) {
    log(`网关已在运行: ${baseUrlOf(addr)}`);
    // 「已在运行」是**旧代码**最容易被漏掉的时刻：改完 build 再来 start 会被这里拦下，
    // 用户以为「已经启动好了」，实际跑的还是旧进程。主动报出来。
    const stale = detectStaleBuild(scope.pidPath());
    if (stale.stale) log(staleBuildHint(stale));
    return 0;
  }

  // PID 文件指向活进程但不健康（僵尸实例）：先清掉再拉起，否则端口自愈会撞上它。
  // 「活着」不等于「还是我们」：PID 会被系统复用（2026-12-17 实测休眠重启后旧 PID
  // 成了无关程序），先核对命令行是 modelmux 监督进程才结束它；否则只清陈旧 PID 文件。
  const pid = readPid(scope);
  if (pid && pidAlive(pid)) {
    if (isModelmuxRoleCommandLine(processCommandLine(pid), "supervise")) {
      log(`结束不健康的守护实例 (PID ${pid})...`);
      const dead = await killTree(pid);
      if (dead) recordStop(scope, pid);
      else log(`警告：旧实例 (PID ${pid}) 未能结束，新实例可能无法绑定端口`);
    } else {
      log(`旧 PID 文件 (PID ${pid}) 不是 modelmux 监督进程，仅清理 PID 文件、不结束该进程`);
    }
  }
  try {
    unlinkSync(scope.pidPath());
  } catch {
    /* 本来就没有 */
  }

  ensureScopeDir(scope);
  // 渠道刷新过的 token 回灌池子；池子还没 active 就先把现有凭证收进来
  for (const channel of scopeChannels(scope)) {
    runInChannel(channel.config.cid, () => syncPool(channel.config.cid));
  }
  // 拉起的是**监督进程**（supervise，detached 常驻）：worker（serve）由它 spawn 与重生。
  // PID 文件记监督者 pid；worker pid 由监督者维护到 gateway-worker.pid。
  // 落点（worker pid/日志/cwd）以显式路径下发 —— scope 推导是 daemon 的职责，
  // 监督者不重复推导（多渠道路由下 paths 渠道级函数需要 explicit cid）。
  const workerDir = ensureScopeDir(scope);
  // worker stderr 落到按日的系统日志；生命周期事件另写 lifecycle.log。
  const workerLog = join(logsRoot(), "system", localDate(), "worker.log");
  mkdirSync(join(logsRoot(), "system", localDate()), { recursive: true });
  rotateIfNeeded(workerLog);
  const superviseArgs = [
    cliEntry(),
    "supervise",
    "--addr",
    addr,
    "--ui-port",
    String(uiPort),
    "--json",
    "--worker-pid",
    scope.workerPidPath(),
    "--log",
    workerLog,
    "--cwd",
    workerDir,
  ];
  // stdio 全部重定向到日志文件：监督进程没有控制台可继承，
  //   继承父进程的 stdout 会在父进程退出后写入失败（EPIPE 重复报错）
  const logFd = openSync(workerLog, "a");
  const child = spawn(process.execPath, superviseArgs, {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    windowsHide: true,
    cwd: ensureScopeDir(scope),
    env: gatewayEnv(),
  });
  closeSync(logFd);
  child.unref();
  if (child.pid) writeFileSync(scope.pidPath(), `${child.pid}\n`, "utf8");
  appendSystem("start", { addr, pid: child.pid ?? null });

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break; // 守护进程启动即退（如端口被占）
    if (await gatewayHealthy(addr)) {
      appendSystem("ready", { addr, pid: child.pid ?? null });
      log(`网关已启动: ${baseUrlOf(addr)} (PID ${child.pid})`);
      return 0;
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  // 边界保险：窗口内最后一次探测与截止时刻之间可能刚好错过 → 报告前再探一次
  if (child.exitCode === null && (await gatewayHealthy(addr))) {
    appendSystem("ready", { addr, pid: child.pid ?? null });
    log(`网关已启动: ${baseUrlOf(addr)} (PID ${child.pid})`);
    return 0;
  }
  if (child.exitCode !== null) {
    // 守护进程**启动即退**（端口被占、代码抛错）：这是确定失败，必须非零退出 ——
    // 「可能仍在启动中」对已死的进程是撒谎，脚本会白等满 waitMs。
    appendSystem("start_exited", { addr, pid: child.pid ?? null, exit_code: child.exitCode });
    log(`网关启动即退（exit ${child.exitCode}，PID ${child.pid}，日志 ${scope.logPath()}）`);
    return auto ? 0 : 1;
  }
  appendSystem("start_timeout", { addr, pid: child.pid ?? null, wait_ms: waitMs });
  log(
    `启动等待 ${waitMs / 1000}s 超时（PID ${child.pid}，日志 ${scope.logPath()}）；` +
      `可能仍在启动中 —— 用 ${name} status 确认`,
  );
  // 同早期退出口径：默认非零（`mx start && 下一步` 的脚本拿到退出 0 的「假成功」
  // 比失败更糟），只有 hook 的 auto 模式吞掉。
  return auto ? 0 : 1;
}

/**
 * 追加一行终止记录到该 scope 的日志。
 *
 * 日志平时只有**网关子进程自己**写的 start/ready（stdout 重定向），进程被 kill 后
 * 没有机会留遗言——stop 侧不补这一行，时间线上就永远没有"下线"痕迹，
 * 手动停与崩溃在同一条日志里分不出来。必须等进程死透再写（避免与临终输出交错）。
 */
function recordStop(scope: Scope, pid: number): void {
  void scope;
  appendSystem("stop", { pid });
}

/**
 * 停止守护式网关（只管理有 PID 文件的实例，不碰第三方进程）。
 *
 * 三步流（杀监督者 = 天然作废重生，见 docs/DAEMON-SUPERVISOR.md §4）：
 * ① killTree 监督者 —— 重生代次随进程消失，worker 后续退出不会再被拉回；
 * ② 等 worker IPC 自退（≤3s，reason=supervisor-gone），未退则 killTree worker 兜底；
 * ③ 终验：监督者/worker 进程对象与端口上的网关健康全部确认消失才声称「已停止」。
 */
export async function stop(options: { quiet?: boolean; addr?: string; cid?: string } = {}): Promise<number> {
  const { quiet = false } = options;
  const scope = scopeOf(options.cid);
  const addr = options.addr ?? defaultAddr(options.cid);
  const name = scope.name;
  const log = (m: string): void => {
    if (!quiet) console.log(`[${name}] ${m}`);
  };
  let pid = readPid(scope);
  // PID 文件指向的必须是 modelmux 监督进程才能结束（PID 会被系统复用）；
  // 不匹配按陈旧 PID 文件处理 —— 不结束无关进程，后续按「没有 PID 文件」分支判断。
  if (pid && pidAlive(pid) && !isModelmuxRoleCommandLine(processCommandLine(pid), "supervise")) {
    log(`旧 PID 文件 (PID ${pid}) 不是 modelmux 监督进程，不结束该进程`);
    pid = 0;
    try {
      unlinkSync(scope.pidPath());
    } catch {
      /* 已被清掉 */
    }
  }

  if (!pid) {
    if (await gatewayHealthy(addr)) {
      log("网关在运行但没有 PID 文件（非本机守护拉起），未做处理");
      return 1;
    }
    // 无 PID 文件且端口上不健康 = 网关确实没在跑，这正是「显式停止」要的结果：
    // 置标记，否则外层守护下一轮探测失败就会把它重新拉起来
    setWatchdogPaused(true);
    log("网关未在运行");
    return 0;
  }
  const dead = await killTree(pid);
  // 二次验证：taskkill 异步竞态下 waitDead 可能误报「已死」——
  // 进程对象还在，都不能声称停止（实测踩过：stop 报成功、删了 PID 文件，
  // 进程照常服务）。端口的最终核验放到 worker 清理完之后做。
  if (!dead || pidAlive(pid)) {
    // 进程还活着就不能声称「已停止」：留着 PID 文件，下一次 stop 还能再试。
    // 这里**不置**守护暂停标记：标记的语义是「用户不要再拉起」，而网关此刻仍在跑，
    // 置标记既不会让它停下，只会让守护在它下次崩溃时不再拉回。
    log(`未能停止网关 (PID ${pid})：进程仍在运行，请手动结束`);
    return 1;
  }
  recordStop(scope, pid);

  // ② worker 兜底：监督者死了，worker 应因 IPC 断开自退；留出优雅停机窗口再补刀
  const workerPidRaw = readPidAt(scope.workerPidPath());
  const workerPid =
    workerPidRaw && pidAlive(workerPidRaw) &&
    isModelmuxRoleCommandLine(processCommandLine(workerPidRaw), "serve")
      ? workerPidRaw
      : 0;
  if (workerPidRaw && pidAlive(workerPidRaw) && workerPid === 0) {
    log(`旧 worker PID 文件 (PID ${workerPidRaw}) 不是 modelmux worker，不结束该进程`);
  }
  if (workerPid && pidAlive(workerPid)) {
    let selfGone = false;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (!pidAlive(workerPid)) {
        selfGone = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!selfGone) await killTree(workerPid);
  }

  // ③ 端口终验：worker 进程对象也消失、端口上无本网关健康，才算停干净
  if ((workerPid !== 0 && pidAlive(workerPid)) || (await gatewayHealthy(addr))) {
    log(`未能停止网关 (PID ${pid})：端口仍在被本网关监听，请手动结束`);
    return 1;
  }
  try {
    unlinkSync(scope.pidPath());
  } catch {
    /* 已被清掉 */
  }
  try {
    unlinkSync(scope.workerPidPath());
  } catch {
    /* 已被清掉 */
  }
  // 显式停止：外层守护不再把它拉回来（用户要的就是「停」）
  setWatchdogPaused(true);
  log(`已停止网关 (PID ${pid})`);
  return 0;
}

/** 从指定 PID 文件读数字（不存在/损坏 → 0）。 */
function readPidAt(path: string): number {
  try {
    const value = Number.parseInt(readFileSync(path, "utf8").trim(), 10);
    return Number.isFinite(value) ? value : 0;
  } catch {
    return 0;
  }
}

/** 重启守护式网关（stop + start；换配置/升级后用）。 */
export async function restart(options: StartOptions = {}): Promise<number> {
  const stopped = await stop({ quiet: true, ...(options.cid !== undefined ? { cid: options.cid } : {}) });
  if (stopped !== 0) return stopped; // 停掉失败就别起：省得空等后报端口占用
  // 等端口完全释放再拉起
  await new Promise((r) => setTimeout(r, 800));
  return start(options);
}

function readPidValue(scope: Scope): number | null {
  const pid = readPid(scope);
  return pid || null;
}

/** worker pid（监督进程维护，重生会变；无监督拉起的裸 serve 恒空）。 */
function readWorkerPidValue(scope: Scope): number | null {
  const pid = readPidAt(scope.workerPidPath());
  return pid || null;
}

/**
 * **真正在跑的那个网关**的 scope —— pid 文件与陈旧构建判定都要对着它。
 *
 * 仓库级多渠道路由下跑的是**仓库级**网关（根 pid 文件），而 `status <cid>` 的
 * scope 是**渠道级**的：渠道级 pid 文件只在「该渠道独立运行」时才有意义，多渠道
 * 模式下它常常是历史遗留（某次单渠道调试留下的）。拿它判陈旧构建会**误报**
 * 「网关在跑旧代码」，报出来的 daemon_pid / worker_pid 也不是在跑的进程。
 *
 * 判定顺序：
 * 1. `/health` 的 `service` —— `modelmux` = 仓库级（根 pid 文件），`<cid>` = 该渠道独立运行；
 * 2. 该 scope 的 pid 文件里若指向**活进程**，就认定它是在跑的那个；
 * 3. 都判不出 → 退回命令自身的 scope（网关没起来时也无从谈起）。
 */
function runningScopeOf(scope: Scope, health: Record<string, unknown> | null): Scope {
  if (!health) return scope; // 网关没起来：没有「在跑的网关」可指
  const service = typeof health["service"] === "string" ? health["service"] : "";
  const candidates: Scope[] = [];
  if (!service || service === "modelmux") {
    candidates.push(scopeOf(undefined)); // 仓库级 → 根 pid 文件
  } else {
    try {
      candidates.push(scopeOf(service)); // 单渠道独立运行 → 该渠道的 pid 文件
    } catch {
      /* 认不出的服务名（别的实现）：跳过 */
    }
  }
  if (scope.cid !== undefined) candidates.push(scope);
  for (const candidate of candidates) {
    const pid = readPid(candidate);
    if (pid && pidAlive(pid)) return candidate;
  }
  return candidates[0] ?? scope;
}

/**
 * 终端显示宽度：CJK 全角字符占两列，拉丁与半角占一列。
 *
 * `padEnd` 按码元数补空格，中文标签会被少算一列，对齐直接偏掉 —— 报表对齐必须按显示宽度算。
 */
function charWidth(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6)
  )
    ? 2
    : 1;
}

function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += charWidth(ch);
  return width;
}

/** 标签列宽：取所有报表字段里最宽的标签（`auto_start` = 10 列）。 */
const LABEL_COLUMN = 10;

function field(label: string, value: string): string {
  const pad = LABEL_COLUMN - displayWidth(label);
  return `${pad > 0 ? label + " ".repeat(pad) : label}: ${value}`;
}

/** 续行：签到分组等多行字段的后续行，缩进到值列，与上方各字段的值对齐。 */
function cont(label: string, value: string): string {
  // 分组标签也进标签列（最宽的「无签到功能」正好 10 列）：三行渠道清单才纵向对齐
  const pad = LABEL_COLUMN - displayWidth(label);
  return `${" ".repeat(LABEL_COLUMN + 2)}${label}${" ".repeat(Math.max(1, pad))}${value}`;
}

/** 聚合状态：网关健康、控制台快照、守护 PID、凭证、auto_start。 */
export async function status(
  options: { json?: boolean; addr?: string; cid?: string } = {},
): Promise<number> {
  const scope = scopeOf(options.cid);
  const addr = options.addr ?? defaultAddr(options.cid);
  const health = await probe(addr);
  const gatewayUp = health !== null;
  // 端口上若有别的服务（同名服务的另一个进程 / 别的项目的网关），明确报出来
  const foreign = gatewayUp ? "" : await foreignServiceOnPort(addr);

  let consoleState: Record<string, unknown> | null = null;
  if (gatewayUp) {
    try {
      // 单端口模式：控制台与网关共用 `addr`，控制台 API 在 `/web/api/*` 下。
      const resp = await fetch(`${baseUrlOf(addr)}${REPO_UI_PREFIX}/api/state`, {
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      });
      if (resp.status === 200) consoleState = (await resp.json()) as Record<string, unknown>;
    } catch {
      consoleState = null;
    }
  }

  // 凭证：渠道级只报该渠道；仓库级逐渠道（顶层 present = 任一有凭证）
  const list = scopeChannels(scope);
  const perChannel = list.map((channel) => {
    // 三态：有 / 未登录 / 读取失败。读盘故障不能折叠成「未登录」—— 诊断命令是用户
    // 自查的第一入口，显示「无」会引导他白跑一遍 login（修不了权限问题）。
    let present = false;
    let readError: string | null = null;
    try {
      runInChannel(channel.config.cid, () => channel.cred.load());
      present = true;
    } catch (err) {
      const isNotLoggedIn = err instanceof channel.cred.NotLoggedInError;
      if (!isNotLoggedIn) {
        readError = String(err);
        console.error(`[status] credential unreadable (${channel.config.cid}): ${String(err)}`);
      }
    }
    return { cid: channel.config.cid, display: channel.upstream.DISPLAY_NAME, present, read_error: readError };
  });
  const credentialsPresent = perChannel.some((c) => c.present);

  // 守护进程是否在跑旧代码（改完 build 没 restart）—— 见 stale-build.ts 的事故说明
  // 判定要对准**真正在跑的那个网关**的 pid 文件（仓库级 vs 渠道级，见 runningScopeOf）
  const running = runningScopeOf(scope, health);
  const stale = gatewayUp
    ? detectStaleBuild(running.pidPath(), undefined, pidAlive)
    : { stale: false, buildMs: null, pidMs: null };

  // 签到（**只看本地台账，不发网络请求**）：status 也能一眼看到"今天签了几个"。
  // 为什么不查上游：status 是高频诊断命令，让它去打所有渠道的上游端点不合适。
  const withLedger = list
    .map((channel) => ({
      cid: channel.config.cid,
      claimed_today: claimedTodayPerLedger(channel.config.cid),
    }))
    .filter((row) => ledgerExists(row.cid));
  const unsupportedSignin = list
    .filter((channel) => !channelCapabilities(channel.config).signin)
    .map((channel) => channel.config.cid);

  const info = {
    signin: {
      note: "仅本地台账（我们发起过的领取）；自动签到以此为判定，上游的权威答案见渠道 billing",
      claimed_today: withLedger.filter((r) => r.claimed_today).length,
      tracked: withLedger.length,
      channels: withLedger,
      unsupported: unsupportedSignin,
    },
    gateway: {
      addr: baseUrlOf(addr),
      reachable: gatewayUp,
      occupied_by: foreign,
      implementation: health?.["implementation"] ?? null,
      channels: list.map((c) => c.config.cid),
    },
    console: consoleState,
    // pid 报的是**在跑的那个网关**（仓库级多渠道路由下 = 根 pid 文件，见 runningScopeOf）
    daemon_pid: readPidValue(running),
    worker_pid: readWorkerPidValue(running),
    credentials:
      list.length === 1
        ? { present: credentialsPresent }
        : { present: credentialsPresent, channels: perChannel },
    auto_start: autoStartEnabled(options.cid),
    log: resolveLogPath({ kind: "system" }) ?? scope.logPath(),
    log_dir: logsRoot(),
    stale_build: stale.stale,
    // pid 文件里的进程已不存在（崩溃残留 / 被外部结束 / 端口被桌面版接管）：
    // 此时 stale_build 恒 false，但「代码是否生效」其实无从判定 —— 单独给字段，
    // 免得调用方把 false 读成「一切正常」。
    ...(stale.pidGone ? { pid_gone: true } : {}),
  };

  if (options.json) {
    console.log(JSON.stringify(info, null, 2));
    return 0;
  }
  const state =
    (consoleState?.["ui_state"] as string | undefined) ?? (gatewayUp ? "running" : "down");
  const head = gatewayUp
    ? `${baseUrlOf(addr)} [OK]`
    : foreign
      ? `${baseUrlOf(addr)} [端口被 ${foreign} 占用]`
      : `${baseUrlOf(addr)} [不可达]`;
  const lines = [
    field("网关", head),
    field("状态", state),
    field("守护 PID", String(info.daemon_pid ?? "无")),
    field("凭证", credentialsPresent ? "有" : "无"),
    field("auto_start", info.auto_start ? "开" : "关"),
  ];
  // 仓库级时逐渠道报登录态（渠道级只有一行，且行首已有渠道名，不重复）
  if (list.length > 1) {
    lines.push(field("渠道", perChannel.map((c) => `${c.cid}${c.present ? "✓" : "✗"}`).join(" ")));
  }
  // 签到按状态分三组：台账里「未签」与「无签到功能」混排会让同一个渠道出现两次
  // （既在台账里、又在不支持列表里），且 `-` 标记没有含义；拆成互斥三组后每渠道只出现一次
  if (info.signin.channels.length > 0) {
    lines.push(
      field("签到", `今天已签 ${info.signin.claimed_today}/${info.signin.tracked}（仅本地台账）`),
    );
    const claimed = info.signin.channels.filter((c) => c.claimed_today).map((c) => c.cid);
    const unclaimed = info.signin.channels
      .filter((c) => !c.claimed_today && !info.signin.unsupported.includes(c.cid))
      .map((c) => c.cid);
    if (claimed.length > 0) lines.push(cont("已签", claimed.join(" ")));
    if (unclaimed.length > 0) lines.push(cont("未签", unclaimed.join(" ")));
    if (info.signin.unsupported.length > 0) {
      lines.push(cont("无签到功能", info.signin.unsupported.join(" ")));
    }
  } else if (info.signin.unsupported.length > 0) {
    lines.push(field("签到", `无台账（${info.signin.unsupported.join(", ")} 无签到功能）`));
  }
  // 不再提示「未登录渠道去 mx login」：谁没登录在控制台账号池里一眼可见，
  // 没登录就是用户没号或不想走这个渠道，不需要每次 status 都催一遍
  if (stale.stale || stale.pidGone) lines.push(staleBuildHint(stale));
  const message = consoleState?.["message"];
  if (typeof message === "string" && message) lines.push(field("提示", message));
  // 一行一个字段：挤成一行在窄终端里会被折断成难读的形状
  console.log(lines.join("\n"));
  return 0;
}

/** 列出网关暴露的模型短名。 */
export async function models(
  options: { json?: boolean; addr?: string; cid?: string } = {},
): Promise<number> {
  const scope = scopeOf(options.cid);
  const addr = options.addr ?? defaultAddr(options.cid);
  let ids: string[];
  try {
    const resp = await fetch(`${baseUrlOf(addr)}/v1/models`, {
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const payload = (await resp.json()) as { data?: Array<{ id?: string }> };
    ids = (payload.data ?? []).map((m) => m.id ?? "").filter(Boolean);
  } catch (err) {
    if (options.json) {
      console.log(JSON.stringify({ ok: false, error: String(err) }));
    } else {
      console.log(`[${scope.name}] 获取模型失败: ${String(err)}`);
    }
    return 1;
  }
  if (options.json) console.log(JSON.stringify({ ok: true, models: ids }));
  else console.log(ids.length > 0 ? ids.join("\n") : "（无模型）");
  return 0;
}

/** 凭据读盘故障（EACCES / EPERM / EBUSY / EIO）：与「未登录」区分，引导修权限而非重新登录。 */
function credentialReadFailure(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === "EACCES" || code === "EPERM" || code === "EBUSY" || code === "EIO";
}

/**
 * 查询账号剩余额度（直接走上游 billing，不经本地网关）。
 *
 * 仓库级（多渠道）时逐渠道查询：某个渠道没有额度端点或未登录只影响它自己。
 *
 * `--accounts`（或单渠道池内 ≥2 个账号）时**逐账号**再查一遍，一个人读的额度
 * 忁须能分辨「哪个账号还剩多少」—— 额度是账号级的（见 docs/ACCOUNT-ROTATION.md §1）。
 */
export async function credits(options: { json?: boolean; cid?: string; accounts?: boolean } = {}): Promise<number> {
  const scope = scopeOf(options.cid);
  const list = scopeChannels(scope);
  const name = scope.name;

  const results: Array<Record<string, unknown>> = [];
  let failures = 0;

  for (const channel of list) {
    const label = list.length === 1 ? name : channel.config.cid;
    // 无额度能力：直接显示 `-`，不调用上游、不算失败
    if (!channelCapabilities(channel.config).billing) {
      results.push({ cid: channel.config.cid, ok: true, unsupported: true });
      if (list.length > 1 && !options.json) console.log(`[${label}] -`);
      continue;
    }
    const { billing, cred } = channel;
    try {
      const info: CreditsResult = await runInChannel(channel.config.cid, () => billing.fetchCredits());
      results.push({ cid: channel.config.cid, ...info });
      if (list.length > 1 && !options.json) {
        const t = info.total;
        console.log(
          `[${label}] 剩余 ${t.remain} / ${t.size} ${t.unit}（${percentText(t.remain_percent)}%）`,
        );
      }
    } catch (err) {
      failures += 1;
      // 三类错误三种引导：未登录 → 去登录；读盘故障 → 修权限 / 占用（重新登录修不了）；
      // 其余（上游异常等）如实显示，不加误导性提示
      const hint = err instanceof cred.NotLoggedInError
        ? `，运行 ${label} login`
        : credentialReadFailure(err)
          ? `，凭据文件不可读（权限 / 占用），恢复后重试`
          : "";
      const error = `${String(err)}${hint}`;
      results.push({ cid: channel.config.cid, ok: false, error });
      if (list.length === 1) {
        const payload = { ok: false, error };
        if (options.json) console.log(JSON.stringify(payload));
        else console.log(`[${label}] ${error}`);
        return 1;
      }
      if (!options.json) console.log(`[${label}] ${error}`);
    }
  }

  // 逐账号额度：显式 `--accounts`，或单渠道时池内本来就有多个账号（默认给出来 ——
  // 「渠道还剩多少」这句话在池里不止一个账号时是不完整的）。
  const accountRows = new Map<string, poolUsage.AccountCreditsRow[]>();
  for (const channel of list) {
    const cid = channel.config.cid;
    if (!channelCapabilities(channel.config).billing) continue;
    const want =
      options.accounts === true || (list.length === 1 && runInChannel(cid, () => listAccounts(cid)).accounts.length > 1);
    if (!want) continue;
    accountRows.set(cid, await poolUsage.queryAccountCredits(cid));
  }

  // 单一渠道：保持既有输出形状（直接打印额度明细）
  if (list.length === 1) {
    const only = results[0]!;
    const rows = accountRows.get(list[0]!.config.cid) ?? [];
    if (only["ok"] !== true) return 1;
    if (only["unsupported"] === true) {
      if (options.json) {
        console.log(JSON.stringify(only, null, 2));
        return 0;
      }
      console.log("额度: -");
      return 0;
    }
    if (options.json) {
      console.log(JSON.stringify({ ...only, accounts: rows }, null, 2));
      return 0;
    }
    const t = only["total"] as CreditsResult["total"];
    console.log(
      `额度: 剩余 ${t.remain} / ${t.size} ${t.unit}` +
        `（已用 ${t.used}，剩余 ${percentText(t.remain_percent)}%）`,
    );
    for (const pkg of only["packages"] as CreditPackage[]) {
      if (pkg.remain <= 0) continue;
      const tail =
        typeof pkg.days_left === "number" && pkg.days_left >= 0
          ? `，${pkg.days_left} 天后到期`
          : "";
      console.log(`  · ${pkg.name}: ${pkg.remain}/${pkg.size}${tail}`);
    }
    printAccountRows(rows);
    return 0;
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          ok: failures === 0,
          channels: results.map((r) => {
            const cid = String(r["cid"] ?? "");
            const rows = accountRows.get(cid);
            return rows ? { ...r, accounts: rows } : r;
          }),
        },
        null,
        2,
      ),
    );
    return failures === 0 ? 0 : 1;
  }
  for (const [cid, rows] of accountRows) {
    console.log(`[${cid}] 账号额度：`);
    printAccountRows(rows, "  ");
  }
  return failures === 0 ? 0 : 1;
}

/** 逐账号额度表（`mx bill --accounts` 的输出；`rows` 为空时什么都不打）。 */
function printAccountRows(rows: poolUsage.AccountCreditsRow[], indent = ""): void {
  if (rows.length === 0) return;
  console.log(`${indent}账号（${rows.length}）：`);
  for (const row of rows) {
    const mark = row.active ? "*" : " ";
    const who = `${row.key.slice(0, 8)}…  ${row.label}`;
    if (!row.ok) {
      console.log(`${indent}  ${mark} ${who}  查询失败：${row.error ?? "未知原因"}`);
      continue;
    }
    const amount =
      row.remain === null || row.size === null
        ? "-"
        : `${row.remain} / ${row.size}${row.unit ? ` ${row.unit}` : ""}`;
    const percent = row.remain_percent === null ? "-" : percentText(row.remain_percent);
    const tail = row.active ? "  生效中" : "";
    console.log(`${indent}  ${mark} ${who}  剩余 ${amount}（${percent}%）${tail}`);
  }
}

/** 查看网关日志尾部（守护进程的 stdout/stderr 都落在这里）。 */
/** 日志筛选条件（CLI `mx log` 用）。 */
export interface LogFilter {
  kind?: string;
  outcome?: "success" | "failure";
  date?: string;
}

/** 解析 CLI 要看的日志文件；没有新日志时回落到旧 gateway.log。 */
function resolveCliLog(cid: string | undefined, filter: LogFilter): string | null {
  const file = resolveLogPath({
    kind: filter.kind,
    outcome: filter.outcome,
    date: filter.date,
    cid,
  });
  if (file) return file;
  if (!filter.kind && !filter.date && !filter.outcome) {
    const legacy = scopeOf(cid).logPath();
    if (existsSync(legacy)) return legacy;
  }
  return null;
}

/** 查看日志尾部；默认看当天的系统日志，可按类型/结果/日期筛选。 */
export function logs(lines = 40, json = false, cid?: string, filter: LogFilter = {}): number {
  const scope = scopeOf(cid);
  const name = scope.name;
  const file = resolveCliLog(cid, filter);
  if (!file) {
    const payload = {
      ok: false,
      error: `日志不存在（目录: ${logsRoot()}）`,
      log_dir: logsRoot(),
    };
    if (json) console.log(JSON.stringify(payload));
    else console.log(`[${name}] ${payload.error}`);
    return 1;
  }
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    const payload = { ok: false, error: `日志不存在: ${file}`, log_dir: logsRoot() };
    if (json) console.log(JSON.stringify(payload));
    else console.log(`[${name}] ${payload.error}`);
    return 1;
  }
  // 末尾换行会 split 出一个空元素，先去掉一个再切，行数才是「真正的行」；
  // 且 `slice(-0)` 等于 `slice(0)`（负零退化为 0）会打印**整个文件**——必须显式判零
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  const tail = lines > 0 && body !== "" ? body.split("\n").slice(-lines) : [];
  if (json) {
    console.log(JSON.stringify({
      ok: true,
      log: file,
      log_dir: logsRoot(),
      kind: filter.kind ?? "system",
      outcome: filter.outcome ?? null,
      date: filter.date ?? null,
      lines: tail,
    }));
  } else {
    console.log(`--- ${file} 最后 ${tail.length} 行 ---`);
    console.log(tail.join("\n"));
    console.log(`日志目录: ${logsRoot()}`);
  }
  return 0;
}

/**
 * 压缩已封存的抓取正文（`mx log --compact`）。
 *
 * 只压轮转段、不动活跃段（并发追加 + 无文件锁 = 重写会丢记录，见 `compactPayloads`）。
 */
export function compactLogs(json = false): number {
  const { files, before, after } = compactPayloads();
  const saved = before - after;
  const ratio = before > 0 ? (before / Math.max(after, 1)).toFixed(1) : "—";
  if (json) {
    console.log(
      JSON.stringify({ ok: true, files, before_bytes: before, after_bytes: after, saved_bytes: saved }, null, 2),
    );
    return 0;
  }
  if (files === 0) {
    console.log("没有可压缩的封存段（轮转段已是压缩态，或活跃段不在范围内）");
    return 0;
  }
  console.log(`压缩 ${files} 个封存段：${formatBytes(before)} → ${formatBytes(after)}（${ratio}x，省 ${formatBytes(saved)}）`);
  return 0;
}

function formatBytes(size: number): string {
  if (size >= 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)}MB`;
  if (size >= 1024) return `${(size / 1024).toFixed(1)}KB`;
  return `${size}B`;
}

/** 列出日志文件（`mx log --list`）：按修改时间倒序，带大小与时间。 */
export function listLogs(json = false): number {
  const files = listLogFiles();
  if (json) {
    console.log(JSON.stringify({ ok: true, log_dir: logsRoot(), files }, null, 2));
    return 0;
  }
  console.log(`日志目录: ${logsRoot()}`);
  if (files.length === 0) {
    console.log("（空）");
    return 0;
  }
  for (const file of files) {
    const rel = file.path.slice(logsRoot().length + 1);
    console.log(`${formatBytes(file.size).padStart(9)}  ${new Date(file.mtime).toISOString()}  ${rel}`);
  }
  return 0;
}

/**
 * 从 `offset` 起读文件新增内容，只取**完整行**（截到最后一个换行符）。
 *
 * 半行不输出：写入方可能正写到一半（含多字节字符的前几字节），提前解码会得到乱码；
 * UTF-8 里 `0x0A` 不会出现在多字节序列内部，按换行切永远切在字符边界上。
 * 文件被截断/轮转（size < offset）时从 0 重读，避免偏移量失效后永久失明。
 */
export function readAppended(path: string, offset: number): { text: string; offset: number } {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return { text: "", offset }; // 文件暂时不在（刚轮转）：保持偏移等它回来
  }
  if (size < offset) offset = 0;
  if (size === offset) return { text: "", offset };
  const len = size - offset;
  const buf = Buffer.alloc(len);
  let filled = 0;
  try {
    const fd = openSync(path, "r");
    try {
      // `readSync` 允许短读（statSync 与 read 之间文件被轮转/截断、信号中断）：必须按
      // **实际**读到的字节数截断缓冲区，否则尾部补零会被当成日志内容输出
      // （与 supervisor.ts 的 readLastLogLine 同一口径）
      while (filled < len) {
        const n = readSync(fd, buf, filled, len - filled, offset + filled);
        if (n <= 0) break;
        filled += n;
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    return { text: "", offset };
  }
  if (filled <= 0) return { text: "", offset };
  // 只在**真正读到**的字节里找末行边界：缓冲区尾部可能仍是零填充
  const nl = buf.subarray(0, filled).lastIndexOf(0x0a);
  if (nl === -1) return { text: "", offset };
  return { text: buf.subarray(0, nl + 1).toString("utf8"), offset: offset + nl + 1 };
}

/** 跟随轮询间隔（毫秒）。250ms 下肉眼接近实时，开销可忽略。 */
const FOLLOW_INTERVAL_MS = 250;

/**
 * `logs --follow`：先打尾部 N 行，再持续输出新增内容，Ctrl+C 退出。
 * 语义对齐 `tail -f` / `docker logs -f`；只读文件，不碰网关进程。
 */
export async function followLogs(
  lines = 40,
  json = false,
  cid?: string,
  filter: LogFilter = {},
): Promise<number> {
  const path = resolveCliLog(cid, filter);
  if (!path) {
    return logs(lines, json, cid, filter); // 复用统一的报错文案
  }
  const code = logs(lines, json, cid, filter);
  if (code !== 0) return code; // 日志不存在：直接给快照的报错语义
  let offset = statSync(path).size;
  return await new Promise<number>((resolve) => {
    const timer = setInterval(() => {
      const r = readAppended(path, offset);
      offset = r.offset;
      if (r.text) process.stdout.write(r.text);
    }, FOLLOW_INTERVAL_MS);
    const stop = (): void => {
      clearInterval(timer);
      resolve(0);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}
