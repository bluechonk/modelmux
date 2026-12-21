/**
 * 无窗口（headless）运行时：`login` / `serve` 子命令的实现。
 *
 * 与桌面窗口模式平行的入口层：登录/网关/控制台逻辑全部复用
 * auth-flow / cred / gateway / console，只把界面替换为 stdout 输出
 * （人类可读，或 `--json` 事件行供插件解析）与内存状态机。
 *
 * 渠道差异由注册的 `Channel` 提供。
 */

import { createInterface, type Interface } from "node:readline";

import * as authFlow from "../../auth/auth-flow.js";
import { startAutoSignin } from "../../auth/auto-signin.js";
import { refreshCatalog } from "../../pool/catalog-snapshot.js";
import { captureActive, syncPool } from "../../runtime/account-pool.js";
import { runInChannel } from "../../runtime/channel-context.js";
import { redactSecrets } from "../../runtime/json-shape.js";
import { channels, getChannel, hasChannel, channelCapabilities, type Channel } from "../../runtime/channel.js";
import * as console_ from "../../http/console/console.js";
import * as gateway from "../../http/server.js";
import { REPO_UI_PREFIX, version } from "../../runtime/cli-consts.js";
import { appendChannel, appendError, appendGateway, appendSystem } from "../../runtime/log-store.js";
import { rootDir } from "../../runtime/paths.js";
import { loadUserSettings, saveUserSettings, disabledChannelSet, type ThemeMode } from "../../runtime/user-settings.js";
import { startUpdateChecks, updateNotice } from "../../runtime/update-check.js";
import { readChannelModels, rollbackChannelModels } from "../../runtime/channel-models.js";
import { timerJumped } from "../../runtime/resume-guard.js";
import { getChannelModelMeta, invalidateCrossModelIndex, poolCandidates, poolModels } from "../../pool/pool-targets.js";
import { isPrefsModel, preferredChannelOf } from "../../pool/model-prefs.js";
import { loadModelRegistry, poolModelIds, registryModelIds, registryModelOf } from "../../pool/model-registry.js";
import * as poolUsage from "../../pool/pool-usage.js";
import { reconcileCoolingActives } from "../../pool/account-rotate.js";

/** 输出一行 JSON 事件。解析方应跳过无法解析的行（第三方库也可能打印 stdout）。 */
function emit(event: Record<string, unknown>): void {
  console.log(JSON.stringify(event));
}

/**
 * 目录对账周期（默认 3 天）。
 *
 * 上游会下线或改名模型，而本地目录缓存不会自己变 —— 对账就是发现失效 id 的唯一途径。
 * 3 天是「上游变更通常以周为单位」与「请求成本」之间的折中；`MODELMUX_CATALOG_REFRESH_MS`
 * 可覆盖（测试与调试用，单位毫秒，非正数回落默认值）。
 */
function catalogRefreshIntervalMs(): number {
  const raw = process.env["MODELMUX_CATALOG_REFRESH_MS"];
  const value = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(value) && value > 0 ? value : 3 * 24 * 60 * 60 * 1000;
}

/**
 * 终端粘贴通道：把用户粘回来的回调链接喂给等待中的登录流程。
 *
 * 背景：微信回调页线上是 404，授权码只出现在浏览器地址栏 —— 没有浏览器的进程
 * 拿不到那个跳转，只能靠用户把链接粘回来。Web 端有输入框（`pasteCallback` 命令），
 * CLI 端就收**标准输入的一行**。
 *
 * 两种取法：
 * - TTY：用 `readline` 的 `line` 事件（按行交付，用户粘一整条 URL 回车即可）；
 * - 非 TTY（管道 / 重定向）：用 `data` 事件自己按行切分。
 *
 * 非 TTY 也要能收：`mx relogin loomy < callback.txt` 这种用法很常见，
 * 只在 TTY 下生效等于把管道场景整个废掉。
 */
class StdinPasteReader {
  /** 待取的行（**队列**：管道里多行可能早于提问到达，单槽会丢掉先到的行）。 */
  private readonly pendingLines: string[] = [];
  private readonly rl: Interface | null = null;
  private buffer = "";
  /** 正在等一条回答（交互式提问）时，把行交给它而不是排队。 */
  private waiter: ((line: string | null) => void) | undefined;

  /** 非 TTY 分支的 data 监听（收尾时按引用摘掉）。 */
  private readonly onData = (chunk: string): void => {
    this.buffer += chunk;
    let idx = this.buffer.indexOf("\n");
    while (idx >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (line) this.deliver(line);
      idx = this.buffer.indexOf("\n");
    }
  };

  /** 一行到达：优先喂给正在等待的提问，否则按到达顺序排队。 */
  private deliver(text: string): void {
    const w = this.waiter;
    if (w) {
      this.waiter = undefined;
      w(text);
      return;
    }
    this.pendingLines.push(text);
  }

  constructor() {
    if (process.stdin.isTTY) {
      this.rl = createInterface({ input: process.stdin });
      this.rl.on("line", (line: string) => {
        const text = line.trim();
        if (text) this.deliver(text);
      });
      this.rl.on("close", () => {
        this.waiter?.(null);
        this.waiter = undefined;
      });
      return;
    }
    // 管道 / 重定向：按行切分自己收
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", this.onData);
    process.stdin.resume();
  }

  /** 取走最早一行用户输入（只消费一次）；没有则返回 undefined。 */
  take(): string | undefined {
    return this.pendingLines.shift();
  }

