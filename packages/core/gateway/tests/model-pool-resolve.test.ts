/**
 * resolvePoolModel 的上游 id 回落护栏：旧 slug 不得被发出去。
 *
 * 2026-12-18 Loomy 实测：注册表/旧用户覆盖里的 `DeepSeek-V4.1-Flash` 仍被发出，
 * 上游 HTTP 200 却返回 model=spark-x2.6。桩渠道锁定四条行为：按规范名改投当前
 * 目录条目、有效 slug 原样保留、找不到判不可用、目录为空保留注册表兜底。
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { resolvePoolModel } from "../dist/pool/model-pool.js";
import { invalidateModelRegistry } from "../dist/pool/model-registry.js";
import type { Channel } from "../dist/runtime/channel.js";

let root = "";
let saved: string | undefined;

before(() => {
  root = mkdtempSync(join(tmpdir(), "modelmux-model-pool-"));
  saved = process.env["MODELMUX_HOME"];
  process.env["MODELMUX_HOME"] = root;
});

after(() => {
  if (saved === undefined) delete process.env["MODELMUX_HOME"];
  else process.env["MODELMUX_HOME"] = saved;
  rmSync(root, { recursive: true, force: true });
});

/** 写一份只有一个模型的注册表：`channels` 是 cid → slug。 */
function writeRegistry(channels: Record<string, string>): void {
  const doc = {
    version: 1,
    expose: ["deepseek-v4.1-flash"],
    models: {
      "deepseek-v4.1-flash": {
        contextWindow: 1_000_000,
        maxOutput: 128_000,
        inputModalities: ["text"],
        channels,
      },
    },
  };
  writeFileSync(join(root, "models.json"), `${JSON.stringify(doc, null, 2)}\n`, "utf8");
  invalidateModelRegistry();
}

/** 目录形态的桩渠道：`exposedIds` 可配、`resolveModel` 默认恒等。 */
function stubChannel(cid: string, ids: string[], resolve?: (name: string) => string): Channel {
  return {
    config: {
      cid,
      display: `Stub ${cid}`,
      version: "0.0.0",
      defaultAddr: "127.0.0.1:1",
      uiPort: 2,
      debugDumpEnv: `${cid.toUpperCase()}_DUMP`,
    },
    upstream: { DISPLAY_NAME: `Stub ${cid}` },
    catalog: { exposedIds: () => ids, resolveModel: resolve ?? ((name: string) => name) },
  } as unknown as Channel;
}

describe("resolvePoolModel：注册表 slug 与渠道当前目录的护栏", () => {
  it("注册表旧 slug 不在当前目录：按规范名用当前条目顶上", () => {
    writeRegistry({ "stale-a": "DeepSeek-V4.1-Flash" });
    const channel = stubChannel("stale-a", ["deepseek-v4.1-flash-1214"]);
    assert.equal(resolvePoolModel(channel, "deepseek-v4.1-flash"), "deepseek-v4.1-flash-1214");
  });

  it("注册表 slug 仍在渠道目录里：原样保留（同族别的条目不能把它换掉）", () => {
    writeRegistry({ "stale-b": "DeepSeek-V4.1-Flash" });
    const channel = stubChannel("stale-b", ["DeepSeek-V4.1-Flash", "deepseek-v4.1-flash-1214"]);
    assert.equal(resolvePoolModel(channel, "deepseek-v4.1-flash"), "DeepSeek-V4.1-Flash");
  });

  it("旧 slug 不在目录且找不到同族当前条目：返回 null，不把旧 slug 发出去", () => {
    writeRegistry({ "stale-c": "retired-model" });
    const channel = stubChannel("stale-c", ["some-other-model"]);
    assert.equal(resolvePoolModel(channel, "deepseek-v4.1-flash"), null);
  });

  it("目录为空（未登录 / 尚未拉到）：保持注册表兜底", () => {
    writeRegistry({ "stale-d": "any-declared-slug" });
    const channel = stubChannel("stale-d", []);
    assert.equal(resolvePoolModel(channel, "deepseek-v4.1-flash"), "any-declared-slug");
  });

  it("catalog.resolveModel() 给出的映射优先于注册表兜底（不被目录校验改写）", () => {
    writeRegistry({ "stale-e": "registry-slug" });
    const channel = stubChannel("stale-e", ["some-other-model"], (name) =>
      name === "deepseek-v4.1-flash" ? "mapped-upstream" : name,
    );
    assert.equal(resolvePoolModel(channel, "deepseek-v4.1-flash"), "mapped-upstream");
  });

  it("随包注册表的 deepseek-v4.1-flash 对 Loomy 使用当前目录 id", () => {
    const doc = JSON.parse(readFileSync(new URL("../models.json", import.meta.url), "utf8")) as {
      models: Record<string, { channels: Record<string, string> }>;
    };
    assert.equal(doc.models["deepseek-v4.1-flash"]?.channels["loomy"], "deepseek-v4.1-flash-1214");
  });
});
