/**
 * 统一模型注册表（`<root>/models.json`）：**在册全集** + 对外开关 + 各家上游怎么叫 + 规格。
 *
 * 一份文件承载规格、供给范围、上游 id 映射三件事；**不按渠道拆分** —— 规格是产品
 * 决策，拆开后同一模型会出现十几个不同数字，聚合值与实际能不能跑无关（2026-11-08
 * 实测 traecn 上游不返回输出上限，报出的 65,536 是共享层兜底常量）。
 *
 * 分层：本文件是模型名的**唯一数据源**（随包表 = 在册全集，用户文件 = 规格覆盖 + `expose`
 * 开关）；`model-family.ts` 只做派生视图。落点见 docs/STORAGE-CONVENTION.md，
 * 字段契约与合并语义见 docs/CONTRACT-TS.md §4.1、docs/MODEL-CATALOG.md。
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { rootFile } from "../runtime/paths.js";
import { writeAtomicFile } from "../runtime/secret-file.js";

/** 渠道级条目：上游 slug 之外可以声明**该渠道的上下文窗口**（与模型级不同时）。 */
export interface RegistryChannelEntry {
  /** 该渠道上游的模型 id（请求体里的真名）。 */
  slug: string;
  /**
   * 该渠道这一档的上下文窗口；缺省回落模型级 `contextWindow`。
   *
   * 选路时输入估算超过它的渠道会被跳过（见 `http/chat/route.ts`）——
   * 同一模型在不同渠道的窗口可以不同（档位制渠道、缩水窗口渠道）。
   */
  contextWindow?: number;
}

/** 渠道条目的两种 JSON 形态：纯 slug 字符串或带窗口的对象。 */
export type RegistryChannelSpec = string | RegistryChannelEntry;

/** 一个模型在注册表里的声明。 */
export interface RegistryModel {
  /** 上下文窗口（对外报值，客户端按它算预算）。 */
  contextWindow: number;
  /** 单次回复最大输出。 */
  maxOutput: number;
  /** 输入模态（`text` / `image`）。 */
  inputModalities: string[];
  /** 渠道 cid → 该渠道的上游条目（slug + 可选的渠道级窗口）。 */
  channels: Record<string, RegistryChannelSpec>;
  /**
   * 渠道目录里的**等价写法**（如 workbuddy 的 `deepseek-flash`）。
   *
   * 只参与「目录条目 → 规范名」的归并，**不对客户端开放**（见 `isClientModelId`）。
   * 跟着数据走而不是写进代码：放开一个模型时别名一并生效，否则候选会漏家。
   */
  aliases?: string[];
  /** `/v1/models` 的 `owned_by`（厂商标识，展示用）；缺省回落 `modelmux`。 */
  owner?: string;
}

/** 注册表文件结构。 */
export interface ModelRegistry {
  version: 1;
  /**
   * 对外**开放**的模型（顺序即 `/v1/models` 与控制台的展示顺序）。
   *
   * 在册全集里的子集：用户只动这个开关，不动规格（见 docs/CONTRACT-TS.md §4.1）。
   */
  expose: string[];
  models: Record<string, RegistryModel>;
}

/** 注册表文件名（根级，与 `pool-usage.json` 并列）。 */
export const MODEL_REGISTRY_FILE = "models.json";

/**
 * 注册表的绝对路径：`MODELMUX_REGISTRY_FILE` > `<root>/models.json`。
 *
 * 落点约定见 docs/STORAGE-CONVENTION.md。
 */
export function modelRegistryPath(): string {
  const override = process.env["MODELMUX_REGISTRY_FILE"];
  if (override && override.trim() !== "") return override;
  return rootFile(MODEL_REGISTRY_FILE);
}

/** 一次读取的结果：表本体 + 来源（诊断用）。 */
export interface RegistryLoad {
  registry: ModelRegistry;
  /** `file` = 用户文件参与合并；`builtin` = 只有随包默认表。 */
  source: "file" | "builtin";
  /** 用户文件读失败 / 不合法时的原因（此时整份回落随包表）。 */
  error?: string;
}