  /**
   * 问一句、等一行（提示写 stderr —— `--json` 时 stdout 要保持干净的 JSON 流）。
   *
   * CLI 无界面时替渠道要手机号 / 验证码；TTY 与管道都支持。
   * 先取走可能已到达的一行（管道里输入常比提问早到），再挂等待器。
   * stdin 关闭（Ctrl+C / EOF）返回 `undefined`，交回渠道回落自己的输入来源。
   */
  question(prompt: string): Promise<string | undefined> {
    process.stderr.write(prompt);
    const queued = this.take();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise<string | undefined>((resolve) => {
      this.waiter = (line) => resolve(line ?? undefined);
    });
  }

  /** 收尾：关掉 readline / 摘掉 data 监听，避免进程挂着不退。 */
  close(): void {
    this.waiter?.(null);
    this.waiter = undefined;
    this.rl?.close();
    if (!this.rl) {
      // 摘监听不够：构造时 resume() 已把 stdin 激活成 flowing 态，摘掉监听后 pipe
      // handle 仍攥着事件循环（--test 的 worker 与 CLI 都会跑完不退）——
      // destroy 才真正关掉底层 handle。
      process.stdin.off("data", this.onData);
      process.stdin.destroy();
    }
  }
}

/** `auth-flow.LoginUi` 协议的无界面实现：状态打到 stdout。 */
class StdoutLoginUi implements authFlow.LoginUi {
  authUrl = "";
  /** 最近一条状态消息（`runLogin` 据此判断渠道是否已把原因说清）。 */
  lastMessage = "";
  /** 本轮二维码图片 URL（CLI 下要打印出来，否则用户根本扫不到码）。 */
  private qrUrl = "";
  /**
   * CLI 端的粘贴通道（标准输入）。
   *
   * **必须显式开启**（`enableStdinPaste`）：`serve` 模式也是无观察者的，
   * 若在构造时就接管 stdin，长驻守护进程会吃掉终端输入（用户没法再敲命令）。
   * 只有 `login` / `relogin` 这种「前台等人操作」的流程才该开。
   */
  private stdinPaste: StdinPasteReader | undefined;
  constructor(
    private readonly jsonMode: boolean,
    /** 多渠道路由时带上渠道 id，便于解析方区分（单渠道为 undefined）。 */
    private readonly cid?: string,
    /**
     * 额外观察者。控制台触发的登录没有终端可看，必须把状态同步进
     * `ServiceState`，否则 `GET /web/api/state` 的 auth_url 恒为空 ——
     * 页面承诺「授权链接通过轮询获取」却永远等不到。
     */
    private readonly observer?: authFlow.LoginUi,
    /**
     * 静默：不往 stdout 打状态行（`json` 模式的 emit 照旧）。
     *
     * 启动期的**被动探测**用静默实例 —— 未登录不是异常，满屏「未登录：请先登录」纯噪音
     * （2026-10-29 起）；交互式登录（`mx login` / 控制台按钮）仍走正常实例。
     */
    private readonly quiet = false,
  ) {}

  /**
   * 开启终端粘贴通道（`login` / `relogin` 用）。
   *
   * Web 端有自己的输入框（`pasteCallback` 命令），有观察者时不抢 stdin。
   */
  enableStdinPaste(): void {
    if (this.observer || this.stdinPaste) return;
    this.stdinPaste = new StdinPasteReader();
  }

  /**
   * 二维码图片 URL。
   *
   * **CLI 下必须真的打印出来**：只转发给 observer 的话，终端里就永远拿不到
   * 扫码入口（控制台有 observer 会渲染 `<img>`，CLI 没有）。
   * 「扫码必须用这一张」——它对应本轮长轮询的 uuid，授权页每次加载都会换 uuid。
   */
  setQr(url: string): void {
    this.qrUrl = url;
    this.observer?.setQr?.(url);
    if (this.jsonMode) {
      emit({ event: "login", state: "login", message: "scan the QR code with WeChat", qr_url: url });
    } else {
      this.printQr(url);
    }
  }

  /** 打印二维码图片 URL（stdout 模式；裸 URL 单独成行便于 Ctrl+点击）。 */
  private printQr(url: string): void {
    console.log("[login] 二维码图片（用微信扫这一张，不要去开授权页）：");
    console.log(url);
  }

  /** 取走用户粘回的回调链接（转发给观察者；CLI 下从 stdin 收）。 */
  takePastedCallback(): string | undefined {
    return this.observer?.takePastedCallback?.() ?? this.stdinPaste?.take();
  }

  /**
   * 向用户要一段输入（渠道两步登录，如 loomy 的短信验证码）。
   *
   * 有观察者（控制台）时转给 `ServiceState` 弹输入卡；CLI 无界面时走
   * `stdinPaste` **交互式提问**（提示写 stderr），TTY 与管道都支持。
   * 没开粘贴通道（如 `serve` 长驻）或 stdin 关闭时返回 `undefined` ——
   * 渠道据此回落到自己的输入来源（环境变量等）。
   */
  requestInput(req: authFlow.LoginInputRequest): Promise<string | undefined> {
    if (this.observer?.requestInput) return this.observer.requestInput(req);
    return this.stdinPaste?.question(req.prompt) ?? Promise.resolve(undefined);
  }

  /** 登录结束后关掉 stdin 监听（否则进程挂着不退）。 */
  closePasteReader(): void {
    this.stdinPaste?.close();
  }

  setState(state: string, message = "", url = "", qr = ""): void {
    this.lastMessage = message;
    if (url) this.authUrl = url;
    if (qr) {
      this.qrUrl = qr;
      this.observer?.setQr?.(qr);
      if (!this.jsonMode) this.printQr(qr);
    }
    this.observer?.setState(state, message, url);
    const tag = this.cid ? `[${this.cid}] ` : "";
    if (this.jsonMode) {
      const event: Record<string, unknown> = { event: "login", state, message };
      if (this.cid) event["cid"] = this.cid;
      if (url) event["auth_url"] = url;
      if (qr) event["qr_url"] = qr;
      emit(event);
    } else if (!this.quiet) {
      console.log(`[login] ${tag}${state}: ${message}`);
      // 裸 URL 单独成行：终端里可 Ctrl+点击直接打开，也可整行复制（带前缀会被一起复制走）
      if (url) console.log(url);
    }
  }
}

