/**
 * 上游 200 但**流内投递额度错误帧**时的换候选。
 *
 * 账号池的意义是切号对客户端透明：额度耗尽不该把上游错误原文塞进用户的流里把 Agent
 * 任务打断。上游（traecn / catpaw / qoder 系）对这类失败回 `HTTP 200` + `event:error`。
 *
 * 判据是「上游还没吐过任何内容帧」—— 客户端一个字节都没收到，吞掉错误帧换下一条候选；
 * 已吐过内容是 SSE 硬限制（头已发），只能按截断收尾。两侧分别钉住。
 * 全程离线：两个合成渠道 + 一个假上游，按 Authorization 决定回哪种流。
 */

import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { captureActive } from "../dist/runtime/account-pool.js";
import { clearChannels, setChannel, type Channel, type ChannelConfig } from "../dist/runtime/channel.js";
import { registerChannelSupply } from "./registry-seed.ts";
import * as gateway from "../dist/http/server.js";
import * as paths from "../dist/runtime/paths.js";
import * as poolUsage from "../dist/pool/pool-usage.js";

/** 额度错误帧：形态与 traecn 的 `4008` / catpaw 的余额闸门同构（`event:error` + 业务码）。 */
const QUOTA_FRAME = JSON.stringify({ error: { code: "4008", message: "quota exhausted: 将在 2026-12-10 00:00:00 重置" } });

/**
 * 假上游：
 * - token 含 `quota` → 200 + 只投一条额度错误帧（零内容帧）；
 * - token 含 `halfquota` → 200 + 先投一条内容帧，再投额度错误帧（已产出侧）；
 * - 其余 → 正常流。
 */
