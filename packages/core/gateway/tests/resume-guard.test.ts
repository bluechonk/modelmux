/**
 * 睡眠 / 休眠恢复检测：相邻两次 tick 的间隔远超计划值 ⇒ 进程被整体冻结过。
 *
 * 判据只服务「唤醒后别立刻打网」与「看门狗别误判父死」，因此必须：
 * ① 计划间隔附近的抖动不算；② 时钟被往回拨不算；③ 没有历史时刻（首跳）不算。
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createResumeHold, timerJumpSeconds, timerJumped } from "../dist/runtime/resume-guard.js";

describe("timerJumped（挂起恢复判据）", () => {
  it("计划间隔附近的抖动不算跳变", () => {
    assert.equal(timerJumped(1_000, 1_020, 15_000), false);
    assert.equal(timerJumped(1_000, 15_500, 15_000), false);
  });

  it("超过 expected × factor 才判跳变", () => {
    assert.equal(timerJumped(1_000, 30_000, 15_000), false, "间隔不足 2 倍仍不算");
    assert.equal(timerJumped(1_000, 31_000, 15_000), false, "恰好 2 倍仍不算");
    assert.equal(timerJumped(1_000, 31_001, 15_000), true);
    assert.equal(timerJumped(1_000, 20_000, 15_000, 1.2), true, "factor 可调");
  });

  it("睡眠三分钟的一次跳变能被认出来", () => {
    assert.equal(timerJumped(1_000, 1_000 + 194_000, 2_000), true);
  });

  it("首跳（没有历史时刻）不判跳变", () => {
    assert.equal(timerJumped(0, 1_000_000, 15_000), false);
  });

  it("时钟被往回拨不判跳变", () => {
    assert.equal(timerJumped(1_000_000, 500_000, 15_000), false);
  });

  it("非法参数一律不判跳变", () => {
    assert.equal(timerJumped(1_000, 1_000_000, 0), false);
    assert.equal(timerJumped(Number.NaN, 1_000_000, 15_000), false);
    assert.equal(timerJumped(1_000, 1_000_000, 15_000, 0), false);
  });
});

describe("timerJumpSeconds（日志口径）", () => {
  it("跳变时给出四舍五入的秒数", () => {
    assert.equal(timerJumpSeconds(0, 194_000 + 1_000, 2_000), 0, "首跳没有秒数");
    assert.equal(timerJumpSeconds(1_000, 1_000 + 194_400, 2_000), 194);
  });

  it("没跳变时恒为 0", () => {
    assert.equal(timerJumpSeconds(1_000, 1_500, 2_000), 0);
  });
});

describe("createResumeHold（唤醒后静默窗口）", () => {
  it("首次 tick 不跳过；正常节奏不跳过", () => {
    const hold = createResumeHold(15_000, 60_000);
    assert.equal(hold.tick(1_000).skip, false);
    assert.equal(hold.tick(16_000).skip, false);
    assert.equal(hold.tick(31_000).skip, false);
  });

  it("检出跳变后整个窗口内都跳过，不只是这一轮", () => {
    const hold = createResumeHold(15_000, 60_000);
    hold.tick(1_000);
    hold.tick(16_000);
    const jumpedAt = 16_000 + 30_595_000;
    const jump = hold.tick(jumpedAt);
    assert.deepEqual(jump, { skip: true, jumped: true, gapSeconds: 30_595 });
    assert.equal(hold.tick(jumpedAt + 15_000).skip, true, "15 秒的后一轮仍应在窗口内");
    assert.equal(hold.tick(jumpedAt + 30_000).skip, true);
    assert.equal(hold.tick(jumpedAt + 45_000).skip, true);
    assert.equal(hold.tick(jumpedAt + 60_000).skip, false, "窗口到点恢复");
  });

  it("窗口内再次跳变会把终点顺延", () => {
    const hold = createResumeHold(15_000, 60_000);
    hold.tick(1_000);
    hold.tick(16_000);
    const firstJumpAt = 16_000 + 30_000_000;
    hold.tick(firstJumpAt);
    const second = hold.tick(firstJumpAt + 40_000); // 又睡了一次：窗口顺延到 second+60s
    assert.deepEqual(second, { skip: true, jumped: true, gapSeconds: 40 });
    const end = firstJumpAt + 40_000 + 60_000;
    assert.equal(hold.tick(end - 45_000).skip, true);
    assert.equal(hold.tick(end - 30_000).skip, true);
    assert.equal(hold.tick(end - 15_000).skip, true);
    assert.equal(hold.tick(end).skip, false);
  });

  it("settleMs 为 0 时只跳过跳变那一轮", () => {
    const hold = createResumeHold(15_000, 0);
    hold.tick(1_000);
    assert.equal(hold.tick(100_000).skip, true);
    assert.equal(hold.tick(115_000).skip, false);
  });

  it("非法 expectedMs 不产生跳变，也不进入窗口", () => {
    const hold = createResumeHold(0, 60_000);
    assert.equal(hold.tick(1_000).skip, false);
    assert.equal(hold.tick(10_000_000).skip, false);
  });
});