/** 条目形状校验：任何一个字段不合法就把整份表判为损坏（不猜、不修补）。 */
function parseModel(value: unknown): RegistryModel | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const contextWindow = row["contextWindow"];
  const maxOutput = row["maxOutput"];
  if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) return null;
  if (typeof maxOutput !== "number" || !Number.isFinite(maxOutput) || maxOutput <= 0) return null;
  const modalities = row["inputModalities"];
  const inputModalities =
    Array.isArray(modalities) && modalities.every((m) => typeof m === "string")
      ? (modalities as string[])
      : ["text"];
  const channelsRaw = row["channels"];
  if (!channelsRaw || typeof channelsRaw !== "object" || Array.isArray(channelsRaw)) return null;
  const channels: Record<string, RegistryChannelSpec> = {};
  for (const [cid, value] of Object.entries(channelsRaw as Record<string, unknown>)) {
    // 两种形态：纯 slug 字符串，或 { slug, contextWindow? } 对象（渠道级窗口）
    if (typeof value === "string") {
      if (value.trim() === "") return null; // 空串会让请求带着空 model 打上游
      channels[cid] = value;
      continue;
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const entry = value as Record<string, unknown>;
      const slug = entry["slug"];
      if (typeof slug !== "string" || slug.trim() === "") return null;
      const ctx = entry["contextWindow"];
      if (ctx !== undefined && (typeof ctx !== "number" || !Number.isFinite(ctx) || ctx <= 0)) return null;
      channels[cid] = { slug, contextWindow: typeof ctx === "number" ? ctx : undefined };
      continue;
    }
    return null;
  }
  const aliasesRaw = row["aliases"];
  let aliases: string[] | undefined;
  if (aliasesRaw !== undefined) {
    if (!Array.isArray(aliasesRaw) || aliasesRaw.some((a) => typeof a !== "string" || a.trim() === "")) return null;
    aliases = (aliasesRaw as string[]).map((a) => a.trim());
  }
  const owner = row["owner"];
  if (owner !== undefined && (typeof owner !== "string" || owner.trim() === "")) return null;
  return {
    contextWindow,
    maxOutput,
    inputModalities,
    channels,
    ...(aliases === undefined ? {} : { aliases }),
    ...(typeof owner === "string" ? { owner } : {}),
  };
}

/** 一份文档里我们关心的两个字段（`models` 可缺省 = 只写开关的覆盖文件）。 */
interface ParsedDoc {
  models: Record<string, RegistryModel>;
  expose?: string[];
}

/** 解析 `{version, expose, models}`；任一模型不合法就整份判失败。 */
function parseDoc(doc: unknown): ParsedDoc | null {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
  const rowsRaw = (doc as Record<string, unknown>)["models"];
  if (rowsRaw !== undefined && (!rowsRaw || typeof rowsRaw !== "object" || Array.isArray(rowsRaw))) return null;
  const models: Record<string, RegistryModel> = {};
  for (const [id, value] of Object.entries((rowsRaw ?? {}) as Record<string, unknown>)) {
    const row = parseModel(value);
    if (!row) return null;
    models[id] = row;
  }
  const exposeRaw = (doc as Record<string, unknown>)["expose"];
  let expose: string[] | undefined;
  if (exposeRaw !== undefined) {
    if (!Array.isArray(exposeRaw) || exposeRaw.some((v) => typeof v !== "string" || v.trim() === "")) return null;
    expose = (exposeRaw as string[]).map((v) => v.trim());
  }
  return { models, ...(expose === undefined ? {} : { expose }) };
}

/**
 * 随包默认表的候选路径（两种布局）：
 *   - 非 bundle：本模块在 `<gateway>/dist/pool/`，表在包根 → 上溯两级
 *   - 单文件 bundle：`import.meta.url` 指向 `packages/cli/dist/cli.bundle.js`，
 *     表由 bundle 步骤复制到同目录 → 同级
 *
 * 默认表是**数据文件**而不是代码字面量：共享层禁止硬编码厂商模型名
 * （`scripts/verify-contract.mjs` 强制）。上游 id 映射（`sn-deepseek-v4-1-flash-1017`、
 * `deepseek-flash` 等）属于渠道知识，更该跟着数据走 —— 换渠道实现时改文件即可。
 */