/** serve 模式的状态机 + 控制台桥（无界面部分）。 */
class ServiceState {
  readonly base: string;
  readonly baseUrl: string;
  readonly chatUrl: string;
  private uiState = "probing"; // 网关状态（英文枚举）：probing / login / running
  /** 上一轮登录的一次性结果：`idle` / `done` / `error`。不占 `ui_state`。 */
  private loginResult: "idle" | "done" | "error" = "idle";
  private stateMessage = "";
  private authUrl = "";
  private qrUrl = "";
  private gatewayError = "";
  private modelsShown: string[] = [];
  /** 用户粘回的回调链接（一次性消费，见 `takePastedCallback`）。 */
  private pastedCallback = "";
  /**
   * 等待用户输入的请求（渠道两步登录，如 loomy 的短信验证码）。
   * `null` = 当前没有待回答的输入；超时/取消会 resolve 成 undefined。
   */
  private pendingInput: {
    req: console_.LoginInputRequest;
    resolve: (value: string | undefined) => void;
  } | null = null;
  private pendingInputTimer: ReturnType<typeof setTimeout> | undefined;
  /** 等输入的上限：不能让用户不填就把登录流程吊死。 */
  private readonly pendingInputTimeoutMs = 10 * 60_000;
  retryRequested = false;
  quitting = false;

  constructor(addr: string) {
    const described = gateway.describe(addr);
    this.base = described.base;
    this.baseUrl = `${described.url}/v1`;
    this.chatUrl = `${described.url}/v1/chat/completions`;
  }

  /**
   * 记录一次状态变化。
   *
   * `ui_state` 只回答「网关现在能不能用」（running / probing / down），
   * **不承载登录结果**。早先 `error` / `done` 直接写进 `ui_state`，一次登录失败就让
   * 右上角永久显示「登录失败」，直到下一次登录成功才被覆盖 —— 那是一次性事件，
   * 不该霸占常驻状态位。
   *
   * 所以 `error` / `done` 落到独立的 `loginResult`：界面用它决定页脚/提示，
   * `ui_state` 同时归位到 `running`（登录流程跑完，网关照常可用）。
   */
  setState(state: string, message = "", url = ""): void {
    if (state === "error" || state === "done") {
      // 一次性结果：记下来给界面看，但网关状态回到可用
      this.loginResult = state;
      this.uiState = "running";
    } else {
      this.uiState = state;
      if (state === "login" || state === "probing") this.loginResult = "idle";
    }
    this.stateMessage = message;
    if (url) this.authUrl = url; // 后续状态不带 url 时沿用上一条授权链接
    else if (state !== "login") this.authUrl = ""; // 登录结束/失败后清掉旧授权链接
    if (state !== "login") this.clearQr();
    if (state === "running") this.gatewayError = "";
  }

  /** 清掉上一轮的登录结果（开始新一轮登录时调用）。 */
  clearLoginResult(): void {
    this.loginResult = "idle";
    this.stateMessage = "";
  }

  /** 设置本轮扫码的二维码图片 URL（真正该给用户扫的那张）。 */
  setQr(url: string): void {
    this.qrUrl = url;
  }

  /** 登录结束后清掉上一轮的二维码，避免界面显示已过期的码。 */
  clearQr(): void {
    this.qrUrl = "";
  }

  /** 供登录流程取走用户粘回的回调链接（只消费一次）。 */
  takePastedCallback(): string | undefined {
    const v = this.pastedCallback;
    this.pastedCallback = "";
    return v || undefined;
  }

  /**
   * 新一轮登录开始：**清空上一轮的残留**，回到「准备中」。
   *
   * 必须由 `triggerLogin` **同步**调用：`ServiceState` 的字段跨请求保留，
   * 而控制台的 `triggerLogin` 走 `setImmediate` 异步启动 —— 不先清干净的话，
   * 弹窗挂载后最长一个轮询周期（3s）里显示的还是上一轮的
   * `done` / `error` / 旧授权链接（用户看到的是「一开始就显示登录成功」）。
   */
  beginLogin(): void {
    this.uiState = "probing";
    this.stateMessage = "";
    this.authUrl = "";
    this.qrUrl = "";
    this.gatewayError = "";
    this.cancelPendingInput();
  }

  /**
   * 向用户要一段输入（渠道的两步登录用，如 loomy 的短信验证码）。
   *
   * 返回的 Promise 由 `submitInput`（用户填了）或 `cancelInput`（弹窗关掉）解决；
   * 一直没回应时由 `pendingInputTimeoutMs` 兜底拒绝，避免把登录流程吊死。
   */
  requestInput(req: console_.LoginInputRequest): Promise<string | undefined> {
    this.cancelPendingInput();
    return new Promise<string | undefined>((resolve) => {
      this.pendingInput = { req, resolve };
      this.pendingInputTimer = setTimeout(() => {
        if (this.pendingInput?.req !== req) return;
        this.cancelPendingInput();
        resolve(undefined);
      }, this.pendingInputTimeoutMs);
    });
  }

  /** 用户提交了输入：解决等待中的那个 Promise。 */
  submitInput(value: string): void {
    const pending = this.pendingInput;
    if (!pending) return;
    // 必须**自己**摘下来再清定时器，不能走 `cancelPendingInput()` ——
    // 那会把 Promise resolve 成 `undefined`，用户刚填的内容就丢了
    // （症状：点了「发送验证码」毫无反应，手机号被吞）。
    this.pendingInput = null;
    if (this.pendingInputTimer) {
      clearTimeout(this.pendingInputTimer);
      this.pendingInputTimer = undefined;
    }
    pending.resolve(value);
  }