async function fakeUpstream(): Promise<{ server: Server; url: string; hits: () => string[] }> {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const auth = String(req.headers["authorization"] ?? "");
    seen.push(auth);
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (auth.includes("halfquota")) {
        const chunk = JSON.stringify({
          id: "c1",
          object: "chat.completion.chunk",
          created: 1,
          model: "m1",
          choices: [{ index: 0, delta: { content: "partial" }, finish_reason: null }],
        });
        res.write(`data: ${chunk}\n\n`);
        res.write(`data: ${QUOTA_FRAME}\n\n`);
        res.end();
        return;
      }
      // 先内容、后额度错误，且**不发 finish_reason**：用来测「已产出后错误帧是否照常写出」。
      // 发了 finish_reason 的话翻译器会报 isDone()、网关提前停止读上游，根本读不到那帧错误。
      if (auth.includes("streamthenquota")) {
        const chunk = JSON.stringify({
          id: "c1",
          object: "chat.completion.chunk",
          created: 1,
          model: "m1",
          choices: [{ index: 0, delta: { content: "partial" }, finish_reason: null }],
        });
        res.write(`data: ${chunk}\n\n`);
        res.write(`data: ${QUOTA_FRAME}\n\n`);
        res.end();
        return;
      }
      if (auth.includes("quota")) {
        res.write(`data: ${QUOTA_FRAME}\n\n`);
        res.end();
        return;
      }
      const chunk = JSON.stringify({
        id: "c1",
        object: "chat.completion.chunk",
        created: 1,
        model: "m1",
        choices: [{ index: 0, delta: { content: "hello" }, finish_reason: null }],
      });
      const done = JSON.stringify({
        id: "c1",
        object: "chat.completion.chunk",
        created: 1,
        model: "m1",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
      });
      res.write(`data: ${chunk}\n\n`);
      res.write(`data: ${done}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
  });
  return { server, url: `http://127.0.0.1:${port}`, hits: () => seen.slice() };
}

/** 合成渠道：`openai` 线型（loomy / workbuddy / raccoon / codebuddycn 同构）。 */
function makeChannel(cid: string, upstreamUrl: string, quotaSignal?: Channel["upstream"]["quotaSignal"]): Channel {
  registerChannelSupply(cid, ["deepseek-v4.1-flash"]);
  const config: ChannelConfig = {
    cid,
    display: `Synth ${cid}`,
    version: "0.0.0",
    defaultAddr: "127.0.0.1:1",
    uiPort: 2,
    debugDumpEnv: `${cid.toUpperCase()}_DUMP`,
  };
  const load = (): Record<string, unknown> =>
    JSON.parse(readFileSync(paths.credentialsPath(cid), "utf8")) as Record<string, unknown>;
  return {
    config,
    cred: {
      DEFAULT_BASE_URL: upstreamUrl,
      NotLoggedInError: class NotLoggedInError extends Error {},
      load,
      save: async () => {},
      login: async () => load(),
      refresh: async () => load(),
      resolveBaseUrl: () => upstreamUrl,
    },
    upstream: {
      DEFAULT_BASE_URL: upstreamUrl,
      WIRE: "openai" as const,
      DISPLAY_NAME: `Synth ${cid}`,
      UpstreamUnauthorized: class UpstreamUnauthorized extends Error {},
      defaultConfig: () => ({ baseUrl: upstreamUrl }),
      loadConfig: () => [{ baseUrl: upstreamUrl }, false],
      saveConfig: async () => {},
      chatUrl: () => `${upstreamUrl}/chat`,
      modelsUrl: () => `${upstreamUrl}/models`,
      buildHeaders: () => ({ Authorization: `Bearer tok-${cid}` }),
      buildChatBody: (req: Record<string, unknown>, model: string) => ({ ...req, model }),
      fetchModels: async () => ({}),
      resolveConfig: () => ({ baseUrl: upstreamUrl }),
      ...(quotaSignal ? { quotaSignal } : {}),
    },
    catalog: { exposedIds: () => ["deepseek-v4.1-flash"], resolveModel: (n: string) => n },
    billing: {
      CreditsError: class CreditsError extends Error {},
      fetchCredits: async () => ({ ok: true, total: {}, packages: [] }),
    },
  } as unknown as Channel;
}

function seedAccount(cid: string): void {
  mkdirSync(paths.channelDir(cid), { recursive: true });
  writeFileSync(
    paths.credentialsPath(cid),
    `${JSON.stringify({ accessToken: `tok-${cid}`, refreshToken: "r", uid: `u-${cid}`, domain: "d" }, null, 2)}\n`,
    "utf8",
  );
  captureActive(cid);
}

async function chat(addr: string, stream: boolean): Promise<{ status: number; text: string }> {
  const resp = await fetch(`http://${addr}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "deepseek-v4.1-flash",
      messages: [{ role: "user", content: "hi" }],
      stream,
    }),
  });
  return { status: resp.status, text: await resp.text() };
}

describe("流内额度错误帧：零产出换候选、已产出如实告知", () => {
  let root = "";
  let upstream: Awaited<ReturnType<typeof fakeUpstream>>;
  let gw: gateway.RunningGateway;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "modelmux-quota-swap-"));
    process.env["MODELMUX_HOME"] = root;
    upstream = await fakeUpstream();
    clearChannels();
    // 渠道声明与 traecn 同构的判据：报文含 4008 即额度耗尽
    const traeLikeQuota = (status: number, body: string): "balance" | null =>
      status === 200 && body.includes("4008") ? "balance" : null;
    setChannel(makeChannel("quotaalpha", upstream.url, traeLikeQuota));
    setChannel(makeChannel("beta", upstream.url, traeLikeQuota));
    seedAccount("quotaalpha");
    seedAccount("beta");
    poolUsage.writeBilling("quotaalpha", { total: { remain: 900, unit: "credits" } });
    poolUsage.writeBilling("beta", { total: { remain: 100, unit: "credits" } });
    gw = await gateway.start("127.0.0.1:0", { logger: () => {} });
  });

  after(async () => {
    await gw?.close().catch(() => {});
    await new Promise<void>((r) => upstream.server.close(() => r()));
    delete process.env["MODELMUX_HOME"];
    clearChannels();
    rmSync(root, { recursive: true, force: true });
  });

  it("流式：零产出时的额度错误帧被吞掉，客户端只看到下一条候选的正常内容", async () => {
    const mark = upstream.hits().length;
    const { status, text } = await chat(gw.addr, true);
    const hits = upstream.hits().slice(mark);
    assert.equal(status, 200, text);
    assert.match(text, /hello/, "换到的候选必须真的把内容送到客户端");
    assert.ok(!/4008|quota exhausted/.test(text), `额度错误原文绝不能出现在客户端流里：${text.slice(0, 300)}`);
    assert.deepEqual(
      hits.map((h) => (h.includes("quota") ? "quota" : "ok")),
      ["quota", "ok"],
      "先试额度耗尽渠道、再试正常渠道（顺序即候选顺序）",
    );
  });

  it("非流式：同样换候选", async () => {
    // 上一个用例已把 quotaalpha 账号冷却 —— 不清账本这里会直接命中 beta，测不到换号
    poolUsage.resetPoolLedgerForTest();
    poolUsage.writeBilling("quotaalpha", { total: { remain: 900, unit: "credits" } });
    poolUsage.writeBilling("beta", { total: { remain: 100, unit: "credits" } });
    captureActive("quotaalpha");
    const mark = upstream.hits().length;
    const { status, text } = await chat(gw.addr, false);
    const hits = upstream.hits().slice(mark);
    assert.equal(status, 200, text);
    assert.match(text, /hello/);
    assert.ok(!/4008/.test(text), "非流式也不能把额度错误透给客户端");
    assert.equal(hits.length, 2, "第一条额度耗尽必须再试第二条");
  });

  it("额度耗尽的账号被冷却，且不因这次失败冷却整个渠道", () => {
    const ledger = poolUsage.ledgerSnapshot() as {
      channels?: Record<string, { fail?: number; cooldown_until?: number; accounts?: Record<string, { cooldown_until?: number }> }>;
    };
    const alpha = ledger.channels?.["quotaalpha"];
    assert.ok((alpha?.fail ?? 0) >= 1, `额度失败必须补记，否则可靠性系数被反向抬高：${JSON.stringify(alpha)}`);
    assert.equal(alpha?.cooldown_until, 0, "账号冷却即可，不该整家渠道冷却");
  });

  /**
   * 已产出后再遇额度错误：**当前行为是静默截断**（客户端只看到已交付的内容）。
   *
   * 成因不在本文件的改动范围：`stream.ts` 在翻译器报 `isDone()`（收到 finish_reason）
   * 后就停止读上游，后续那帧额度错误根本不会被读到。这是「正常收尾后不再等」的
   * 合理设计带来的副作用 —— 要改得先回答「finish_reason 之后还该不该继续读」，
   * 属另一个决策，不在这里顺手改。
   *
   * 本条只钉住**现状**：不能因为吞帧改动而让已产出路径变得更糟（比如把半截内容也丢了）。
   * 真机若遇到「输出一半被额度打断」，看到的是内容截断而不是错误 —— 已知边界。
   */
  it("已产出后遇额度错误：内容保留、当前静默截断（已知边界）", async () => {
    clearChannels();
    const traeLikeQuota = (status: number, body: string): "balance" | null =>
      status === 200 && body.includes("4008") ? "balance" : null;
    setChannel(makeChannel("halfquota", upstream.url, traeLikeQuota));
    setChannel(makeChannel("beta", upstream.url, traeLikeQuota));
    seedAccount("halfquota");
    seedAccount("beta");
    poolUsage.writeBilling("halfquota", { total: { remain: 900, unit: "credits" } });
    poolUsage.writeBilling("beta", { total: { remain: 100, unit: "credits" } });

    const { status, text } = await chat(gw.addr, true);
    assert.equal(status, 200, "头已发，状态码改不了");
    assert.match(text, /partial/, "已交付的内容不能丢");
  });

  /**
   * 已产出后的额度错误帧**必须照常写出**，不能被吞。
   *
   * 这条专门盯一个曾出现过的实现缺陷：`onFrame` 的 `hasProduced` 若取闭包快照
   * （relay 期间恒为初始值），「先吐内容、后报额度」会被误判成零产出 —— 错误帧被吞、
   * `swallowed > 0` 又让上层不换候选，客户端拿到一条**没有收尾**的截断流。
   *
   * 与上一条的区别：假上游这里**不发 finish_reason**（否则翻译器报 `isDone()` 会提前
   * 停止读上游，根本读不到那帧错误，测不到吞帧判断本身）。
   */
  it("已产出后的额度错误帧照常写出（防闭包快照误判）", async () => {
    clearChannels();
    const traeLikeQuota = (status: number, body: string): "balance" | null =>
      status === 200 && body.includes("4008") ? "balance" : null;
    setChannel(makeChannel("streamthenquota", upstream.url, traeLikeQuota));
    seedAccount("streamthenquota");
    poolUsage.writeBilling("streamthenquota", { total: { remain: 900, unit: "credits" } });

    const { status, text } = await chat(gw.addr, true);
    assert.equal(status, 200);
    assert.match(text, /partial/, "已交付的内容不能丢");
    assert.match(text, /4008|quota exhausted/, "已产出后错误帧必须送达，不能被吞成截断流");
  });
});
