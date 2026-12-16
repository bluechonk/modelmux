/**
 * 账号连败判据与 fetch 失败诊断文本。
 *
 * 背景（2026-12-16 实测）：睡眠唤醒后约 4 秒 DNS 不可用，池里 7 个渠道在同一分钟
 * 各累一次连败 → 全部熔断 → 网络已恢复但整池 20 分钟不可用。判据必须把**连接层**
 * 失败排除在账号连败之外；日志必须能看出「fetch failed」的真因。
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { countsAsAccountStreak } from "../dist/http/chat/attempt.js";
import { describeFetchFailure } from "../dist/http/chat/upstream.js";

describe("countsAsAccountStreak（账号连败判据）", () => {
  it("连接层失败不计连败", () => {
    assert.equal(countsAsAccountStreak({ status: 0, connectFailed: true }, false), false);
  });

  it("上游 5xx 照旧计连败", () => {
    assert.equal(countsAsAccountStreak({ status: 502, connectFailed: false }, false), true);
  });

  it("容量型过载不计连败", () => {
    assert.equal(countsAsAccountStreak({ status: 503, connectFailed: false }, true), false);
  });

  it("上游 4xx 业务错不计连败", () => {
    assert.equal(countsAsAccountStreak({ status: 400, connectFailed: false }, false), false);
    assert.equal(countsAsAccountStreak({ status: 429, connectFailed: false }, false), false);
  });

  it("status<=0 但未标记 connectFailed 时仍计（保守：不当成网络问题放行）", () => {
    assert.equal(countsAsAccountStreak({ status: 0 }, false), true);
  });
});

describe("describeFetchFailure（真因带出）", () => {
  it("把 cause 的 code 与 message 拼进诊断文本", () => {
    const err = Object.assign(new TypeError("fetch failed"), {
      cause: { code: "ENOTFOUND", message: "getaddrinfo ENOTFOUND example.invalid" },
    });
    const text = describeFetchFailure(err);
    assert.match(text, /fetch failed/);
    assert.match(text, /ENOTFOUND/);
    assert.match(text, /example\.invalid/);
  });

  it("没有 cause 时保持原样", () => {
    assert.equal(describeFetchFailure(new Error("boom")), "Error: boom");
  });

  it("超长 cause 文本截断到 200 字符", () => {
    const err = Object.assign(new Error("fetch failed"), {
      cause: { code: "ETIMEDOUT", message: "x".repeat(500) },
    });
    const text = describeFetchFailure(err);
    assert.ok(text.length < 400, `诊断文本过长：${text.length}`);
  });
});