  /** 没有待回答的输入请求（弹窗关闭 / 新一轮登录）时调，避免 Promise 悬挂。 */
  cancelPendingInput(): void {
    const pending = this.pendingInput;
    this.pendingInput = null;
    if (this.pendingInputTimer) {
      clearTimeout(this.pendingInputTimer);
      this.pendingInputTimer = undefined;
    }
    pending?.resolve(undefined);
  }

  /** Web 端提交回调链接（用户在 404 页复制地址栏后粘进来）。 */
  submitPastedCallback(raw: string): void {
    this.pastedCallback = raw;
  }

  setGatewayError(error: string): void {
    this.gatewayError = error;
  }

  snapshot(): console_.UiSnapshot {
    const base = console_.emptySnapshot();
    // 快照被 3-5s 轮询：用户设置（主题 + 渠道开关）只读一次，逐项读是同一文件重复解析
    const settings = loadUserSettings();
    const disabled = new Set(settings.disabled_channels);
    return {
      ...base,
      ui_state: this.uiState,
      login_result: this.loginResult,
      message: this.stateMessage,
      auth_url: this.authUrl,
      qr_url: this.qrUrl,
      base_url: this.baseUrl,
      chat_url: this.chatUrl,
      version: version(),
      update: updateNotice(),
      models: this.modelsShown.flatMap((model) =>
        poolCandidates(model).map((candidate) => ({
          model,
          cid: candidate.cid,
          meta: getChannelModelMeta(candidate.cid, candidate.exposedId),
        })),
      ),
      // 模型偏好**从注册表派生**（`poolModels()`），不依赖 `/v1/models` 轮询结果：
      // 轮询为空（刚起进程 / 上游抖动）时偏好整段会消失，用户根本无处设置。
      // 只渲染多渠道供给的已开放模型：收窄到唯一渠道的模型没有偏好语义（选了也没别家可换）。
      model_prefs: poolModels()
        .filter((model) => isPrefsModel(model))
        .map((model) => ({
          model,
          channels: poolCandidates(model).map((candidate) => candidate.cid),
          preferred: preferredChannelOf(model),
        })),
      // 在册全集 + 开放开关（设置页「模型」区）：暴露未开放的型号，用户才能打开它们。
      // `available` 与开关分开：开关是用户意图，供货取决于渠道是否登录（登录后自动可路由）。
      model_registry: registryModelIds().map((model) => {
        const row = registryModelOf(model)!;
        return {
          model,
          exposed: poolModelIds().includes(model),
          available: poolCandidates(model).length > 0,
          channels: Object.keys(row.channels),
          inputModalities: row.inputModalities,
          contextWindow: row.contextWindow,
          maxOutput: row.maxOutput,
        };
      }),
      ...(() => {
        const { source, error } = loadModelRegistry();
        return { registry_source: source, registry_error: error ?? null };
      })(),
      // 待回答的输入请求（渠道两步登录）：null = 当前没有。
      login_input: this.pendingInput?.req ?? null,
      channel_caps: Object.fromEntries(
        channels().map((channel) => [channel.config.cid, channelCapabilities(channel.config)]),
      ),
      theme_mode: settings.theme,
      // 设置弹窗的渠道开关状态：关闭的渠道从账号池隐藏、不参与选路。
      // 只给 cid（渠道包里的唯一名，小写），不附展示名 —— 设置页要的就是能对上
      // packages/core/channels/<cid> 的标识，多一层映射反而对不上号。
      // settings 只读一次：主题与开关同源，逐项再读是同一文件的重复解析
      channel_toggles: channels().map((channel) => ({
        cid: channel.config.cid,
        enabled: !disabled.has(channel.config.cid),
      })),
      gateway_error: this.gatewayError,
    };
  }

  setModels(ids: string[]): void {
    // 集合没变就不动（这个 worker 每 5 秒调一次，无脑失效会让 30s 的索引缓存永远命不中）
    const next = [...ids].sort();
    const prev = [...this.modelsShown].sort();
    const unchanged =
      next.length === prev.length && next.every((id, i) => id === prev[i]);
    if (unchanged) return;
    this.modelsShown = ids;
    // 池集合变了 → 跨渠道索引失效（新增/下线模型要立刻反映到控制台）
    invalidateCrossModelIndex();
  }
}

/**
 * 登录后入池（幂等）。
 *
 * 必须包 `runInChannel`：`captureActive` / `syncPool` 内部走 `cred.load()` →
 * `paths.*`，而这些在多渠道模式下靠 ALS 上下文才知道为谁解析。
 *
 * 入池失败**不影响登录结果**（登录本身已成功），但必须留痕：静默吞掉时症状是
 * 「登录了但池子是空的」，外部无从判断。
 */
function captureIntoPool(cid: string): void {
  try {
    runInChannel(cid, () => {
      // 登录成功即入池并恢复健康度（重新授权同一账号也要把 error 清掉）
      captureActive(cid);
      syncPool(cid);
    });
  } catch (err) {
    console.error(`[login] account pool sync failed (${cid}): ${String(err)}`);
  }
}

