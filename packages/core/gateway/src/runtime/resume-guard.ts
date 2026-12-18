/**
 * 睡眠 / 休眠恢复检测：看相邻两次 tick 的**真实**间隔是否远超计划值。
 *
 * 关键约束：
 *   - 只判时间跳变，不判「handler 慢」：定期间隔的抖动通常是几十毫秒，挂起是数量级
 *   - 无定时器、不自读时钟：调用方把 tick 时刻传进来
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

/**
 * 恢复后的静默持有：检测到挂起恢复后，在整个稳定窗口内继续跳过 tick。
 *
 * 只跳「检到跳变」那一轮不够：2026-12-17 实测休眠唤醒后 26 秒时 15 个账号仍全部
 * `fetch failed`，WLAN 受限连接告警持续到 37 秒 —— 下一个 tick（15 秒后）仍会落在
 * 网络未就绪的窗口里。`settleMs` 内一律静默，到点后自然恢复轮询。
 */
export interface ResumeHold {
  /** 记一次 tick；返回这一轮是否应跳过（本次是否检出跳变、跳变多少秒）。 */
  tick(nowAt: number): { skip: boolean; jumped: boolean; gapSeconds: number };
}

/**
 * 创建一个静默持有状态机（纯状态，不读时钟、不设定时器）。
 *
 * - 首次 tick 没有历史时刻，不算跳变
 * - 连续跳变时窗口取较晚者（`Math.max`），不会因为后一次跳变把前一次的窗口缩短
 * - 窗口结束后 `skip=false`，即使 `jumped=false` 也不再拦截
 */
export function createResumeHold(expectedMs: number, settleMs: number): ResumeHold {
  let lastAt = 0;
  let holdUntil = 0;
  return {
    tick(nowAt: number) {
      const jumped = timerJumped(lastAt, nowAt, expectedMs);
      const gapSeconds = timerJumpSeconds(lastAt, nowAt, expectedMs);
      lastAt = nowAt;
      if (jumped) {
        holdUntil = Math.max(holdUntil, nowAt + Math.max(0, settleMs));
        return { skip: true, jumped, gapSeconds };
      }
      return { skip: nowAt < holdUntil, jumped, gapSeconds };
    },
  };
}
