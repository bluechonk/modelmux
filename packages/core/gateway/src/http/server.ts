/**
 * 本地 OpenAI Chat Completion 透明代理网关：路由与生命周期。
 *
 * 结构：
 * - 本文件：`createHandler`（路由分发）/ `makeApp` / `start` / `describe` / `splitAddr`
 * - `chat/relay.ts`：聊天转发的**编排**（候选排序、失败转移、额度耗尽换号、结果回传）——
 *   由 `handleChat` 承载
 * - `chat/`（channel/candidates/errors/stream/queue/upstream/auth）与
 *   `wire/sse-stream.ts` / `portfree.ts`：转发链路的分块、SSE 规范化与端口自愈
 *
 * 渠道差异全部由注册的 `Channel` 提供，本层不含任何渠道知识（见 `docs/POOL-ARCHITECTURE.md`）。
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { channelCount, channelFor, channels, type UpstreamConfig } from "../runtime/channel.js";
import { ensureCatalog } from "../pool/catalog-snapshot.js";
import { ownerOf } from "../pool/model-family.js";
import { loadModelRegistry } from "../pool/model-registry.js";
import { poolModels } from "../pool/pool-targets.js";
import { inChannel } from "./chat/channel.js";
import { baseUrlOf, bindFreeServer, displayBase } from "./portfree.js";
import { handleChat, handleCountTokens, handleMessages, handleResponses } from "./chat/relay.js";
import { writeJson, writeJsonError } from "./chat/errors.js";
import { attachRequestLog, noteRequestDetail, noteRequestUa } from "../runtime/log-store.js";

/**
 * 服务标识：出现在 `/health` 应答里。
 *
 * 为什么需要它：同一端口上可能跑着**其它实现或其它项目的网关**，
 * 它们同样返回 `{"ok":true}`。只按 `ok` 判定会让 `status` 把别人的进程
 * 报成「自己的网关 OK」，而请求实际发去了另一个程序。
 * 故 `daemon.gatewayHealthy()` 会核对 `service` 字段。
 *
 * 取值：单渠道模式为**渠道身份 `cid`**；多渠道路由下为仓库级身份 `modelmux`
 * —— 它同时服务所有已注册渠道。
 */
export function serviceName(cid?: string): string {
  if (cid !== undefined) return channelFor(cid).config.cid;
  if (channelCount() === 1) return channels()[0]!.config.cid;
  return "modelmux";
}

/** 本进程认得的全部服务标识（单渠道的 `cid` 与仓库级的 `modelmux`）。 */

export function knownServiceNames(): string[] {
  return ["modelmux", ...channels().map((c) => c.config.cid)];
}

/** 本实现的语言标识（供 status 区分同端口上的其它实现）。 */

export const IMPLEMENTATION = "typescript";

/**
 * 请求处理器异常的日志形态：**带堆栈**。
 *
 * 只记 `String(err)` 会丢掉定位信息——一句话 `Cannot read properties of undefined
 * (reading 'length')` 无法告诉我们是哪一处 `.length`（实测 2026-11-25：只能全仓静态
 * 排查候选点）。堆栈进日志后同类问题按调用链直接定位。
 */
function formatHandlerError(err: unknown): string {
  return err instanceof Error && err.stack ? err.stack : String(err);
}


export interface GatewayOptions {
  verbose?: boolean;
  logger?: (message: string) => void;
  /**
   * 控制台 Web UI 的挂载点（**可选注入**）。
   *
   * 单端口模式（`mx web` / `mx start --web`）时传入 `createConsoleHandler(bridge, "/web")`，
   * 网关会在 `/web` 与 `/web/*` 前缀下转发给它；不传时网关行为与纯 API 服务完全一致
   * （保持 gateway 不被 UI 耦合）。
   */
  console?: (req: IncomingMessage, res: ServerResponse) => void;
  /** 控制台挂载前缀（默认 `/web`）。 */
  consolePrefix?: string;
}


/** 错误响应 JSON 结构：`{"error":{"type","code","message"}}`。 */


function handleModels(res: ServerResponse): void {
  // 数据源是**统一模型注册表**（`<root>/models.json`）：读文件即返回，不再聚合渠道目录。
  // 规格是产品声明（见 docs/CONTRACT-TS.md §4.1）；每请求读一次盘（几 KB）换「改完立即生效」。
  // 只列**已开放且有渠道能供给**的模型：`expose` 了但一家都没登录时不该对外报名。
  const { registry, source, error } = loadModelRegistry();
  const generatedAt = new Date().toISOString();
  const entries = poolModels().map((id) => {
    const row = registry.models[id]!;
    return {
      id,
      name: id,
      object: "model",
      // Anthropic 形态补充：Claude Code 的模型发现按它解析，缺了选择器只剩「默认模型」
      type: "model",
      owned_by: ownerOf(id),
      display_name: id,
      created_at: generatedAt,
      context_window: row.contextWindow,
      max_output_tokens: row.maxOutput,
      input_modalities: row.inputModalities,
      output_modalities: ["text"],
      effort: null,
      multiplier: null,
      marketing: "",
      // `registry` = 来自 `models.json` 的声明值（不再是上游实时探测值）
      meta_sources: {
        context_window: "registry",
        max_output_tokens: "registry",
        effort: "default",
      },
    };
  });
  writeJson(res, {
    object: "list",
    // 扩展字段：客户端据此判断目录新鲜度（官方 GET /models 没有）
    generated_at: generatedAt,
    // 注册表读不到时如实告知，但仍返回内置默认表的内容（不让客户端看到空列表）
    registry_source: source,
    ...(error === undefined ? {} : { registry_error: error }),
    data: entries,
    // Anthropic 分页信封：单页全量，恒 has_more=false
    has_more: false,
    first_id: entries[0]?.id ?? null,
    last_id: entries.at(-1)?.id ?? null,
  });
}


