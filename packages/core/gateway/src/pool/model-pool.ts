/**
 * 对外模型名 → 该渠道的上游模型名。
 *
 * **优先问渠道目录**（`catalog.resolveModel()`）：上游 id 形态各异
 * （`gfmodel` / `sn-deepseek-v4-1-flash-1017` / `LongCat-2.5`），渠道自己最清楚。
 * 目录不认（或原样返回，部分是恒等 stub）时回落**注册表**的逐渠道声明 ——
 * 注册表仍保留上游 id 作为兜底，不再是候选列表的来源。回落名必须在渠道当前
 * `exposedIds()` 里：上游会改名，旧用户注册表覆盖也会留旧 slug；旧 slug 可能
 * 不报错而返回另一个 200 模型（2026-12-18 Loomy 实测 spark-x2.6）。不在目录里
 * 就按规范名找当前条目顶上，找不到宁可判该候选不可用，也不把旧 slug 发出去。
 */

import type { Channel } from "../runtime/channel.js";
import { runInChannel } from "../runtime/channel-context.js";
import { canonicalOf, upstreamIdOf } from "./model-registry.js";
import { exposedIdsOf } from "./pool-targets.js";

/**
 * 把对外模型名解析为该渠道的上游模型名；该渠道不提供这个模型时返回 `null`。
 *
 * `name` 可以是别名（`deepseek-flash`）：目录与注册表内部都会归一到规范名。
 */
export function resolvePoolModel(channel: Channel, name: string): string | null {
  const cid = channel.config.cid;
  const resolved = runInChannel(cid, () => channel.catalog.resolveModel(name));
  if (resolved.trim() !== "" && resolved !== name) return resolved;
  const declared = upstreamIdOf(name, cid) ?? null;
  if (declared === null) return null;
  const catalogIds = exposedIdsOf(cid, channel);
  if (catalogIds.length === 0 || catalogIds.includes(declared)) return declared;
  const canonical = canonicalOf(name);
  if (canonical === null) return null;
  return catalogIds.find((id) => canonicalOf(id) === canonical) ?? null;
}