/** 无窗口完成登录并保存凭证；成功返回 0。 */
export async function runLogin(options: {
  force?: boolean;
  json?: boolean;
  realm?: string;
  /** 渠道 id（多渠道路由时必须给；单渠道可省）。 */
  cid?: string;
  /** 微信扫码登录（渠道声明 `cred.loginWechat` 才支持，如 loomy）。 */
  wechat?: boolean;
  /**
   * 状态观察者：把登录状态额外同步给调用方（控制台需要它填 `auth_url`）。
   * 省略时行为与以前一致，只打 stdout。
   */
  observer?: authFlow.LoginUi;
} = {}): Promise<number> {
  const { force = false, json = false, realm = "auto", cid, wechat = false, observer } = options;
  const target = getChannel(cid);
  const { cred } = target;
  // 刻意**不**在重登前删 credentials.json。
  // 「重新授权」要的是**拿到新凭据**，不是把旧的毁掉：授权流程要等人操作（扫码 / 粘回调），
  // 期间渠道处于「登录中」，而旧凭据在这段时间里本来还能正常服务。先删的后果是
  // **授权没走完（链接过期 / 没扫码 / 弹窗关掉）渠道就直接掉线**，账号池里的账号和
  // 额度却都还在 —— 界面上就是「未登录 + 账号生效中」这种自相矛盾的状态
  // （2026-10-24 实测：workbuddy / raccoon / catpaw 三连掉线即由此引起）。
  // 新凭据落盘走原子覆盖（`cred.save`），删旧文件没有任何收益，只留风险。

  // 微信路径：渠道自己声明了 loginWechat 才能走（共享层不含渠道知识）
  if (wechat) {
    const loginWechat = cred.loginWechat;
    if (!loginWechat) {
      console.error(`[login] channel ${target.config.cid} does not support --wechat login`);
      return 1;
    }
    const ui = new StdoutLoginUi(json, cid, observer);
    // CLI 下开终端粘贴通道：回调页是 404，授权码只在浏览器地址栏里，
    // 用户粘回终端才能让流程收尾（无观察者时这是唯一出路）。
    ui.enableStdinPaste();
    if (json) emit({ event: "start", mode: "login", force, realm, wechat: true, ...(cid ? { cid } : {}) });
    let ok = false;
    try {
      await runInChannel(target.config.cid, () =>
        loginWechat.call(cred, cred.resolveBaseUrl(realm), {
          // auth_url 只是「授权页在哪」；扫码必须用 onQr 给的那张 —— 授权页每次
          // 加载都会新生成 uuid，扫那一张的码与本轮长轮询不是同一个会话。
          onUrl: (url: string) => ui.setState("login", "授权链接（在浏览器中打开以完成授权）", url),
          onQr: (qr: string) => ui.setState("login", "用微信扫这张二维码，在手机上确认登录", "", qr),
          onStatus: (msg: string) => ui.setState("login", msg),
          // 长轮询拿不到时的兜底：让界面能把用户粘回的回调链接喂进来。
          // 走 `ui` 而不是直接摸 `observer`：CLI 下没有 observer，但 stdin
          // 也是一条能用的粘贴通道（否则终端用户根本无处可贴）。
          pasteCode: () => ui.takePastedCallback?.(),
        }),
      );
      ok = true;
    } catch (err) {
      ui.setState("error", `wechat login failed: ${String(err)}`);
    } finally {
      ui.closePasteReader();
    }
    if (ok && target) {
      captureIntoPool(target.config.cid);
      ui.setState("done", "登录成功，账号已入池。", "", "");
    }
    if (json) {
      const done: Record<string, unknown> = { event: "done", ok };
      if (ui.authUrl) done["auth_url"] = ui.authUrl;
      if (ok) {
        try {
          // 必须包渠道上下文：渠道的 `cred.load()` 内部用无参 `paths.*` 解析落点，
          // 裸调在仓库级多渠道模式下会抛错 → uid/domain/obtained_at **永远缺失**。
          const c = runInChannel(target.config.cid, () => cred.load());
          done["uid"] = c.uid;
          done["domain"] = c.domain;
          done["obtained_at"] = (c as { obtainedAt?: string }).obtainedAt ?? "";
        } catch {
          /* 读不到就不附 */
        }
      }
      emit(done);
    } else if (ok) {
      console.log("[login] 登录成功，账号已入池。");
    }
    return ok ? 0 : 1;
  }

  const ui = new StdoutLoginUi(json, cid, observer);
  // 同上：CLI 前台登录要能接收用户粘回的回调链接。
  ui.enableStdinPaste();
  if (json) emit({ event: "start", mode: "login", force, realm, ...(cid ? { cid } : {}) });

  // 已有凭据且未 force：login 是幂等的，不会重新授权 —— 必须明确说清，
  // 否则用户看到 "done" 以为重登成功，实际用的还是旧凭据（实测踩过：
  // 某些渠道 token 过期后 `login` 秒回 done，浏览器根本没开）。
  if (!force) {
    let existing: ReturnType<typeof cred.load> | null = null;
    try {
      existing = runInChannel(target.config.cid, () => cred.load());
    } catch {
      /* 未登录：走正常登录流程 */
    }
    if (existing) {
      // stdin 粘贴监听在函数入口就开了（enableStdinPaste），提前 return 也要关——
      // 漏关会让 readline 攥着 stdin 不放，进程（含 --test 的 worker）跑完不退。
      ui.closePasteReader();
      const uid = (existing as { uid?: string }).uid ?? "";
      if (json) {
        emit({ event: "done", ok: true, already_logged_in: true, note: "use `relogin` to re-authorize" });
      } else {
        console.log(
          `[login] 已有凭据${uid ? `（uid ${uid}）` : ""}，未做任何操作；` +
            `要重新授权（如 token 过期）用：mx relogin ${cid ?? "<cid>"}`,
        );
      }
      return 0;
    }
  }

  const ok = await runInChannel(target.config.cid, () =>
    authFlow.ensureLogin(ui, {
      interactive: true,
      baseUrl: cred.resolveBaseUrl(realm),
      // 重新授权（`mx relogin` / 控制台「添加账号」）：有凭据也要拿新授权链接
      force,
      ...(cid !== undefined ? { cid } : {}),
    }),
  ).finally(() => {
    // 登录结束（成败都算）：关掉 stdin 监听，否则进程挂着不退。
    ui.closePasteReader();
  });

  // 登录即入池：把刚拿到的凭证收进账号池（幂等；失败不影响登录结果）。
  // 必须包 `runInChannel`：`syncPool` 内部走 `cred.load()` → `paths.*`，
  // 而这些在多渠道模式下靠 ALS 上下文才知道为谁解析。
  if (ok && target) {
    captureIntoPool(target.config.cid);
    ui.setState("done", "登录成功，账号已入池。", "", "");
  } else {
    // 不再盖一层通用文案：渠道的错误信息里**已经写了原因与下一步**
    // （loomy 的「重跑时带上 msgid」、控制台两步登录的「已取消」）。
    // 再盖一句「登录未完成，请按上面的提示处理」会把「按提示做第二步」
    // 误导成「出错了」。
    if (!ui.lastMessage) ui.setState("error", "登录未完成，请重试。");
  }

  if (json) {
    const done: Record<string, unknown> = { event: "done", ok };
    if (ui.authUrl) done["auth_url"] = ui.authUrl;
    if (ok) {
      try {
        // 必须包渠道上下文：渠道的 `cred.load()` 内部用无参 `paths.*` 解析落点，
        // 裸调在仓库级多渠道模式下会抛错 → uid/domain/obtained_at **永远缺失**。
        const c = runInChannel(target.config.cid, () => cred.load());
        done["uid"] = c.uid;
        done["domain"] = c.domain;
        // obtainedAt 是可选字段（契约只要求 accessToken/uid/domain）
        done["obtained_at"] = (c as { obtainedAt?: string }).obtainedAt ?? "";
      } catch {
        /* 读不到就不附 */
      }
    }
    emit(done);
  } else if (ok) {
    console.log("[login] 登录成功，账号已入池。");
  }
  return ok ? 0 : 1;
}