function handleHealth(res: ServerResponse): void {
  const list = channels();
  const status: Record<string, unknown> = {
    ok: true,
    service: serviceName(),
    implementation: IMPLEMENTATION,
  };

  const per: Array<Record<string, unknown>> = [];
  let anyLoggedIn = false;
  for (const channel of list) {
    const entry: Record<string, unknown> = {
      cid: channel.config.cid,
      display: channel.upstream.DISPLAY_NAME,
    };
    try {
      inChannel(channel, () => channel.cred.load());
      entry["logged_in"] = true;
      anyLoggedIn = true;
    } catch (err) {
      // 未登录**不算网关不健康** —— 网关可用性与凭据状态是两件事。
      // 把未登录报成 unhealthy 会让守护进程的 start 逻辑反复重启网关。
      entry["logged_in"] = false;
      // 只给错误**类别**，不给原文：`NotLoggedInError` 的消息里带 credentials.json
      // 的绝对路径，而 `/health` 无鉴权 —— 原文等于把本机目录结构告诉任何调用方。
      entry["detail"] = err instanceof Error ? err.name : "error";
    }
    per.push(entry);
  }

  if (list.length === 1) {
    const only = per[0]!;
    status["logged_in"] = only["logged_in"] ?? false;
    if (only["detail"] !== undefined) status["detail"] = only["detail"];
  } else {
    // 多渠道路由：顶层是「任一已登录」，逐渠道明细在 channels[]
    status["logged_in"] = anyLoggedIn;
    status["channels"] = per;
  }
  writeJson(res, status);
}


export const ENDPOINTS = [
  "/v1/chat/completions",
  "/v1/messages",
  "/v1/messages/count_tokens",
  "/v1/responses",
  "/v1/models",
  "/health",
];


function handleRoot(req: IncomingMessage, res: ServerResponse, path: string): void {
  if (path === "/") {
    const list = channels();
    writeJson(res, {
      service: serviceName(),
      display: list.length === 1 ? list[0]!.upstream.DISPLAY_NAME : "modelmux",
      channels: list.map((c) => c.config.cid),
      endpoints: ENDPOINTS,
    });
    return;
  }
  // 未知路径：把 UA 记下来，下一次幽灵探针（`HEAD /api/hello` 之类）就能认领来源
  noteRequestUa(res, req.headers["user-agent"]);
  writeJsonError(res, 404, "not_found", `unknown path ${path}`);
}

/** 构造 HTTP 请求处理器（供 server 与测试共用）。 */

export function createHandler(opts: GatewayOptions = {}) {
  const options: Required<GatewayOptions> = {
    verbose: opts.verbose ?? false,
    logger: opts.logger ?? ((m: string) => console.error(`[${serviceName()}] ${m}`)),
    console: opts.console ?? (() => {}),
    consolePrefix: opts.consolePrefix ?? "/web",
  };

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // 畸形 request-target（如 `GET //[`）会让 `new URL()` 抛 `ERR_INVALID_URL`。
    // 这个解析必须在 try 之外完成（日志与路由都要用 path），所以它自己兜住并回 400 ——
    // 否则异常会变成 unhandled rejection，Node 直接**终止进程**（实测：整个网关掉线，
    // 该请求连一个字节的响应都没有）。
    let path: string;
    try {
      path = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
      if (!res.headersSent) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid request target" }));
      }
      return;
    }
    // 控制台静态资源不记访问日志（噪音大）；API / 健康检查 / 根路径都记
    const consolePath = opts.console !== undefined &&
      (path === options.consolePrefix || path.startsWith(`${options.consolePrefix}/`));
    if (!consolePath) attachRequestLog(req.method ?? "GET", path, res);
    try {
      // —— 控制台 Web UI（可选挂载；未注入时下面的 live 检查会直接跳过）——
      if (opts.console) {
        const prefix = options.consolePrefix;
        // `/web` 无尾斜杠时补一个 301，保证 SPA 里的相对资源路径解析正确
        if (path === prefix) {
          res.writeHead(301, { Location: `${prefix}/` });
          res.end();
          return;
        }
        if (path.startsWith(`${prefix}/`)) {
          options.console(req, res);
          return;
        }
      }
      if (path === "/v1/chat/completions") {
        await handleChat(req, res, options);
        return;
      }
      // 协议入站：Anthropic Messages（Claude Code）与 OpenAI Responses（Codex）——
      // 请求翻译成内部 chat 形态后复用同一条转发管线，回程按协议编码
      if (path === "/v1/messages") {
        await handleMessages(req, res, options);
        return;
      }
      if (path === "/v1/messages/count_tokens") {
        await handleCountTokens(req, res);
        return;
      }
      if (path === "/v1/responses") {
        await handleResponses(req, res, options);
        return;
      }
      if (path === "/v1/models") {
        if (req.method !== "GET") {
          writeJsonError(res, 405, "method_not_allowed", "use GET");
          return;
        }
        handleModels(res);
        return;
      }
      if (path === "/health") {
        handleHealth(res);
        return;
      }
      handleRoot(req, res, path);
    } catch (err) {
      // 异常详情走 detail 字段（`message` 随后会被 writeJsonError 写成给客户端的通用文案）
      noteRequestDetail(res, String(err));
      options.logger(`request handler error: ${formatHandlerError(err)}`);
      if (!res.headersSent) {
        writeJsonError(res, 500, "internal_error", "gateway internal error; see logs");
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  };
}