function bundledDefaultCandidates(): string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  return [join(here, "models.json"), join(here, "..", "..", "models.json")];
}

/** 随包**在册全集**（模型名与别名的静态来源）；读不到为 `null`。 */
const BUNDLED: ModelRegistry | null = (() => {
  for (const path of bundledDefaultCandidates()) {
    try {
      const doc = parseDoc(JSON.parse(readFileSync(path, "utf8")));
      if (!doc || Object.keys(doc.models).length === 0) continue;
      return { version: 1, expose: doc.expose ?? Object.keys(doc.models), models: doc.models };
    } catch {
      // 换下一个候选路径
    }
  }
  return null;
})();

/**
 * 宽松归一化：只处理**跨渠道等价写法**，不剥厂商路径段。
 *
 * 顺序有讲究：先小写、去渠道包装前缀（`sn-` 等），再把「数字-数字」的连字符转点
 * （`v4-1` → `v4.1`），最后去尾部修饰（`-official` / 4 位日期 / `-latest`）。
 * 反过来会把 `deepseek-v4-flash-0731` 里的版本段误当成修饰。
 */
export function normalizeModelId(id: string): string {
  let out = id.trim().toLowerCase();
  for (const prefix of ["sn-", "z-ai-", "bytedance-"]) {
    if (out.startsWith(prefix)) {
      out = out.slice(prefix.length);
      break;
    }
  }
  out = out.replace(/(\d)-(\d)/g, "$1.$2");
  out = out.replace(/-official$/, "").replace(/-\d{4}$/, "").replace(/-latest$/, "");
  return out;
}

/** 规范名 + 全部别名 → 规范名（归一化键）。 */
function buildNameIndex(models: Record<string, RegistryModel>): Map<string, string> {
  const index = new Map<string, string>();
  for (const [canonical, row] of Object.entries(models)) {
    index.set(normalizeModelId(canonical), canonical);
    for (const alias of row.aliases ?? []) {
      // 先到先得：规范名与别名撞车时保留规范名
      const key = normalizeModelId(alias);
      if (!index.has(key)) index.set(key, canonical);
    }
  }
  return index;
}

/** 合并结果 + 名字索引（索引不对外暴露，`canonicalOf` 用）。 */
interface Snapshot extends RegistryLoad {
  names: Map<string, string>;
}

/** 随包表本身（未合并）→ 快照，用于「用户文件不存在 / 损坏」的回落。 */
function bundledSnapshot(error?: string): Snapshot {
  if (!BUNDLED) {
    return {
      registry: { version: 1, expose: [], models: {} },
      source: "builtin",
      error: error ?? "随包默认表缺失或损坏",
      names: new Map(),
    };
  }
  return {
    registry: BUNDLED,
    source: "builtin",
    ...(error === undefined ? {} : { error }),
    names: buildNameIndex(BUNDLED.models),
  };
}

/**
 * 用户文件 → 合并快照。
 *
 * 合并语义（docs/CONTRACT-TS.md §4.1）：
 *   - `models`：**按模型条目覆盖**随包表（同一 key 的规格 / 渠道映射以用户为准），
 *     未提到的模型照旧在册 —— 旧版整表副本（只抄了当时开放的型号）不会把后来新增的
 *     在册模型挡掉。别名取并集：用户覆盖条目时不会静默丢掉目录里的等价写法。
 *   - `expose`：整字段覆盖（开关就是开关，不做并集 —— 用户能关掉模型）。
 *   - 任一字段不合法 → 整份回落随包表并带上 `error`（不猜、不修补）。
 */
