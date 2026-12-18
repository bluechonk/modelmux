/**
 * PID 复用防护：清理陈旧 PID 文件前先核对命令行身份（`supervise` / `serve`）。
 *
 * 背景（2026-12-17 实测）：休眠重启后 `gateway.pid` 的 21400 被系统复用成了无关程序，
 * `start` 只看 pidAlive 就试图 taskkill 它（被权限拒绝才没杀成）。这批用例锁住判据的
 * 保守边界：只有「CLI 入口 + 对应子命令」才算自己的进程。
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  isModelmuxRoleCommandLine,
  processCommandLine,
} from "../dist/app/lifecycle/process.js";

describe("isModelmuxRoleCommandLine：命令行身份判据", () => {
  it("源码形态的监督者（cli.js + supervise）→ 只认 supervise", () => {
    const line =
      '"C:\\Program Files\\nodejs\\node.exe" C:\\Users\\x\\modelmux\\packages\\cli\\dist\\cli.js supervise --addr 127.0.0.1:4412 --ui-port 4412 --json';
    assert.equal(isModelmuxRoleCommandLine(line, "supervise"), true);
    assert.equal(isModelmuxRoleCommandLine(line, "serve"), false);
  });

  it("bundle 形态的 worker（cli.bundle.js + serve）→ 只认 serve", () => {
    const line = '"/usr/bin/node" /opt/modelmux/dist/cli.bundle.js serve --addr 127.0.0.1:4412 --json';
    assert.equal(isModelmuxRoleCommandLine(line, "serve"), true);
    assert.equal(isModelmuxRoleCommandLine(line, "supervise"), false);
  });

  it("回落的 cli/index.js 入口也可识别", () => {
    assert.equal(
      isModelmuxRoleCommandLine('node "/home/u/modelmux/packages/core/gateway/dist/app/cli/index.js" supervise', "supervise"),
      true,
    );
  });

  it("无关程序 / 其它 node 脚本 → false", () => {
    assert.equal(isModelmuxRoleCommandLine('"C:\\Program Files\\XiaoHeiHe\\xiaheihe.exe"', "supervise"), false);
    assert.equal(isModelmuxRoleCommandLine('"node.exe" -e "setTimeout(() => {}, 60000)"', "supervise"), false);
    assert.equal(isModelmuxRoleCommandLine("node /opt/tools/other.js supervise", "supervise"), false);
    assert.equal(isModelmuxRoleCommandLine("node /opt/tools/other.js serve", "serve"), false);
  });

  it("缺角色词或缺 CLI 入口 → false", () => {
    assert.equal(isModelmuxRoleCommandLine("node /x/modelmux/cli.js --addr 127.0.0.1:4412", "supervise"), false);
    assert.equal(isModelmuxRoleCommandLine("node other.js supervise", "supervise"), false);
  });

  it("supervisor 这类长词不算 supervise 角色", () => {
    assert.equal(isModelmuxRoleCommandLine("node /x/cli.js supervisor", "supervise"), false);
  });

  it("空 / null / undefined → false", () => {
    assert.equal(isModelmuxRoleCommandLine("", "supervise"), false);
    assert.equal(isModelmuxRoleCommandLine("   ", "supervise"), false);
    assert.equal(isModelmuxRoleCommandLine(null, "supervise"), false);
    assert.equal(isModelmuxRoleCommandLine(undefined, "serve"), false);
  });
});

describe("processCommandLine：读任意进程的命令行", () => {
  it("能读到自己这个进程的命令行，且不被认作内部角色", () => {
    const line = processCommandLine(process.pid);
    assert.ok(line !== null && line.length > 0, "自己的命令行应可读");
    assert.equal(isModelmuxRoleCommandLine(line, "supervise"), false);
    assert.equal(isModelmuxRoleCommandLine(line, "serve"), false);
  });

  it("不存在的 PID 返回 null", () => {
    assert.equal(processCommandLine(2 ** 30), null);
  });

  it("非法 PID 返回 null", () => {
    assert.equal(processCommandLine(0), null);
    assert.equal(processCommandLine(-1), null);
  });
});