export interface RunningGateway {
  server: Server;
  addr: string;
  close: () => Promise<void>;
}

/** 构造一个未监听的 HTTP server（供测试直接 listen(0)）。 */

export function makeApp(opts: GatewayOptions = {}): Server {
  const handler = createHandler(opts);
  return createServer((req, res) => {
    // handler 是 async：`void` 丢弃返回的 Promise，一旦它内部抛出未被 try 覆盖的异常，
    // 就成了 unhandled rejection 并终止进程。handler 的第一段（URL 解析）已自带兜底，
    // 这里再补一层，保证任何遗漏都只影响这一个请求。
    void handler(req, res).catch((err: unknown) => {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "gateway internal error" }));
      } else if (!res.writableEnded) {
        res.end();
      }
      opts.logger?.(`request handler threw outside try: ${formatHandlerError(err)}`);
    });
  });
}

/** 在指定地址上启动网关（端口自愈）。 */

export async function start(addr: string, opts: GatewayOptions = {}): Promise<RunningGateway> {
  const [host, portText] = splitAddr(addr);
  const port = Number.parseInt(portText, 10);
  // 端口非法时 `server.listen` 抛的是 `ERR_SOCKET_BAD_PORT`，错误信息与用户输入的
  // `--addr` 完全对不上（`--addr "[::1]"` 这类漏写端口就会撞上）。提前给出明确错误。
  // 0 合法 —— 那是「让系统分配空闲端口」（测试与临时实例用）。
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid listen address "${addr}": port must be 0-65535 (e.g. 127.0.0.1:4412 or [::1]:4412)`);
  }
  const logger =
    opts.logger ?? ((m: string) => console.error(`[${serviceName()}] ${m}`));
  const server = await bindFreeServer(host, port, logger);
  const handler = createHandler({ ...opts, logger });
  server.on("request", (req, res) => {
    // 与 makeApp 同口径：handler 抛到 try 之外的异常不能变成进程级的 unhandled rejection
    void handler(req, res).catch((err: unknown) => {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "gateway internal error" }));
      } else if (!res.writableEnded) {
        res.end();
      }
      logger(`request handler threw outside try: ${formatHandlerError(err)}`);
    });
  });

  const actualPort = (server.address() as { port: number } | null)?.port ?? port;
  return {
    server,
    addr: `${host}:${actualPort}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

/**
 * 解析 `host:port`（支持 `[v6]:port`）。
 *
 * 只做拆分，**不校验端口**：调用方（`start`）负责把非法端口变成一条说得清的错误。
 * 拆分保持宽松是有意的 —— `splitAddr` 也被 `describe` / `baseUrlOf` 这类纯展示路径
 * 使用，那里不该因为端口写错就抛。
 */
export function splitAddr(addr: string): [string, string] {
  if (addr.startsWith("[")) {
    const close = addr.indexOf("]");
    if (close < 0) return ["127.0.0.1", addr];
    const host = addr.slice(1, close);
    const rest = addr.slice(close + 1);
    // 方括号之后只允许空或 `:port`：`[::1]evil` 不是合法监听地址，按无端口处理
    if (rest !== "" && !rest.startsWith(":")) return ["127.0.0.1", addr];
    return [host, rest.startsWith(":") ? rest.slice(1) : ""];
  }
  const idx = addr.lastIndexOf(":");
  if (idx < 0) return ["127.0.0.1", addr];
  return [addr.slice(0, idx) || "127.0.0.1", addr.slice(idx + 1)];
}

/** 供 headless/serve 复用的展示信息。 */

export function describe(addr: string): { base: string; url: string } {
  return { base: displayBase(addr), url: baseUrlOf(addr) };
}

export type { UpstreamConfig };