function buildSnapshot(path: string): Snapshot {
  if (!existsSync(path)) return bundledSnapshot();
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    return bundledSnapshot(String(err));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return bundledSnapshot(`不是合法 JSON：${String(err)}`);
  }
  const doc = parseDoc(parsed);
  if (!doc) return bundledSnapshot("注册表字段不合法，已用随包默认表");

  const baseModels = BUNDLED?.models ?? {};
  const baseIndex = buildNameIndex(baseModels);
  const models: Record<string, RegistryModel> = { ...baseModels };
  for (const [rawId, row] of Object.entries(doc.models)) {
    const key = normalizeModelId(rawId);
    const canonical = BUNDLED ? baseIndex.get(key) : key;
    if (canonical === undefined) {
      return bundledSnapshot(`"${rawId}" 不在在册全集里（可用模型见随包 models.json）`);
    }
    const prev = models[canonical];
    const aliases = [...new Set([...(prev?.aliases ?? []), ...(row.aliases ?? [])])];
    // `owner` 与别名同属产品元数据：用户覆盖条目时没写就沿用随包值，
    // 否则 `/v1/models` 的 `owned_by` 会静默回落成 `modelmux`（伪厂商标识）。
    const owner = row.owner ?? prev?.owner;
    models[canonical] = {
      ...row,
      ...(owner === undefined ? {} : { owner }),
      ...(aliases.length === 0 ? {} : { aliases }),
    };
  }
  const names = buildNameIndex(models);
  const rawExpose = doc.expose ?? BUNDLED?.expose ?? Object.keys(models);
  const expose: string[] = [];
  for (const entry of rawExpose) {
    const canonical = names.get(normalizeModelId(entry));
    if (canonical === undefined) {
      return bundledSnapshot(`expose 里的 "${entry}" 不在在册全集里`);
    }
    if (!expose.includes(canonical)) expose.push(canonical);
  }
  return { registry: { version: 1, expose, models }, source: "file", names };
}

/**
 * 快照缓存：以「路径 + mtime + 大小」为键。
 *
 * `loadModelRegistry()` 被选路每请求调用，而 `canonicalOf()` 在候选收集里按目录条目反复
 * 调用 —— 每次都读盘解析是不必要的。stat 一次（微秒级）就够判断「文件有没有变」，
 * 改完仍然立刻生效（不需要重启）；自己写盘后主动失效，避免同毫秒内 mtime 不变。
 */
let cache: { path: string; stamp: string; snapshot: Snapshot } | null = null;

/** 让下一次读取重新解析（自己写盘后调用；测试也可用）。 */
export function invalidateModelRegistry(): void {
  cache = null;
}

function stampOf(path: string): string {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "missing";
  }
}

function snapshot(): Snapshot {
  const path = modelRegistryPath();
  const stamp = stampOf(path);
  if (cache && cache.path === path && cache.stamp === stamp) return cache.snapshot;
  const next = buildSnapshot(path);
  cache = { path, stamp, snapshot: next };
  return next;
}

/** 读注册表（合并后的视图）。文件缺失 / 损坏时回落**随包默认表**，不抛错。 */
export function loadModelRegistry(): RegistryLoad {
  const { registry, source, error } = snapshot();
  return { registry, source, ...(error === undefined ? {} : { error }) };
}

/** 注册表里的**全部在册模型**（含未开放的），按随包表顺序。 */
export function registryModelIds(): string[] {
  return Object.keys(snapshot().registry.models);
}

/** **对外开放**的模型（`expose` 顺序即展示顺序）。 */
export function poolModelIds(): string[] {
  return [...snapshot().registry.expose];
}

/**
 * 对外 id / 渠道目录名 → 规范模型名；不是在册模型返回 `null`。
 *
 * 大小写不敏感，渠道包装前缀与版本号写法归一（`sn-deepseek-v4-1-flash-1017`、
 * `DeepSeek-V4-Flash-Official`）。别名（`deepseek-flash`）也能归到规范名 ——
 * 但它**不对客户端开放**（那条判断在 `isClientModelId`）。
 */
export function canonicalOf(id: string): string | null {
  const names = snapshot().names;
  return names.get(normalizeModelId(id)) ?? null;
}

/** 某模型的声明；不在注册表里返回 `undefined`。 */
export function registryModelOf(model: string): RegistryModel | undefined {
  const canonical = canonicalOf(model);
  if (!canonical) return undefined;
  return snapshot().registry.models[canonical];
}