export interface ServeOptions {
  addr: string;
  verbose: boolean;
  ensureLogin?: boolean;
  forceLogin?: boolean;
  json?: boolean;
  consoleEnabled?: boolean;
  realm?: string;
  /** 渠道 id：指定则只服务该渠道；省略 = 全部已注册渠道（仓库级网关）。 */
  cid?: string;
}

/**
 * 无窗口运行：控制台（可选）+ 登录检查 + 网关，直到进程被终止。
 *
 * 默认只**被动探测**登录状态；`ensureLogin`/`forceLogin` 时未登录会引导
 * 交互授权 —— 授权链接打到 stdout（不自动打开浏览器，由用户自行打开）。
 *
 * 多渠道路由（未指定 `cid` 且注册了多个渠道）时：逐个渠道探测/引导登录，
 * **任一渠道登录成功即启动网关** —— 未登录的渠道在请求时由网关返回 503
 * `not_authenticated`，不影响其它渠道。
 */
export async function runServe(options: ServeOptions): Promise<number> {
  const {
    addr,
    verbose,
    ensureLogin = false,
    forceLogin = false,
    json = false,
    consoleEnabled = true,
    realm = "auto",
    cid,
  } = options;
  const targets: Channel[] = cid !== undefined ? [getChannel(cid)] : channels();
  const multi = targets.length > 1;
  const prefix = `[${gateway.serviceName(cid)}]`;
  const logCid = cid ?? (targets.length === 1 ? targets[0]!.config.cid : undefined);

  /**
   * 运行日志同时落「按日 gateway.log / 渠道日志 / 错误日志」；控制台保留。
   *
   * 消息**先过凭据遮蔽**：上游会把 Authorization / token 回显进错误体，而错误体一路
   * 传到这里的调用点（如「upstream returned non-200: <原文>」）。日志是唯一汇聚点，
   * 在这里统一打码比要求每个调用点记得处理可靠。
   */
  const logLine = (message: string): void => {
    const line = `${prefix} ${redactSecrets(message)}`;
    appendGateway(line);
    if (logCid) {
      appendChannel(logCid, line);
    } else {
      // 多渠道路由：消息自带 `[cid]` 前缀时落到该渠道的日志目录
      const match = /^\[([a-z0-9][a-z0-9.-]*)\]/.exec(message);
      if (match && hasChannel(match[1])) appendChannel(match[1]!, line);
    }
    // `info:` 前缀 = 网关自己消化的降级路径（如「该渠道接不住这段输入，换渠道重试」），
    // 不是故障；关键词匹配会把 UnsupportedInputError 这类字面量骗进错误日志
    if (!message.startsWith("info:") && /(error|failed|timeout|reject|aborted|exception|unauthor)/i.test(line)) {
      appendError(line);
    }
    if (!json) console.error(line);
  };

  const state = new ServiceState(addr);
  if (json) emit({ event: "start", mode: "serve", addr, ui_prefix: REPO_UI_PREFIX, ...(cid ? { cid } : {}) });

  const bridge: console_.ControlBridge = {
    provider: () => state.snapshot(),
    // 主题持久化到 ~/.modelmux/setting.json（mode 已由路由层校验过取值域）；
    // 快照每次重算都会重新读文件，下一次轮询即带新值
    setTheme: (mode) => saveUserSettings({ theme: mode as ThemeMode }),
    retryLogin: () => {
      state.retryRequested = true;
    },
    // 控制台的「登录」按钮经此回调触发真实登录流程（本函数在 app 层，
    // 控制台层不认识它 —— 见 scripts/verify-layering.mjs）
    triggerLogin: (cid, force) => {
      // **同步**清掉上一轮的残留（done / error / 旧授权链接 / 待回答输入）：
      // 上一轮的状态会一直挂在 ServiceState 上（它是跨请求保留的字段），
      // 弹窗打开时先读到旧 `done` 就会直接显示「登录完成」而看不到新的授权链接。
      // 真实登录由下面的 setImmediate 之后才启动。
      state.beginLogin();
      // 把 state 当观察者传给登录流程：控制台没有 stdout 可看，
      // 授权链接必须落到 `/web/api/state`，否则页面永远等不到 auth_url。
      void runLogin({ cid, force, json: true, realm: "auto", observer: state }).catch((err) => {
        // 正常失败（拒绝授权/上游 4xx）会经 observer.setState("error") 反映到 /api/state；
        // 走到这里的只能是在**任何 setState 之前**就抛的错（渠道装配、baseUrl 解析等）
        // —— 不留痕的话控制台永远停在 probing，无任何可查线索。
        appendError(`web login failed before first state update (channel ${cid}): ${String(err)}`);
        state.setState("error", `login failed: ${String(err)}`);
      });
    },
    // 用户把回调链接粘回来 → 交给正在跑的那轮登录（一次性 code 的兜底通道）
    submitCallback: (raw) => state.submitPastedCallback(raw),
    // 渠道两步登录（如 loomy 短信验证码）向用户要输入
    submitInput: (value) => state.submitInput(value),
    // 弹窗关掉 → 不再等输入，让等待中的渠道立刻收尾
    cancelInput: () => state.cancelPendingInput(),
  };
  // 单端口模式：控制台 handler 挂载进网关的 /web 前缀（不再起独立 server）。
  // `consoleEnabled=false`（--no-console）时不注入，网关保持纯 API 行为。
  const consoleHandler = consoleEnabled
    ? console_.createConsoleHandler(bridge, REPO_UI_PREFIX)
    : null;

  let running: gateway.RunningGateway | null = null;
  let shuttingDown = false;

  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    state.quitting = true;
    // 停机阶段关网关失败没有补救动作可做：进程立刻要退，端口随进程释放；
    // 此时再抛错只会打断退出流程（有意忽略）。
    await running?.close().catch(() => {});
  };

  // 终止源统一化：SIGINT/SIGTERM/SIGHUP 与「监督者消失（IPC 断开）」都汇入 stopped，
  // 走同一条优雅停机。监督者场景：spawn 带 IPC fd（stdio 第 4 项），监督者被杀即触发
  // disconnect —— worker 干净离场、无人重生（见 docs/DAEMON-SUPERVISOR.md §4）。
  // 裸 `mx serve` 无 IPC，不挂此钩子，保持纯信号语义。
  let stopSignalled = (): void => {};
  const stopped = new Promise<void>((resolve) => {
    stopSignalled = resolve;
  });
  let stopReason: string | undefined;
  process.on("SIGINT", stopSignalled);
  process.on("SIGTERM", stopSignalled);
  process.on("SIGHUP", stopSignalled);
  if (typeof process.send === "function") {
    // IPC 场景 = 有监督进程：① 父端主动断开（disconnect）可瞬时感知；
    // ② 但 Windows 下父进程被杀/自退不保证触发 disconnect（实测），故叠加
    //    应用层心跳超时 —— 收不到监督者的 supervisor-ping 即判父死，保证收敛。
    let lastPing = Date.now();
    process.on("message", (m: unknown) => {
      if (m && typeof m === "object" && (m as { type?: string }).type === "supervisor-ping") {
        lastPing = Date.now();
      }
    });
    process.once("disconnect", () => {
      stopReason = "supervisor-gone";
      stopSignalled();
    });
    const WATCHDOG_MS = 8_000;
    const WATCHDOG_TICK_MS = 2_000;
    /** 上一次看门狗 tick 的时刻：用来识别「进程被系统挂起后恢复」。 */
    let lastCheckAt = Date.now();
    const watchdog = setInterval(() => {
      const now = Date.now();
      const jumped = timerJumped(lastCheckAt, now, WATCHDOG_TICK_MS);
      lastCheckAt = now;
      if (jumped) {
        // 系统刚从睡眠 / 休眠恢复：挂起期间两端的定时器一起冻结，ping 断档不代表监督者
        // 已死。把基线拨到当下、等下一个真实 ping —— 不这么做，每次唤醒都会误判
        // `supervisor-gone`，worker 以 code=0 退出再被监督者重生（2026-12-16 实测）。
        lastPing = now;
        return;
      }
      if (now - lastPing > WATCHDOG_MS) {
        stopReason = "supervisor-gone";
        stopSignalled();
      }
    }, WATCHDOG_TICK_MS);
    watchdog.unref(); // 不阻碍 shutdown 后的事件循环清空退出
  }

  // 登录探测 + 网关启动。
  //
  // **登录不是启动网关的前置条件**：控制台是 Web 端唯一的登录入口，而它就挂在网关
  //   同一个端口上 —— 「没登录就不监听」会形成「没登录 → 起不来 → 也没法登录」的死锁
  //   （2026-10-29 实测：全新机器 10 个渠道全未登录时 `mx start` 30s 超时、`mx web` 打不开）。
  //   未登录的渠道由请求路径按 not_authenticated(503) 处理，不影响网关与控制台。
  //   登录态改由**后台**探测循环补：控制台「登录」按钮或 CLI 会置 `retryRequested`。
  const worker = async (): Promise<void> => {
    /** 并行探测全部渠道登录态，返回「是否至少一路可用」。失败一律静默 —— 启动期不打扰。 */
    const probeLogin = async (): Promise<boolean> => {
      const results = await Promise.all(
        targets.map((channel) => {
          const { cred } = channel;
          const ui = new StdoutLoginUi(json, multi ? channel.config.cid : cid, undefined, true);
          return runInChannel(channel.config.cid, () =>
            authFlow.ensureLogin(ui, {
              interactive: ensureLogin || forceLogin,
              passiveNoProbe: true,
              ...(ensureLogin || forceLogin ? { baseUrl: cred.resolveBaseUrl(realm) } : {}),
              cid: channel.config.cid,
            }),
          ).then(
            (ok) => ok,
            () => false, // 探测失败（网络/凭据形态异常）不该拖住启动
          );
        }),
      );
      return results.some(Boolean);
    };

    await probeLogin();
    if (state.quitting) return;

    // 后台补登录：用户点控制台「登录」或 CLI 触发时再探一轮，成功即收工（失败继续等）。
    void (async () => {
      for (;;) {
        while (!state.retryRequested && !state.quitting) {
          await new Promise((r) => setTimeout(r, 500));
        }
        if (state.quitting) return;
        state.retryRequested = false;
        if (await probeLogin()) return;
      }
    })();

    try {
      running = await gateway.start(addr, {
        verbose,
        logger: logLine,
        ...(consoleHandler ? { console: consoleHandler, consolePrefix: REPO_UI_PREFIX } : {}),
      });
    } catch (err) {
      state.setGatewayError(String(err));
      state.setState("error", `gateway start failed: ${String(err)}`);
      if (json) emit({ event: "error", message: `gateway start failed: ${String(err)}` });
      return;
    }
    state.setState("running");
    if (json) {
      emit({
        event: "ready",
        gateway: `http://${state.base}`,
        console: consoleEnabled ? `http://${state.base}${REPO_UI_PREFIX}/` : "",
      });
    }
    // `/v1/models` 读目录快照文件：注册完全部渠道后必须重建一次，否则清单还是旧的
    refreshCatalog();

    // 网关 ready 即挂自动签到：逐渠道（未登录跳过 / 台账已签跳过 / 连败 3 次当日熔断）
    startAutoSignin(logLine);

    // 版本更新检测：每天一次，结果进控制台顶栏的版本胶囊（见 runtime/update-check.ts）
    startUpdateChecks(() => version(), logLine);

    // 额度保鲜：调度 tick 15 秒，逐账号按档位到期才查（活跃 1 分钟 / 空闲 3 分钟，
    // 见 docs/BILLING-REFRESH.md §2）—— 控制台的额度展示靠它，不依赖 8 小时 TTL
    // 或用户手动 `mx bill`。tick 间隔见 BILLING_REFRESH_INTERVAL_MS。
    // 每轮结束后对账一次：生效账号在冷却且池内有可用替代时提前切走，不让状态停到
    // 下一次请求 —— 否则空闲期间控制台会一直显示「当前生效: <冷却中>」。
    poolUsage.startBillingRefresher(logLine, () => reconcileCoolingActives(logLine));

    // 目录对账：定期对每个渠道重拉真实模型目录（实现了 catalog.refresh 的渠道才拉）。
    // 上游模型会下线/改名，旧缓存会让用户点到已失效的 id —— 对账是发现这件事的唯一途径。
    // 写前由共享层做快照；失败或空结果回退到上一份可用目录（见 runtime/channel-models.ts）。
    const catalogTimer = setInterval(() => {
      if (state.quitting) return;
      for (const channel of targets) {
        const refresh = channel.catalog.refresh;
        if (!refresh) continue; // 内置表渠道没有远端目录层
        const cid = channel.config.cid;
        void runInChannel(cid, async () => {
          const before = readChannelModels(cid) ?? [];
          try {
            await refresh.call(channel.catalog);
          } catch (err) {
            // 刷新失败：回退到最近一份可用快照，并留下可查的痕迹
            const restored = rollbackChannelModels(cid);
            logLine(
              `[catalog] refresh failed (${cid}): ${String(err)}` +
                (restored ? `; rolled back to ${restored}` : "; no snapshot to roll back to"),
            );
            return;
          }
          const after = readChannelModels(cid) ?? [];
          const gone = before.filter((m) => !after.some((a) => a.id === m.id)).map((m) => m.id);
          const added = after.filter((m) => !before.some((b) => b.id === m.id)).map((m) => m.id);
          if (gone.length > 0 || added.length > 0) {
            // 目录真的变了 → 跨渠道索引必须失效（它缓存了 30s，见 `CROSS_INDEX_TTL_MS`）
            invalidateCrossModelIndex();
            logLine(
              `[catalog] reconciled (${cid}): ${after.length} models` +
                (added.length > 0 ? `, +${added.length} (${added.slice(0, 5).join(", ")})` : "") +
                (gone.length > 0 ? `, -${gone.length} stale (${gone.slice(0, 5).join(", ")})` : ""),
            );
          }
        }).catch(() => {
          /* 对账整体失败：旧表继续用，下个周期再试 */
        });
      }
    }, catalogRefreshIntervalMs());
    catalogTimer.unref?.(); // 不阻止进程退出
    // 运行态轮询本地 /v1/models 把可用模型喂给控制台
    for (;;) {
      if (state.quitting) return;
      try {
        const resp = await fetch(`http://${state.base}/v1/models`, {
          signal: AbortSignal.timeout(3000),
        });
        if (resp.status === 200) {
          const payload = (await resp.json()) as { data?: Array<{ id?: string }> };
          const ids = (payload.data ?? []).map((m) => m.id ?? "").filter(Boolean);
          if (ids.length > 0) state.setModels(ids);
        }
      } catch {
        /* 轮询失败下轮再试 */
      }
      await new Promise((r) => setTimeout(r, 5000));
    }
  };

  void worker().catch((err) => {
    console.error(`${prefix} worker error: ${String(err)}`);
  });

  // 主线程阻塞直到终止源（信号 / 监督者消失）
  await stopped;

  await shutdown();
  if (json) emit({ event: "stopped", ...(stopReason ? { reason: stopReason } : {}) });
  // 有监督者时 IPC 通道是活跃 handle：不主动断开，进程会一直不退出，
  //    监督者等不到 exit 就永远不重生（实测：Web 点「重启」后网关卡死、不再服务）。
  if (typeof process.disconnect === "function" && process.connected) {
    process.disconnect();
  }
  return 0;
}
