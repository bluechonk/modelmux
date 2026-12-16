/**
 * 睡眠 / 休眠恢复检测：看相邻两次 tick 的**真实**间隔是否远超计划值。
 *
 * 关键约束：
 *   - 只判时间跳变，不判「handler 慢」：定期间隔的抖动通常是几十毫秒，挂起是数量级
 *   - 纯函数，调用方自己持有上一次时刻（本模块不存状态，也没有定时器）
 *
 * 调用点：计费刷新器（`pool/pool-usage.ts`）、worker 心跳看门狗（`app/lifecycle/headless.ts`）。
 */

/**
 * 两者之间是否发生了一次「进程被整体冻结」。
 *
 * `expectedMs` 是计划间隔，`factor` 是容忍倍数（默认 2）：真实间隔超过
 * `expectedMs × factor` 才算跳变。挂起期间 JS 定时器不走，恢复后第一跳会一次性
 * 吃掉整段挂起时长，因此这个判据不需要任何额外的心跳。
 *
 * 时钟被往回拨（`gap < 0`）返回 false：那是外部改时间，不具备「刚醒」的语义。
 */
export function timerJumped(lastAt: number, nowAt: number, expectedMs: number, factor = 2): boolean {
  if (!Number.isFinite(lastAt) || !Number.isFinite(nowAt) || !Number.isFinite(expectedMs)) return false;
  if (lastAt <= 0 || expectedMs <= 0 || factor <= 0) return false;
  const gap = nowAt - lastAt;
  return gap > expectedMs * factor;
}

/** 跳变的秒数（写日志用）；没有跳变时返回 0。 */
export function timerJumpSeconds(lastAt: number, nowAt: number, expectedMs: number, factor = 2): number {
  return timerJumped(lastAt, nowAt, expectedMs, factor) ? Math.round((nowAt - lastAt) / 1000) : 0;
}