/** 提供某模型（规范名）的渠道 cid 列表。 */
export function providersOf(model: string): string[] {
  const row = registryModelOf(model);
  return row ? Object.keys(row.channels) : [];
}

/**
 * 某渠道对某模型的上游 id；该渠道不提供这个模型时返回 `undefined`。
 *
 * 匹配大小写不敏感：注册表里的 cid 全小写，调用方传进来的可能带原始大小写。
 */
export function upstreamIdOf(model: string, cid: string): string | undefined {
  const row = registryModelOf(model);
  if (!row) return undefined;
  const key = Object.keys(row.channels).find((k) => k.toLowerCase() === cid.toLowerCase());
  if (key === undefined) return undefined;
  const spec = row.channels[key]!;
  return typeof spec === "string" ? spec : spec.slug;
}

/**
 * 某渠道对某模型的上下文窗口；渠道级声明优先，缺省回落模型级。
 *
 * 返回 `undefined` = 没有可信窗口数据（选路时**不过滤**——没有数据不能当没有能力）。
 */
export function channelContextWindowOf(model: string, cid: string): number | undefined {
  const row = registryModelOf(model);
  if (!row) return undefined;
  const key = Object.keys(row.channels).find((k) => k.toLowerCase() === cid.toLowerCase());
  if (key === undefined) return undefined;
  const spec = row.channels[key]!;
  if (typeof spec === "object" && typeof spec.contextWindow === "number") return spec.contextWindow;
  return row.contextWindow;
}

/**
 * 某渠道供哪些**对外开放**的模型（`[对外名, 上游名]` 对），按 `expose` 顺序。
 *
 * 给 `mx model <cid>` 与控制台渠道行用：这里只读注册表（`expose` ∩ `channels[cid]`），
 * 为的是未登录 / 目录还没拉到时也答得出「本渠道对外供哪些模型」。运行时**候选收集**
 * 仍然现读渠道目录（`catalog.exposedIds()` ∪ 注册表声明，见 docs/POOL-ARCHITECTURE.md §2.4）。
 */
export function exposedIdsForChannel(cid: string): Array<[model: string, upstream: string]> {
  const out: Array<[string, string]> = [];
  for (const id of poolModelIds()) {
    const upstream = upstreamIdOf(id, cid);
    if (upstream !== undefined) out.push([id, upstream]);
  }
  return out;
}

/**
 * 写用户注册表的 `expose`（设置页 / `mx model expose` 的落盘点）。
 *
 * 只改开关，不动规格：用户文件里已有的 `models` 原样保留（用户自己的规格覆盖），
 * 没有 `models` 时只写 `{version, expose}` —— 规格继续用随包表。
 * 返回值是写入后的开放清单（按在册顺序）。
 */
export function setExposedModel(model: string, exposed: boolean): string[] {
  const canonical = canonicalOf(model);
  if (!canonical) throw new Error(`unknown model ${model}`);
  const current = poolModelIds();
  const set = new Set(current);
  if (exposed) set.add(canonical);
  else set.delete(canonical);
  const next = registryModelIds().filter((id) => set.has(id));
  if (next.length === 0) throw new Error("至少要开放一个模型（关掉最后一个会让模型面为空）");
  if (next.length === current.length && next.every((id, i) => id === current[i])) return next;

  const path = modelRegistryPath();
  let doc: Record<string, unknown> = { version: 1, expose: next };
  if (existsSync(path)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch (err) {
      // 写回去会覆盖坏文件：宁可报错让用户先修，也不静默丢内容
      throw new Error(`注册表文件不是合法 JSON，先修复再改开关：${String(err)}`);
    }
    const models = (parsed as Record<string, unknown> | null)?.["models"];
    if (models !== undefined && (typeof models !== "object" || models === null || Array.isArray(models))) {
      throw new Error("注册表文件的 models 字段不是对象，先修复再改开关");
    }
    if (models !== undefined) doc = { version: 1, expose: next, models };
  }
  writeAtomicFile(path, `${JSON.stringify(doc, null, 2)}\n`, 0o600);
  invalidateModelRegistry();
  return next;
}
