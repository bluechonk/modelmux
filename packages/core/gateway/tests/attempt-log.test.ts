/**
 * 访问日志的「候选级失败」与「请求级结论」分开记。
 *
 * 回归来源（2026-12-16 实测）：traecn 回 4011 业务错误帧 → 顺延到 codebuddycn 成功，
 * 访问日志却写成 `outcome: failure`、`error: 4011`、`message: "[traecn] …"` ——
 * 一条 200 成功的请求被记成失败，错误码还归到了前一家渠道。
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import {
  attachRequestLog,
  finishRequestLog,
  getRequestLog,
  localDate,
  noteAttemptError,
  noteRequestError,
  noteRequestRoute,
  noteRequestTried,
} from "../dist/runtime/log-store.js";
import * as paths from "../dist/runtime/paths.js";

let root = "";
let saved: string | undefined;

before(() => {
  root = mkdtempSync(join(tmpdir(), "modelmux-attempt-log-"));
  saved = process.env["MODELMUX_HOME"];
  process.env["MODELMUX_HOME"] = root;
});

after(() => {
  if (saved === undefined) delete process.env["MODELMUX_HOME"];
  else process.env["MODELMUX_HOME"] = saved;
  rmSync(root, { recursive: true, force: true });
});

/** 只实现 log-store 用到的三个成员（`setHeader` / `once` / `statusCode`）。 */
function fakeRes(): ServerResponse {
  return {
    statusCode: 200,
    setHeader: () => undefined,
    once: () => undefined,
  } as unknown as ServerResponse;
}

function bucket(name: "success" | "failure"): string {
  const file = join(paths.logsDir(), "access", localDate(), `${name}.log`);
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

describe("访问日志：候选级失败不污染最终结论", () => {
  it("首个候选失败、后一家成功 → 记 success，错误只留在 attempt_errors", () => {
    const res = fakeRes();
    const log = attachRequestLog("POST", "/v1/chat/completions", res);
    noteRequestRoute(res, {
      est: 10,
      candidates: ["traecn", "codebuddycn"],
      attempts: ["traecn", "codebuddycn"],
      skipped: [],
    });
    noteAttemptError(res, "traecn", "4011", "[traecn] We're sorry, your requests have exceeded the rate limit.");
    noteAttemptError(res, "traecn", "upstream_error", "[traecn] retry within the same channel");
    noteRequestTried(res, ["traecn", "codebuddycn"]);
    finishRequestLog(log, 200);

    const success = bucket("success");
    assert.ok(success.includes(log.id), "顺延后成功的请求应落 success.log");
    assert.ok(!bucket("failure").includes(log.id), "不能同时落进 failure.log");
    const row = JSON.parse(success.trim().split("\n").at(-1)!) as Record<string, unknown>;
    assert.equal(row["error"], undefined, "没有最终错误码（错误只在候选级）");
    assert.equal(row["outcome"], "success");
    assert.equal((row["attempt_errors"] as unknown[]).length, 2, "每个候选的失败都留着");
    assert.deepEqual((row["route"] as { tried?: string[] }).tried, ["traecn", "codebuddycn"]);
  });

  it("全部候选失败 → 记 failure，error 取最终那一家的码", () => {
    const res = fakeRes();
    const log = attachRequestLog("POST", "/v1/chat/completions", res);
    noteAttemptError(res, "traecn", "4011", "[traecn] rate limited");
    noteRequestError(res, "upstream_error", "[codebuddycn] HTTP 502: bad gateway");
    finishRequestLog(log, 502);

    const failure = bucket("failure");
    assert.ok(failure.includes(log.id));
    const row = JSON.parse(failure.trim().split("\n").at(-1)!) as Record<string, unknown>;
    assert.equal(row["error"], "upstream_error", "错误码取最终失败的那家");
    assert.equal(row["message"], "[codebuddycn] HTTP 502: bad gateway");
    assert.equal((row["attempt_errors"] as unknown[]).length, 1);
  });
});
