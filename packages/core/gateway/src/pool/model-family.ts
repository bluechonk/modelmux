/**
 * 对外模型家族（派生视图）：把注册表的 `expose` 开关翻译成「客户端能请求哪些裸模型名」。
 *
 * 数据源是 `model-registry.ts`：**在册全集在随包 `models.json`，开放范围在 `expose`**
 * （用户可改）。本文件不持有任何模型名 —— 新增 / 下线一个型号只改数据文件。
 *
 * 客户端只认 canonical 名：渠道目录里的等价写法（`deepseek-flash`）只用于把目录条目归到
 * 家族，客户端写了照样 400（`isClientModelId`）。契约见 docs/CONTRACT-TS.md §4.1。
 */

import {
  canonicalOf,
  poolModelIds,
  registryModelIds,
  registryModelOf,
  type RegistryModel,
} from "./model-registry.js";

export { canonicalOf, poolModelIds };

/** 对外**列出**的模型 id（`expose` 顺序）。 */
export function poolExposedIds(): string[] {
  return poolModelIds();
}

/** 是否为在册模型（含未开放的；`canonicalOf` 命中即真）。 */
export function isPoolModel(id: string): boolean {
  return canonicalOf(id) !== null;
}

/**
 * 客户端**可请求**的模型 id：只认当前开放范围内的裸名。
 *
 * 与 `canonicalOf` 的分工：那个是「能归到在册模型就算」，把渠道目录里的上游写法
 * （`sn-deepseek-v4-1-flash-1017`、`deepseek-flash`）也算命中；这里只认公开面 ——
 * 不在 `expose` 里的模型与任何别名一律 400。
 */
export function isClientModelId(id: string): boolean {
  return poolModelIds().includes(id.trim().toLowerCase());
}

/** canonical → `owned_by`；未登记厂商的模型返回 `modelmux`（不编造厂商标识）。 */
export function ownerOf(canonical: string): string {
  return registryModelOf(canonical)?.owner ?? "modelmux";
}

/**
 * Claude Desktop 的三个角色槽（真实 Anthropic 名，进站请求体里只会是它们）。
 *
 * 角色名 → 池模型的映射是**派生**的：三槽都落到当前 `expose` 的第一个模型。家族只有
 * 一个开放模型时与固定表完全等价；放开多模型后按开放顺序取第一个，避免「菜单里选的与
 * 实际跑的不是同一个」（历史固定的三槽全落 deepseek，见 docs/CONTRACT-TS.md §4.1.1）。
 */
const DESKTOP_ROLE_IDS: readonly string[] = [
  "claude-sonnet-4-5",
  "claude-opus-4-5",
  "claude-haiku-4-5",
];

/** 角色名 → 池模型 canonical；不是角色名或当前没有开放模型返回 `null`。 */
export function desktopRoleModel(roleId: string): string | null {
  const key = roleId.trim().toLowerCase();
  if (!DESKTOP_ROLE_IDS.includes(key)) return null;
  return poolModelIds()[0] ?? null;
}

/**
 * 偏好功能覆盖的模型（canonical 集合）：**多渠道供给**的已开放模型才有偏好语义。
 *
 * 供给家数取自注册表 `channels` 声明（收窄到唯一渠道的模型没有「优先走哪家」可选）。
 * 家族只有一个模型时它也成立（七家渠道供 deepseek），因此不需要额外的产品开关。
 */
export function prefsCanonicals(): string[] {
  return poolModelIds().filter((id) => Object.keys(registryModelOf(id)?.channels ?? {}).length >= 2);
}

/** 在册但未开放的模型（设置页「未开放」组 / `mx model list` 用），按在册顺序。 */
export function unexposedModelIds(): string[] {
  const exposed = new Set(poolModelIds());
  return registryModelIds().filter((id) => !exposed.has(id));
}

/** 某模型的全部信息（规格 + 供给 + 是否开放）；未知模型返回 `null`。 */
export function modelInfo(id: string): { model: string; exposed: boolean; row: RegistryModel } | null {
  const canonical = canonicalOf(id);
  if (!canonical) return null;
  const row = registryModelOf(canonical);
  if (!row) return null;
  return { model: canonical, exposed: poolModelIds().includes(canonical), row };
}
