# 运行日志规范（`~/.modelmux/logs`）

本文件规定 modelmux 运行日志的**落点、格式、判定规则与检索方式**。每条规则都可对照实现
验证（实现见 `packages/core/gateway/src/runtime/log-store.ts`）。

## 目录

- [1. 总则](#1-总则)
- [2. 文件清单](#2-文件清单)
- [3. 访问日志规范](#3-访问日志规范)
- [4. 生命周期事件规范](#4-生命周期事件规范)
- [5. 输出路由规则](#5-输出路由规则)
- [6. 轮转、保留与阈值](#6-轮转保留与阈值)
- [7. CLI 检索](#7-cli-检索)
- [8. 安全边界](#8-安全边界)
- [9. 请求正文抓取（恒开启）](#9-请求正文抓取恒开启)
- [10. 故障分诊流程](#10-故障分诊流程)

## 1. 总则

| 编号 | 规则 |
| --- | --- |
| G1 | 全部日志位于存储根的 `logs/` 下（存储根由 `MODELMUX_HOME` 覆盖，默认 `~/.modelmux`）。 |
| G2 | 顶层按**用途**分五类：`access/`（请求元数据）、`error/`（错误）、`system/`（进程与自身输出）、`channels/`（渠道维度）、`payload/`（请求正文，恒开启，见 §9）。前四类是**网关进程**的日志；外部守护 `scripts/mx-watchdog.mjs` 另有根级 `watchdog.log`（见 §2 文件清单）。 |
| G3 | 按**本地时区**切分日期；`access/`、`error/`、`system/` 用 `YYYY-MM-DD/` 目录，`channels/` 用 `YYYY-MM-DD.log` 文件名。 |
| G4 | 写入一律 **best-effort**：目录不可写、单文件写失败、轮转失败都只影响日志本身，不影响请求处理。 |
| G5 | 每个文件独立大小上限（默认 10MB），超限轮转为 `<name>.1.log` … `<name>.3.log`，最多保留 3 份历史。 |
| G6 | 默认保留 14 天；每个进程每天首次写入时清理一次过期目录/文件。 |
| G7 | 行格式分两级：**结构化行**（每行一个 JSON 对象）与**文本行**（`[ISO 时间戳] 内容`）。归属见 §2。 |
| G8 | 请求日志以 `id`（`req_` + 16 位十六进制）为贯穿标识，同时通过响应头 `X-Request-Id` 返回给客户端。 |

## 2. 文件清单

| 路径 | 内容 | 行格式 | 写入者 | 触发条件 |
| --- | --- | --- | --- | --- |
| `access/<date>/success.log` | 判定为成功的请求 | 结构化行 | `log-store.ts` | 响应结束时 `outcome=success`（§3.2、§3.3 的例外除外） |
| `access/<date>/failure.log` | 判定为失败的请求 | 结构化行 | 同上 | `outcome=failure` |
| `access/<date>/other.log` | **没给出状态码**的请求（连接在应答前就断了） | 结构化行 | 同上 | `outcome=other` |
| `access/<date>/slow.log` | 判定为「慢」的请求（与结果分类并行写入；口径见 §3.5） | 结构化行 | 同上 | 首字延迟 ≥ `MODELMUX_SLOW_TTFB_MS`（默认 10000，仅流式）或 生成速率 < `MODELMUX_SLOW_TPS`（默认 30 t/s，且生成量 ≥ 20 tokens） |
| `error/<date>/error.log` | 错误上下文 | 结构化行 | `appendError()` | 失败请求镜像（§3.4）+ worker 错误行 + 监督者错误事件 |
| `system/<date>/lifecycle.log` | 进程生命周期事件 | 结构化行 | `appendSystem()` | §4 的事件名单 |
| `system/<date>/gateway.log` | 网关与 worker 的自身输出 | 文本行 | `appendGateway()` | worker 的 stdout/stderr 转发（§5） |
| `system/<date>/worker.log` | worker 进程的原始 stdout/stderr | 文本行 | 监督者按 fd 落盘 | worker 启动时打开 |
| `channels/<cid>/<date>.log` | 渠道维度输出 | 文本行 | `appendChannel()` | §5 的路由规则 |
| `payload/<date>/payload.log` | 请求正文抓取（客户端原样体 + 实际上行体）；**恒开启** | 结构化行 | `appendPayload()` | 恒定开启（正文抓取为内置能力，不可关闭），字段与约束见 §9 |
| `watchdog.log` | 外部守护 `scripts/mx-watchdog.mjs` 的输出（开机拉起 + 挂了拉回） | 文本行 | 守护脚本自身 | 守护运行期（前台 / 开机脚本，按日不切分） |

`channels/` 的 `<cid>` 必须匹配 `^[a-z0-9][a-z0-9.-]*$`，否则该行被丢弃（防止路径穿越）。

## 3. 访问日志规范

### 3.1 字段

`access/*` 每行一个 JSON 对象，字段取自 `RequestLog`（`runtime/log-store.ts`）：

| 字段 | 含义 |
| --- | --- |
| `ts` | 请求**开始**时刻的 ISO 8601（UTC）；写入：落盘时按 `startAt` 生成 |
| `id` | 请求标识 `req_` + 16 位十六进制；同时写入 `X-Request-Id` 响应头 |
| `method / path` | HTTP 方法与路径 |
| `startAt` | 请求开始的 epoch 毫秒 |
| `model` | 请求的模型（**规范 deepseek 名**，如 `deepseek-v4.1-flash`；别名已归并）；写入：解析出模型后 |
| `cid` | **承接**本次请求的渠道（跨渠道选路后逐次尝试写入，最后一条即服务方）；写入：候选尝试时（`attemptCandidate`） |
| `key` | 承接请求的**账号 key**（池内账号标识，账号池按它归集「今日 tokens」）；写入：候选尝试时（`attemptCandidate`） |
| `stream` | 是否流式；写入：解析出模型后 |
| `requestBytes` | 请求体字节数 |
| `messageCount` | 请求消息条数 |
| `systemChars` | 消息中 system 角色的字符总数 |
| `toolCount` | 请求携带的工具数量 |
| `upstreamMs` | 请求开始到**上游响应头到达**的毫秒数；写入：上游响应头到达时 |
| `ttfbMs` | 请求开始到**我们写出首个响应字节**的毫秒数；写入：首帧写出时（仅记一次） |
| `generateMs` | **纯生成窗口**：上游首帧到达 → 末帧到达的毫秒数。两个内部时刻（`firstFrameAt` / `lastFrameAt`）不落盘，只留这个差值；写入：末帧到达时；只有一个内容帧则不写该字段（= 测不到，不是 0） |
| `durationMs` | 请求总耗时（响应 finish/close 时计） |
| `status` | 最终 HTTP 状态码 |
| `outcome` | 结果分类，见 §3.2 |
| `error` | 错误码（如 `upstream_error`、`upstream_timeout`） |
| `detail` | **网关自身异常详情**（如 500 的真实异常）。只进 `error/*/error.log` 的镜像行，情况见 §5 第 3 条；写入：`internal_error` 兜底时（`noteRequestDetail`） |
| `message` | 错误说明（**截断到 800 字符**） |
| `usage` | 上游返回的 token 用量（含各家的缓存命中字段，逐渠道形态不同）；写入：收到 usage 帧（非流式为聚合后） |
| `queued` | **进过上游排队**（收到排队帧并等待重试）。只在为真时写，缺省 = 没收到排队帧；写入：排队帧到达时（`noteQueued`） |
| `ua` | 客户端 User-Agent（截断 160 字符）。**只在未知路径 404 上写**：`/api/hello` 这类幽灵探针只能靠它认领来源；写入：未知路径应答时（`noteRequestUa`） |
| `attempt_errors` | **逐候选**的失败摘要 `[{cid,code,message}]`（最多 10 条）。它**不判请求成败** —— 顺延后成功的请求仍是 success；写入：换下一条候选之前（`noteAttemptError`） |
| `route` | **选路快照**：`{ est, candidates[], attempts[], tried[], skipped[{cid,why}] }`；写入：候选解析完成时（`noteRequestRoute`），`tried` 在请求收尾时补写（`noteRequestTried`） |

`route` 各字段：`est` 是输入估算 token，`candidates` 是全部候选顺序，`attempts` 是**计划**尝试的，`tried` 是**真正**发出过上游请求的（含换号重试），`skipped.why` 取 `auth` / `cred_error` / `window` / `messages` / `unauthorized` / `cooling`。路由只在内存里发生，落它是为了事后能查「这次走了哪家、为什么」。

> `ttfbMs` 的语义是「**我们**什么时候开始回字节」，不是「上游什么时候开始吐字」：
> 流式下两者几乎相同（收到首帧即转发），但**非流式下我们收完才写** —— 该值于是 ≈ `durationMs`，
> 属正常现象，**不可当上游首帧耗时用**。要测生成速度用 `generateMs` ——
> `durationMs - ttfbMs` 在非流式下分母趋 0（会把 76 tokens/1309ms 算成 76000 t/s），不可用作 TPS。
>
> `usage` 在**两条转发路径**上都会采集：渠道翻译器路径与 `openai` 线型的直通路径
> （`http/wire/sse-stream.ts` 的 `relay`）。因此 openai 线型渠道
> （workbuddy / loomy / raccoon / codebuddycn）的流式请求也有该字段。
>
> 读回时 `usage` 被归一化为 `tokens: { prompt, completion, total, cache }`，其中
> `cache.{hit,miss}` 是**缓存命中**的归一化结果（各家字段名差异极大，规则见
> [CACHE-HIT-RATE.md](./CACHE-HIT-RATE.md) §6）。

### 3.2 `outcome` 判定

未显式标记时，按最终状态码推导（`finishRequestLog`）：

| 条件 | `outcome` |
| --- | --- |
| `status >= 400` | `failure` |
| `200 <= status < 400` | `success` |
| `status < 200` | `other` |

显式标记优先于推导：流内错误、上游错误、超时由 `noteRequestError()` 置为 `failure`。
**流内业务错误帧**（上游回 HTTP 200 却在 SSE 里投递 `{"error":{…}}`，qoder 系的排队 / 额度 / 认证都是这个形态）由两条路径记账，判据相同：

| 路径 | 落点 |
| --- | --- |
| 流式 | `http/chat/stream.ts::noteStreamError` 逐帧记账 |
| 非流式 | `forward.ts` 的 `firstSseError`，聚合后一次性判定 |

- 额度类业务错误同时冷却账号（`quotaSignal` 判据，渠道知识不上共享层；免费模型只记账不冷却）。
- 客户端提前断开**不改变分桶**：`noteClientDisconnect()` 与 `close` 回调都只留一句说明。`outcome` 表达服务端这次请求的结果——上游该回的已经回了（200）就记 `success`，说明里带上「客户端提前断开」即可，按 `success.log` 统计成功率才不失真。
- 真没给出状态码（连接在应答前就断了）才记 `other`。

### 3.3 例外规则

路径为 `/health` 或 `/v1/models` 的请求，**成功且未达慢阈值**时不写访问日志。
理由：Web 控制台每 5 秒轮询一次 `/v1/models`，记录会淹没真正的对话请求。
这两类请求的**失败**与**慢请求**仍照常记录。

### 3.4 失败请求的镜像规则

`outcome=failure` 时，同一条错误上下文另写一份到 `error/<date>/error.log`。
两个文件的字段命名**不同**（access 用驼峰、error 用蛇形），对应关系：

| access 字段 | error 字段 | 说明 |
| --- | --- | --- |
| `id` | `request_id` | 同一请求标识 |
| `durationMs` | `duration_ms` | — |
| `upstreamMs` | `upstream_ms` | — |
| `ttfbMs` | `ttfb_ms` | — |
| `generateMs` | `generate_ms` | — |
| `message` | `message` | 内容一致 |
| `error` / `status` / `model` / `cid` | 同名 | — |

### 3.5 慢请求判定与定位

**判定**（`log-store.ts` 的 `slowVerdictOf`，写路径与读路径同一份 —— 读路径按当前口径
重算，历史行自动跟随）：两个维度独立成立，任一命中即「慢」，**总时长不参与**
（2026-11-05 实测 1816 条：旧口径「总时长 ≥ 30s」的 94 条里 89 条是「输出长但快」，
长输出不等于慢）：

| 维度 | 条件 | 阈值 |
| --- | --- | --- |
| 首字慢 | `stream === true` 且 `ttfbMs` ≥ 阈值 | `MODELMUX_SLOW_TTFB_MS`（默认 10000ms；实测流式 ttfb p95 = 4.5s、p99 = 34.5s） |
| 速率慢 | 可信速率 < 阈值，且生成量 ≥ 20 tokens（少于它窗口太小，速率数值不可信——实测 tps<30 的命中里 p50 completion=3，全是 ping 类短请求） | `MODELMUX_SLOW_TPS`（默认 30 t/s；实测分布 p05 = 54 t/s） |

速率复用 `tokensPerSecOf`（护栏同 TPS 展示：窗口 < 50ms 或速率 > 1000 t/s 算不可测，
不可测不判慢）。它与池选路的参考速率（`pool/pool-usage.ts` 的 `SPEED_REF_TPS = 100`，
看的是长期平均、只折速度系数）故意不同：请求级判定抓单条真龟速，参考速率给渠道排序。

**平均 TPS**（日志页统计条 `stats.avgTps` 与仪表盘的「平均 TPS」格）：样本 = **成功请求**里
`tokensPerSecOf` 算得出速率的那些，先**逐条**算速率再求均值 —— 用 `Σcompletion / Σ生成窗口`
会把均值交给长输出（口径见 [USAGE-STATS.md](./USAGE-STATS.md) §2）。失败请求不进分母：
它们的 usage 多为空，混进去只会把速率拉成「丑但成功不了」的假象。**不套生成量下限**
（`SLOW_MIN_COMPLETION` 只服务「速率慢」判定，均值要的是所有可计算样本）。算不出样本时
为 `null`（界面显示 `—`，不是 0）。

**统计范围与列表同源**（`queryAccessLogs` 的 `inScope`）：

1. **覆盖范围**：`stats` 只覆盖调用方声明的 `path` / `paths` 与 `cid`。渠道下拉仍列
   路径范围内全部渠道，不随选择塌缩。日志页与控制台总览都传 `MODEL_REQUEST_PATHS`。
2. **不收口的后果**：access 日志里必然存在非模型记录（浏览器探测
   `GET /.well-known/appspecific/com.chrome.devtools.json` → 404、`/health`、`/v1/models`），
   会把统计条顶成「请求 1 / 失败 1」，而列表只列模型请求、点「失败」一条也没有
   （2026-11-06 实测）。分段计数与列表必须同源。
3. **不传路径与渠道时**：统计覆盖全部（CLI / 排障要全量）。
4. **分桶只有成功 / 失败两桶**：历史上的「中断」（`other.log`，`status < 200` 才落）
   实测恒空、界面上也说不清含义，已删。旧机器上的 `other.log` 读取时按失败计
   （`legacyOtherFiles`），不再写入。

**定位**：命中后按三个耗时字段的组合找原因：

| `upstreamMs` | `ttfbMs` | `durationMs` | 结论 |
| --- | --- | --- | --- |
| 大 | 大 | — | 耗时在**建立上游连接**（建连 / 上游接单） |
| 正常 | 大或缺失 | 正常 | 耗时在**上游首帧**（即「首字慢」） |
| 正常 | 正常 | 大 | **生成速率慢**（结合 `usage.completion` 算 tps 复核） |

> 读这张表时注意 `ttfbMs` 的流式 / 非流式差异（见 §3.1）：非流式下它 ≈ `durationMs`，
> 「首帧慢」因此对流式请求才有判别力；非流式看生成速度请用 `generateMs`。

`error=upstream_timeout` 表示上游在 `MODELMUX_READ_TIMEOUT_MS`（默认 120000ms）内**未产生任何
数据**。该超时是**空闲**超时：每读到一块数据即重置计时，因此持续出字的流不会因总时长被切断。

## 4. 生命周期事件规范

`system/<date>/lifecycle.log` 每行一个 JSON 对象，公共字段 `ts`（ISO 8601）、`event`：

| `event` | 触发点 | 附加字段 |
| --- | --- | --- |
| `start` | 监督进程拉起 worker | `addr`、`pid` |
| `ready` | worker 健康检查通过 | `addr`、`pid` |
| `start_timeout` | 启动等待超时 | `addr`、`pid`、`wait_ms` |
| `stop` | 网关被停止 | `pid` |
| `worker_spawned` | 监督进程 spawn worker | `pid`、`attempt` |
| `worker_exited` | worker 退出，监督者将按退避重生 | `code`、`signal`、`delay_ms` |

worker **异常退出**不写 lifecycle.log，而是写 `error/<date>/error.log`，附加字段
`event=worker_unhealthy` 与 `exit`（退出码）。

## 5. 输出路由规则

worker 与网关的每一行输出按下列规则落盘（`headless.ts` 的 `logLine`）：

1. 恒写入 `system/<date>/gateway.log`（文本行，格式 `[ISO] [服务名] 内容`）。
2. 渠道维度：单渠道运行时写入 `channels/<cid>/<date>.log`；多渠道运行时按消息的
   `[cid]` 前缀路由到对应渠道目录，前缀不匹配已知渠道则不写渠道日志。
3. 错误判定：消息命中 `error` / `failed` / `timeout` / `reject` / `aborted` / `exception` /
   `unauthor` 之一（不区分大小写）时，追加写入 `error/<date>/error.log`（结构化行）。
   该判定是**关键词匹配**，不解析上游错误结构。
   - 消息以 `info:` 开头时**不进**错误日志：网关自己消化的降级（如「该渠道接不住这段输入，
     换渠道重试」）与逐轮心跳（账单刷新汇总）走这一类 —— 它们的文本里带 `Error` / `failed`
     字面量，靠关键词判定会被误收（`UnsupportedInputError` 即如此）。
   - **同因去重**：账单刷新失败按 scope（渠道级 `cid` / 账号级 `cid/key`）记住上一条原因，
     连续同因只写一行，成功后清账 —— 未登录这类常态原因会持续数天，每轮写一行会把错误日志
     淹掉（2026-11-15 实测 14 天里 98% 是这类噪音）。
   - 请求级失败的 `detail` 字段装**网关自身的异常详情**（如 500 的真实异常），与给客户端的
     `message` 分开：`message` 会被随后的错误应答覆盖，`detail` 不会（同次排查确认）。

## 6. 轮转、保留与阈值

| 项 | 默认值 | 覆盖变量 | 生效点 |
| --- | --- | --- | --- |
| 单文件大小上限 | 10MB | `MODELMUX_LOG_MAX_BYTES` | 每次追加前检查（`rotateIfNeeded`） |
| 保留天数 | 14 | `MODELMUX_LOG_RETENTION_DAYS` | 每个进程每天首次写入时清理（`pruneOnce`） |
| 首字慢阈值 | 10000ms（仅流式） | `MODELMUX_SLOW_TTFB_MS` | 写 `slow.log` 与读路径重算（§3.5） |
| 速率慢阈值 | 30 t/s（生成量 ≥ 20 tokens） | `MODELMUX_SLOW_TPS` | 同上 |
| 上游空闲超时 | 120000ms | `MODELMUX_READ_TIMEOUT_MS` | 转发层读上游时 |
| 抓取单条正文上限 | 10MB | `MODELMUX_LOG_PAYLOAD_MAX_BYTES` | 抓取落盘时（§9）；超限双端保留（头尾各半） |
| 抓取保留天数 | 3 | `MODELMUX_LOG_PAYLOAD_DAYS` | `pruneOnce` **先**按它清 `payload/`，再走保留期（§9） |

环境变量取值规则：非数字、`<= 0` 或未设置时**回落到默认值**。

## 7. CLI 检索

**检索命令与排查流程见本文 §10、§11**（`mx log` 的 `--kind` / `--outcome` / `--date` /
`--list` / `-f` 组合与判读都在那儿，含各 kind 该看什么字段）。本文只记该技能没有的**解析规则**：

| 规则 | 内容 |
| --- | --- |
| 默认日期 | 未指定 `--date` 时取本地当天；当天无该文件时回落到**最新一个含该文件的日期** |
| 默认 outcome | `--kind access` 未指定 `--outcome` 时默认 `success` |
| 渠道维度 | `--kind channel` 必须配渠道 id（**位置参数**，如 `mx log catpaw --kind channel`）—— 渠道维度日志按 `<cid>` 分目录落盘，没有 cid 时该 kind 找不到文件 |
| 严格模式 | CLI 走 `parseArgs` 严格模式：**未知选项直接报错**（没有 `--cid` 这种写法） |

不要在本文件内联 `mx log` 命令清单 —— 那会与 §10 形成两份事实并漂移（`verify-docs` 拦这条）。

`log` 动词还有一个**维护**选项 `--compact`（检索之外的唯一入口；用法见 `--help` 与 §10）：它把**已封存**的抓取轮转段（`payload.log.1.log`…`.3.log`）里
仍是明文的正文逐行重编码后原子替换，用于消化已落盘的明文正文存量；压缩后没有变小就保持原文件。
只动封存段 —— 活跃段可能被并发追加，而本项目没有文件锁，重写它有丢记录的窗口。

## 8. 安全边界

| 边界 | 事实 |
| --- | --- |
| 日志函数不接收凭据字段：token / Cookie / Authorization 不作为参数传给任何日志接口 | 实现事实（`log-store.ts` 的接口里没有这类字段） |
| 错误说明截断到 800 字符 | 实现事实（`noteRequestError`） |
| **上游响应体片段会落盘**：上游非 2xx 时，网关取响应体前 2048 字符放入 Error 文本，经 `logger()` 写入 `system/<date>/gateway.log`；该行命中 §5 关键词规则时，同一文本另写入 `error/<date>/error.log` | 实现事实（`chat/upstream.ts` 的上游错误分支 + `chat/attempt.ts` 的错误日志 + `headless.ts` 的 `logLine` 路由） |
| **上游响应体不脱敏**：若上游在错误响应里回显了凭据，该片段会被原样记录（受上述两级截断约束） | 调用方与渠道实现的约束：不得让上游错误体包含凭据 |
| 渠道维度日志的 `<cid>` 必须匹配 `^[a-z0-9][a-z0-9.-]*$`，否则该行被丢弃 | 实现事实（`appendChannel`） |
| **正文抓取恒开启（设计取舍：正文留底优先）**：请求体（含 prompt）始终写入 `payload/<date>/payload.log`，无开关、无持久化偏好；独立 3 天保留、文件 `0600`、只落 body 不落请求头 | 实现事实，字段与取舍见 §9 |
| 日志只写在本机存储根下，不进入 git（`~/.modelmux` 不在仓库内） | 目录约定 |

## 9. 请求正文抓取（恒开启）

§3 的访问日志只记**元数据**（模型、耗时、tokens 等）。要看「这次请求到底构造了什么」需要正文抓取，
它**恒开启**（留底优先的设计取舍），不提供关闭入口，也不做偏好持久化：

| 项 | 值 |
| --- | --- |
| 渠道白名单 | `MODELMUX_LOG_PAYLOAD_CIDS`（逗号分隔；未设置 = 全部渠道） |
| 单条上限 | 10MB（`MODELMUX_LOG_PAYLOAD_MAX_BYTES`）；超限**双端保留**（头尾各半，中间省略）并置 `truncated` |
| 保留天数 | 3（`MODELMUX_LOG_PAYLOAD_DAYS`，**独立**于 §6 的 14 天） |
| 落点 | `payload/<date>/payload.log`（结构化行；轮转与命名规则同 §6） |
| 权限 | 目录 `0700` / 文件 `0600`（含用户 prompt，比普通日志严一档；Windows 上 chmod 作用有限） |

抓取**恒开启**且不提供关闭开关（设计取舍：正文留底优先，避免误关导致不可追溯）。
`logs/payload/` 由保留期自动清理（默认 3 天）。

行字段：

| 字段 | 含义 |
| --- | --- |
| `ts` / `seq` | 写入时刻与进程内单调序号（`ts` 只到毫秒，同毫秒靠 `seq` 稳定排序） |
| `id` | 与访问日志**同一个请求标识**（两边的 join 键） |
| `phase` | `client` = 客户端原样请求体；`upstream` = 实际发往上游的请求体（已过渠道翻译与 `prepareChat`） |
| `attempt` | `phase=upstream` 时的尝试序号（账号池重试会产生多条；`client` 无此字段） |
| `cid` / `model` / `stream` | 上下文；`phase=client` 时 `cid` 可能缺席（那一刻路由还没解析出渠道） |
| `bytes` | **原始**长度（截断前） |
| `truncated` | 是否被单条上限截断 |
| `bodyEnc` | 正文形态：`plain`（明文）/ `zstd` / `gzip`；**旧行的行里没有这个字段**，等价于 `plain` |
| `body` | `bodyEnc=plain` 时的**原样文本**（UTF-8）；超上限时双端保留，可能切在字符中间 |
| `bodyB64` | `zstd` / `gzip` 时的**单帧**正文 base64（Base64 是 JSON 行里放二进制文本的唯一安全形态） |
| `bodyChunks` | 分块形态：每块 1 MiB 明文独立压缩后 base64，数组顺序即正文顺序 |
| `bodyChunkLens` | 与 `bodyChunks` 一一对应的**明文字节数**；读取侧据此只解命中块（缺省=旧行，退回全解） |
| `invalidBytes` | 原始字节里无效 UTF-8 序列覆盖的字节数（仅 >0 时落盘；缺省 = 全部有效或旧行未统计） |

**字节无损（2026-11-07）**：抓包的价值在「看到构造」，正文从入口起就按**字节**处理，
不再提前 `toString("utf8")` —— 客户端发的坏字节（Windows GBK 控制台输出被原样塞进 JSON、
GBK argv）原样进压缩块，落盘后仍可逐字节复原；呈现层按 UTF-8 文本展示时那些字节显示为
替换符，`invalidBytes` 如实标注数量。**已落盘的旧行**里那些字节已被替换符顶掉、
无从恢复，因此**不带** `invalidBytes` 标注 —— 无从统计就不猜。

**正文压缩与分块**：

| 条件 | 处理 |
| --- | --- |
| 合法 UTF-8 且 < 4KB | 保持明文（压完还要 base64，可能反而变大） |
| 其余 | 压缩（zstd 优先，Node < 22.15 回落 gzip） |
| 超过 1 MiB | 按 1 MiB 一块切成多帧 |

- 无效字节只能活在压缩分支里：任何「先转字符串」的动作都会把它们顶掉。
- 分块原因：会话日志按批分帧，本仓的「批」就是整条正文；单帧会把「取一片 64 KiB」逼成「解压全量」。
- 块大小取舍（实测 3.77 MB 正文）：256K 块 +15.5%、512K +10.5%、1M 仅 +5.4% —— 1 MiB 是存储开销与局部解码收益的平衡点。
- 读回按 `bodyEnc` 透明解码，三种形态（老行 `body` / 单帧 `bodyB64` / 分块 `bodyChunks`）都可读。
- 效果：明文压缩使 `~/.modelmux` 从 78MB 降到 42MB；分块重编码使存量增长约 3.5%（`mx log --compact` 一次，判据是形态迁移完成而非变小）。

不做「内容寻址去重（blob）」：**实测重复率为 0**（2 天 114 条正文
全部唯一，`client` 与 `upstream` 正文也无一字节相同。去重会多出一层目录与必须配套的 GC，
收益为零。

两条硬约束（实现见 `runtime/log-store.ts`）：

1. **写盘前置**：`client` 记录在请求校验通过后**立即**写，`upstream` 记录在发 fetch **之前**写。
   若等响应回来再写，超时与建连失败这类**最需要看上下文**的请求恰恰没有记录。
2. **只落 body，不落请求头**：凭据在头里，从头就不抓。

`body` 是**未脱敏**内容；个别渠道的请求体是自编码字符串（`encodedBody`），可能含会话 id。
开启前请确认这些内容可以被落盘。

读取入口：Web 控制台「日志」页最右侧的「上下文」按钮（弹窗按 `id` 读回，见 `docs/WEB-CONSOLE.md` 的数据通道）。
查找窗口是**访问行所在日期 + 前一天**：抓取行落在「写入时刻」的日期文件、访问行落在「响应结束」的
日期文件，跨午夜的长请求两边会分家，而抓取必不晚于响应结束（请求生命周期远短于一天），两天即完备；
不给日期则在保留期内全查。

**读取按需分片**：正文分块压缩存储，单条解压后可达 MB 级（实测 3.5 MB 压缩 → 9.4 MB 明文）。
行内带 `bodyChunkLens`（各块明文长度，新写入的多块行），分片读取据此直接定位块号、
**只解压命中窗口覆盖的那几块**（实测 4.2 MB / 5 块：2.3 ms，解全部块则 10.5 ms）；
旧行没有这个数组时退回「解全部块」的慢路径（结果相同，仅解码量不同）。
`offset` / `length` / `total` 恒为**字节**（明文行也转字节后切）；分片以 **base64** 返回 ——
窗口常落在多字节字符中间，字节交给前端按格拼齐后一次性解码，接缝处不再产生替换符。
接口分三级：

- `GET /api/logs/payload?id=X&date=Y` 默认**只回元数据**（`bytes` / `phase` / `model` / `truncated` / `bodyEnc` / `invalidBytes`）；
- `&part=body&phase=<client|upstream>&offset=N&limit=M` 取正文分片（默认片 64 KiB，响应 `bodyB64`）；
- `&full=1` 返回整段正文，仅兼容旧前端与排障，正常路径不要用（弹窗首屏会因此慢一个数量级）。

弹窗打开后**后台自动补全**剩余分片（本地网关逐片毫秒级），读完全文解析成消息列表按
对话卡渲染 —— 滚动定位以消息为单位，「滚动到底部」落在最后一条消息（细节见 WEB-CONSOLE.md）。

命令行侧**不提供**正文检索：正文行动辄几十 KB，尾部输出没有意义（检索命令与判读见本文 §10、§11）。

## 10. 故障分诊流程

> 来源：原 `log-triage` 技能（已并入本文，技能不再注册）。

### 10.1. 前置检查

```bash
mx status --json
```

（`mx log` 的 `--kind` / `--outcome` / `--date` 组合见 [CONTRACT-TS.md §6](./CONTRACT-TS.md)「命令速查」。）

| 判定 | 处置 |
| --- | --- |
| `gateway.reachable=false` | 转 §3「网关不可用」 |
| 顶层 `stale_build=true` | 运行的是旧代码：`npm run build && mx restart`，直到 `stale_build=false` |
| 顶层 `log_dir` 与预期不一致 | 可能是有意设置的 `MODELMUX_HOME`；先确认这是不是当前实例的存储根，再继续 |

字段层级提醒：`reachable` / `occupied_by` 在 `gateway` 下；`stale_build` / `log_dir` 在顶层。
`mx status` 的**退出码恒为 0**（无论网关是否可达），脚本必须解析 JSON，不能看 exit code。


### 10.2. 定位文件

| 目标 | 命令 |
| --- | --- |
| 失败请求 | `mx log --kind access --outcome failure --lines 50` |
| 成功请求基线 | `mx log --kind access --outcome success --lines 20` |
| 慢请求 | `mx log --list` 找到 `access/<date>/slow.log` 后直接读（CLI **没有** `--kind slow`；慢且失败的请求同时也在 `failure.log`） |
| 错误上下文 | `mx log --kind error --lines 50` |
| 启停与 worker 事件 | `mx log --kind lifecycle --lines 50` |
| worker 原始输出 | `mx log --kind worker --lines 100` |
| 某渠道 | `mx log catpaw --kind channel --lines 50`（`--kind channel` **必须**给 cid，否则报「日志不存在」） |
| 指定日期 | `mx log --date YYYY-MM-DD --kind access --outcome failure` |
| **压缩存量正文**（维护，非检索） | `mx log --compact` 就地压**已封存**的抓取轮转段（新写入的正文本就已压缩）；不动活跃段，`--json` 出机器可读统计 |

> `--compact` 是唯一与检索无关的选项：用于消化已落盘的明文正文（正文落盘形态见
> [LOGGING.md](./LOGGING.md) §9）。**别拿它当日常动作** —— 新数据自动压缩。

- `mx log` 默认是 system 日志；查请求必须加 `--kind access`。
- 未指定 `--date` 时取本地当天；当天无该文件时回落到最新含该文件的日期。
- 失败请求在 `failure.log` 与 `error.log` 各有一份，但**字段名不同**：
  access 用 `id`，error 镜像用 `request_id`；耗时为 `duration_ms` / `upstream_ms` / `ttfb_ms`（蛇形）。
  按 `id` 在 `error.log` 里 grep 会漏，必须用 `request_id`。

> **另有一条可视化入口**：Web 控制台「日志」页（`mx web` → `/web/logs`）按同一份
> `access/*` 渲染成表格（筛选 / 分页 / 展开看全字段），排查时用鼠标翻比 tail 快。
> 它还能显示**请求上下文**（客户端原样体与实际上行体；正文抓取默认开启、控制台右上角可关，
> 见 [LOGGING.md](./LOGGING.md) §9）；`mx log` 没有 payload kind。
> 本文件的命令仍然是**无 GUI 环境**（SSH / 脚本 / CI）下的唯一手段。


### 10.3. 耗时判定

以 `upstreamMs`（到上游响应头）、`ttfbMs`（到首帧）、`durationMs`（总耗时）三个字段判定：

| `upstreamMs` | `ttfbMs` | `durationMs` | 结论 | 下一步 |
| --- | --- | --- | --- | --- |
| 大 | 大 | — | 耗时在**上游建连** | 对照该渠道 PROTOCOL 的端点与握手流程 |
| 正常 | 大或缺失 | 正常 | 耗时在**上游首帧** | 看请求规模（`requestBytes` / `systemChars` / `toolCount`）与该渠道的排队机制 |
| 正常 | 正常 | 大 | 耗时在**流式输出 / 工具循环 / 客户端读取** | 看 `usage` 与 `toolCount` 判断是否为长 tool 循环 |
| — | — | — | `error=upstream_timeout`：上游在空闲超时内无任何数据 | 该超时是**空闲**超时（每读一块即重置），持续出字的流不会被切断。默认 120s（`MODELMUX_READ_TIMEOUT_MS`）；声明 `idleTimeoutMs()` 的渠道各有自己的值（qwenworkcn 900s、raccoon 180s） |

**报告必须包含**：`id`、`model`、`cid`、`stream`、`status`、`outcome`、三个耗时、`usage`、`error`。
字段缺失时注明「未采集」，**不要推断或编造**。


### 10.4. 网关不可用 / 启动失败

```bash
mx status --json
```

再看 worker 原始输出与生命周期事件（`--kind worker` / `--kind lifecycle`，命令形态见
[CONTRACT-TS.md §6](./CONTRACT-TS.md)），各取尾部若干行。

| 事件 | 含义 | 处置 |
| --- | --- | --- |
| `start_timeout` | 启动窗口内未 ready | `mx restart`（默认 30 秒窗口） |
| `worker_unhealthy` | worker 异常退出 | 看 `worker.log` 末 80 行，定位端口占用或未捕获异常 |
| `worker_exited` | worker 退出，监督者将按退避重生 | 同上，并看 `delay_ms` 判断退避档位 |
| `gateway.reachable=false` 且无 worker | 网关未运行 | `mx start --wait 30`（启动失败**恒非零退出**；`--strict` 仅兼容保留，默认即严格）；仍失败则逐个渠道 `mx login <cid>`，排除渠道启动探测卡住 |
| `gateway.occupied_by` 非空 | 端口被其它进程占用 | 不直接杀未知进程；先确认进程归属 |


### 10.5. 失败码速查

| `error` | 判定 | 动作 |
| --- | --- | --- |
| `unknown_model` | 模型名不在网关对外清单（`expose` 里的裸名） | `GET /v1/models` 核对；设置页「模型」开关或 `mx model expose` 打开 |
| `not_authenticated` / `upstream_unauthenticated` | 凭据缺失或失效 | `mx acct <cid>`、`mx login <cid>`；**不删凭据文件** |
| `upstream_error` / `upstream_stream_failed` | 上游返回错误或流中断。流式下**零内容帧**（上游 200 却一个帧都没交付）也归此类：响应头挪到首次写出才落，因此能换下一条候选，全部候选都空流才终局 502 —— 不再把「200 空响应」递给客户端 | 用 `request_id` 查 `error.log` + `worker.log`，再对照该渠道 PROTOCOL |
| `upstream_timeout` | 上游空闲超时 | 见 §2 第 4 行 |
| `upstream_queued` | 上游排队，网关已换过所有候选 | 排队即换渠道、不等待；全部候选都排队才回 503。给渠道加供给或换模型 |
| `insufficient_quota` | 账号额度耗尽 | 账号进入**冷却**（`cooldown_until`，不是标 `error`），到期自动恢复；可等窗口刷新、`mx acct <cid> use <key>` 换号，或 `mx model usage` 看冷却状态 |
| `upstream_insufficient_quota` | 免费（×0）模型撞到余额类信号 | 不冷却账号（免费模型不吃额度），网关原样回 402；换模型或换渠道 |
| `upstream_rate_limited` | 上游限流（渠道级短冷却） | 网关把该渠道冷却几十秒，让请求先落别家；等一会儿自然恢复 |
| `unsupported_input` | 本渠道承载不了这类输入（上下文超限、缺必填字段等） | 网关换下一条候选（不计连败）；所有候选都不行才回 400 |
| `client_disconnected` | 客户端主动断连 | 网关按已完成处理，不计失败 |
| `invalid_request` | 请求体或上下文问题 | 对照渠道 `buildChatBody` 的约束 |
| `internal_error` | 网关自身异常 | 在 `gateway.log` / `worker.log` 搜 `request handler error`；记录可复现的请求 |

客户端响应头 `X-Request-Id` 与日志里的 `id` 一一对应，**按 id 关联，不按时间猜**。


### 10.6. 改动后的验证

```bash
npm test
npm run build
mx restart
mx status --json          # 顶层 stale_build 必须为 false
```

再发一次真实请求：改的是成功路径 → 在 `success.log` 确认 `status=200`、`durationMs` 合理、
`usage` 有值；改的是失败路径 → 在 `failure.log` 确认同类 `error` 不再出现。


### 10.7. 已知边界

- 日志默认在 `~/.modelmux/logs/`（存储根可被 `MODELMUX_HOME` 覆盖，以 `mx status --json`
  的 `log_dir` 为准；分层目录见 LOGGING.md §2）。**不要**去仓库目录或
  `~/.modelmux/<cid>/gateway.log` 找。
- 成功的 `/health` 与 `/v1/models` 请求不写 access 日志：worker 每 5 秒自轮询一次
  `/v1/models`，控制台页面每 3 秒轮询 `/api/state`。在 `success.log` 看到它们只可能是
  慢请求或来自其它进程；失败请求只会进 `failure.log`，不会出现在 `success.log`。
- `logs/channels/<cid>/` 只在单渠道运行、或消息自带 `[cid]` 前缀时才有文件；
  仓库级运行主要看 `access/` 与 `system/`。
- **上游错误响应体片段会落盘**（`gateway.log` 一份；只有日志行命中 error/failed/timeout
  等关键词时才额外进 `error.log`），上限 2048 字符且不脱敏 —— 报告里不要复制大段上游
  原文，只给结论与关键片段。
- 网关不主动写入凭据字段；但**不要把请求头原文贴进报告**。
- `mx log` 的渠道 id 是**位置参数**（`mx log <cid> --kind channel`），**没有 `--cid` 选项**
  —— CLI 走 `parseArgs` 严格模式，未知选项直接报错退出。
- 有活跃流时不要执行 `mx restart`（会切断客户端请求）；先确认网关是否真的不可用。


### 10.8. 输出格式

```text
结论：<一句话>
证据：
- request=<id> model=<...> cid=<...> stream=<...> status=<...> outcome=<...>
- upstreamMs=<...> ttfbMs=<...> durationMs=<...> usage=<...>
- error=<...> message=<...>
根因：<上游建连 / 首帧 / 流中 / 客户端 / 网关启动 / 鉴权 / 模型>
动作：<下一步命令或代码改动>
验证：<重启、测试、真实请求结果>
```

### 10.9. 端到端验收判据（与客户端无关）

用任何 harness（zcode / dsh / opencode / 自写脚本）对网关做端到端验收，判据都看同一批日志。
三条最容易判错的：

1. **`toolCount` 不是工具调用次数**：它是请求 `tools` 数组的长度（§3.1），> 0 永远成立。
   要证明工具真的跑通，看**客户端侧**是否收到 `tool_call`、落盘文件内容是否一致、
   以及 `messageCount` 是否随工具轮次递增。
2. **工具名对不上会被静默丢弃**：网关把客户端声明的工具名原样传给上游，上游回包时按
   归一化名（小写、去 `_` 与 `-`）映射回客户端声明的名字；对不上的调用直接丢弃。
   表现为「模型说它要调工具，客户端却没收到」——这时看 `messageCount` 是否停滞，
   而不是等客户端报错。
3. **客户端看到排队文案 = 跑的是旧构建**：上游排队时网关立即换下一条候选渠道、不等待
   重试（`capabilities.queue` 语义见 [CONTRACT-TS.md §3.1](./CONTRACT-TS.md)），
   客户端永远不会收到排队相关文字。若 agent 输出里出现「我放弃了，换一个吧」这类兜底文案，
   先 `mx status --json` 确认 `stale_build=false`，别当成渠道协议故障去改代码。

完整验收一轮（多轮工具调用 + 文件读写）的判据：

| 检查项 | 通过标准 |
| --- | --- |
| 工具调用 | 客户端侧出现工具调用事件；`toolCount` **不作判据** |
| 文件落盘 | 文件存在且内容与要求完全一致 |
| 收敛 | 正常结束（非超时、非截断） |
| 流式 | `stream: true` 且 `status: 200` |
| 多轮往返 | `messageCount` 随工具轮次递增 |
| 落到渠道 | 访问日志的 `cid` 是本次实际接管的渠道（网关按额度挑，不可指定） |
| 无风控/协议错误 | `mx log --kind error --lines 20` 无该渠道新增条目 |

单句回复只能证明连通，不能证明工具桥接可用 —— 网关验收必须跑完工具往返。
