# 统一模型注册表（`models.json`）

> `/v1/models` 的数据源。字段契约见 [CONTRACT-TS.md](./CONTRACT-TS.md) §4.1，
> 落点见 [STORAGE-CONVENTION.md](./STORAGE-CONVENTION.md)，实现见
> `packages/core/gateway/src/pool/model-registry.ts`。

## 1. 目标

网关卖哪些模型由**一份注册表**决定，规格是产品决策而不是上游目录的副产品：

- 客户端拿到一致、完整、可预期的模型配置；
- **哪些模型对外开放由用户决定**（`expose` 开关），在册全集保留全部型号，随时可开可收；
- 哪个渠道供哪个模型由**一份声明**决定，不再逐渠道各写一套；
- 对外名到各渠道上游 id 的映射显式记录（上游写法千差万别）。

## 2. 落点

```
~/.modelmux/models.json            # 用户文件：按条目覆盖规格 + expose 开关；缺失/损坏回落随包表
packages/core/gateway/models.json  # 随包**在册全集**（bundle 后复制到 cli/dist/models.json）
```

`MODELMUX_REGISTRY_FILE` 可整体改指向另一个文件（多实例 / 测试隔离）。

**在册口径**：随包全集收录渠道目录里**至少两个渠道共同暴露**的型号（`auto` 这类路由档位名除外），
单渠道独有型号不进在册。`contextWindow` 取各渠道声明的最小值、`maxOutput` 取最小正值（都未声明时
回落 65536），`inputModalities` 只要任一渠道声明支持图片就含 `image`；`owner` 填厂商。

## 3. 文档结构

```json
{
  "version": 1,
  "expose": ["deepseek-v4.1-flash"],
  "models": {
    "<在册模型名>": {
      "owner": "deepseek",
      "aliases": ["deepseek-flash"],
      "contextWindow": 1000000,
      "maxOutput": 128000,
      "inputModalities": ["text", "image"],
      "channels": { "<cid>": "<该渠道的上游模型 id>" }
    }
  }
}
```

| 字段 | 含义 |
| --- | --- |
| `expose` | 对外开放的模型子集（顺序即展示顺序）；用户文件的这个字段**整字段覆盖** |
| `owner` | `/v1/models` 的 `owned_by`；缺省回落 `modelmux` |
| `aliases` | 渠道目录里的等价写法，只用于归一，**不对客户端开放** |
| `contextWindow` / `maxOutput` | 对外报值，`/v1/models` 原样返回 |
| `inputModalities` | 输入模态（客户端据此决定本地是否拦图片） |
| `channels` | 上游 id 映射：键是渠道 cid，值是上游真名或 `{slug, contextWindow?}`。渠道级窗口缺省回落模型级（见 §5） |

`channels` 是这份表的关键：渠道上游 id 形态各异（`gfmodel` /
`sn-deepseek-v4-1-flash-1017` / `LongCat-2.5`），请求下发时按它替换模型名。
渠道目录认不出某模型时回落到这条映射；两处都没有，请求会被上游拒掉。

## 4. 校验与回落

用户文件与随包表**按条目合并**：`models` 同 key 覆盖（未提到的型号照旧在册），
`aliases` / `owner` 缺省沿用随包值，`expose` 整字段覆盖。任一条目不合法 → 整份回落
随包表，原因进 `/v1/models` 的 `registry_error`（不猜、不修补）。

- 判损坏的情形：`contextWindow` / `maxOutput` 非正数、`channels` 为空、上游 id 为空串、
  `expose` 引用不在册的模型、模型名不在在册全集；
- 随包表缺失但用户文件合法 → 仍可只用用户文件（`source: "file"`），不会直接空模型面；
- 缓存键是「路径 + mtime + 大小」：每请求 stat 一次，改完**立即生效**，不需要重启。

## 5. 与渠道目录的关系

渠道的 `refresh()` 会拉上游目录并写 `channels/<cid>/cache/models.json`，
`catalog.exposedIds()` 是**模型供给范围的实时事实**（上游加/下模型、用户改 `hidden` 都立刻反映）。

**候选 = 渠道目录现算 ∪ 注册表 `channels` 声明**：

- 目录（`catalog.exposedIds()`，带 30s 缓存）认出来的渠道进候选 —— 上游能力变了候选自动跟着变；
- 注册表是**兜底**：新装 / 未登录 / 目录还没拉到时目录可能是空的，这时按注册表声明兜住，
  不至于让本来能跑的渠道从候选里消失；
- 上游模型名优先取 `catalog.resolveModel()`，目录不认时回落注册表 `channels[cid]`。
  回落值必须在该渠道当前 `exposedIds()` 里；上游改名后旧 slug（或旧用户文件覆盖的旧 slug）
  不在目录里时，按规范名找当前条目顶上；找不到就判该候选不可用，不把旧 slug 发出去；
- `/v1/models` 的规格 = 注册表的 `contextWindow` / `maxOutput`。

渠道配置的 `priorityTier` / `priorityWeight` / `capabilities.queue` 决定候选顺序（见
[POOL-ARCHITECTURE.md](./POOL-ARCHITECTURE.md)）。

## 6. 实测记录（2026-11-08）

按渠道各存一份规格时，同一模型会出现十几个不同数字，聚合只能靠「取最大」猜，
猜出来的值与实际能不能跑无关：

- traecn 上游不返回输出上限（`model_detail_list` 键不存在），65,536 是共享层兜底常量
  `DEFAULT_META.maxOutputTokens`，不是上游值；

规格由统一注册表一次定版，不随上游目录漂移。
