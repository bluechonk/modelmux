# 文档索引

工作区 `modelmux` 的文档分三层：

| 层 | 位置 | 放什么 |
| --- | --- | --- |
| 规范与契约 | `docs/`（本目录） | 仓库级规则，改代码前必读 |
| 渠道文档 | `docs/channels/<cid>/` | 每个渠道自己的协议规格与实测（[索引](./channels/README.md)） |
| 门面与规则 | 仓库根 `README.md` / `AGENTS.md` | 门面与工具 / agent 的行为约束（按固定路径读，不能搬） |

> 落点与登记红线、分层与写作规则见根 [`AGENTS.md`](../AGENTS.md) 的「文档」；
> 该文件同时给出**设计文档索引表**（改哪块代码先读哪篇）。
> `scripts/verify-docs.mjs` 在 `npm test` 里强制检查。

> 渠道包目录（`packages/core/channels/<cid>/`）只放**实现**（`src/` 的 7 个文件）与包配置，
> **不再带 `docs/`**。

> 文档只描述**当前设计**：旧设计与变更记录不写进文档，需要时从 git 历史取；
> 已完成任务的过程记录（RUN-LOG、task_plan/progress）不入库。

---

## 1. 规范与契约

### 1.1 契约与架构

| 文档 | 一句话 |
| --- | --- |
| [CONTRACT-TS.md](./CONTRACT-TS.md) | **工作区实现契约**：分层与 7 文件 / 零运行依赖 / 发布构建 / 注册表 / 模型池策略 / 陈旧构建防线 / **CLI 命令形态（§6 动词优先）** / 交付清单 |
| [CHANNEL-INTERFACE.md](./CHANNEL-INTERFACE.md) | **渠道接口契约**：cred / upstream / catalog / billing 四模块的语义约定、登录链路契约、渠道测试边界 |
| [STORAGE-CONVENTION.md](./STORAGE-CONVENTION.md) | **存储落点与文件命名规范**：统一根 `~/.modelmux/` + 按 cid 分层、命名与权限条文 |
| [POOL-ARCHITECTURE.md](./POOL-ARCHITECTURE.md) | **池化架构**：统一模型池（裸模型名 + 按账号池剩余额度跨渠道选路、目录三级来源与兜底）+ 池元数据取值 + 账号池（多账号 / 连败标记 / 额度耗尽自动换号） |
| [BILLING-REFRESH.md](./BILLING-REFRESH.md) | **额度刷新与估算余额**：按账号分级的刷新节奏、同渠道 1 秒错峰、429 退避、按 usage 增量估算余额；现行摘要见 POOL-ARCHITECTURE.md §2.3 |
| [DAEMON-SUPERVISOR.md](./DAEMON-SUPERVISOR.md) | **网关进程生命周期**：监督者 + worker 自动重生（指数退避 / 代次作废 / 父死自退） |
| [CLIENT-INTEGRATION.md](./CLIENT-INTEGRATION.md) | **客户端接入指南**：三种入站协议、模型名解析、手工配置形态、真机验证矩阵 |

### 1.2 运维与日志

| 文档 | 一句话 |
| --- | --- |
| [LOGGING.md](./LOGGING.md) | **运行日志规范**：类型 / 日期 / 结果分文件、访问日志字段与慢请求定位、轮转与保留、`mx log` |
| [LOG-PAYLOAD-DESIGN.md](./LOG-PAYLOAD-DESIGN.md) | **日志正文抓取的设计依据**：单条上限 10MB、超限双端兜底；现行规则见 LOGGING.md §9 |
| [ACCOUNT-ROTATION.md](./ACCOUNT-ROTATION.md) | **按账号账单与额度耗尽自动换号**：`mx bill --accounts` 的口径、两段式账单判据、换号边界 |
| [ACCOUNT-CIRCUIT.md](./ACCOUNT-CIRCUIT.md) | **账号熔断自动恢复的设计依据**：三态 + 指数退避 + 惰性半开试探；现行规则见 POOL-ARCHITECTURE.md §2.4 / §3.3 |
| [DOCKER-DEPLOY.md](./DOCKER-DEPLOY.md) | **Docker 部署**：Compose 构建与启动、网络边界、控制台通道、数据与密钥卷、容器内登录（traecn 回调 / raccoon 粘贴）、升级与备份 |

### 1.3 Web 控制台

| 文档 | 一句话 |
| --- | --- |
| [WEB-CONSOLE.md](./WEB-CONSOLE.md) | **Web 控制台**：四页看板（仪表盘 / 账号池 / 请求日志 / API Keys）的架构、构建、API 面貌与交互铁律 |
| [DASHBOARD-DESIGN.md](./DASHBOARD-DESIGN.md) | **仪表盘布局规则**：栅格与断点、数据通道；现行页面结构见 WEB-CONSOLE.md |
| [USAGE-STATS.md](./USAGE-STATS.md) | **用量口径**：数据源、指标公式（只计模型请求 / 缓存分母 / 连续天数）、与 ZCode「使用统计」的对照 |
| [CACHE-HIT-RATE.md](./CACHE-HIT-RATE.md) | **缓存命中率口径**：官方字段与加和关系、命中率公式、各渠道字段形态表、归一化规则 |

### 1.4 模型

| 文档 | 一句话 |
| --- | --- |
| [MODEL-CATALOG.md](./MODEL-CATALOG.md) | **统一模型注册表（`models.json`）**：`/v1/models` 的数据源、字段模型、校验与回落 |
| [MODEL-SPECS.md](./MODEL-SPECS.md) | **模型规格清单（`model-specs.json`）**：取值链、文件格式、`mx model spec`、联网补全流程 |

### 1.5 桌面壳

| 文档 | 一句话 |
| --- | --- |
| [DESKTOP-APP.md](./DESKTOP-APP.md) | **桌面壳（Windows 安装版 exe）**：形态与行为、构建步骤、路径敏感性、MotW 与签名、存储根与凭据红线 |

### 1.6 流程与规范

| 文档 | 一句话 |
| --- | --- |
| [WORKFLOW.md](./WORKFLOW.md) | **工作流细则**：worktree 约束、浏览器视觉校验、临时探测脚本、测试红线、构建模型、推送门禁、发版、提交信息规范 |
| [MODULE-COMMENTS.md](./MODULE-COMMENTS.md) | **模块注释约定**：文件头 / 函数 docstring / 文档三层分工与模板 |
| [CODE-COMMENTS.md](./CODE-COMMENTS.md) | **代码注释内容规范**：写 why 不写 what、时效地雷例外、修订记录不进注释的判据与正反例 |
| [REFERENCES.md](./REFERENCES.md) | **第三方参考与许可证登记**（唯一事实源）：许可证、借鉴边界、npm 依赖许可证、登记流程 |
| [GLOSSARY.md](./GLOSSARY.md) | **术语表**：核心概念的唯一叫法与 `_Avoid_` 错误叫法，正文用词以它为准 |

### 1.7 状态快照与留档

| 文档 | 一句话 |
| --- | --- |
| [PROGRESS.md](./PROGRESS.md) | **开发进度**：版本 / 端口、渠道能力表、架构分层、开发与验证方式、已知边界 |

## 2. 项目官网 `docs/index.html`

面向项目外部读者的单页站点，同时是 GitHub Pages 的发布入口（仓库 Settings → Pages →
Source = Deploy from a branch，`main` / `/docs`；**不需要 workflow**）。与 Web 控制台
**互不复用**——控制台是"用这个网关的人"看的运维界面，官网是"还没用的人"看的介绍页。

| 文件 | 用途 |
| --- | --- |
| [index.html](./index.html) | 单页站点（内联 CSS；HTML 不依赖任何 CDN，仅引用同源 `assets/`） |
| [assets/](./assets/) | 站点图片：品牌标志与 favicon，复用 `packages/ui/src/assets/` 的原图 |

> Pages 根目录 = `/docs`，所以站点文件必须留在这一层，不要挪进子目录；`index.html` 里的
> `assets/…` 是相对根路径的写法，部署到 `/modelmux/` 子目录下同样成立。
> `docs/index.html` 与 `docs/README.md` 并存不冲突：GitHub 仓库页优先渲染 README，
> Pages 优先 serve index.html。

## 3. 渠道文档 `docs/channels/<cid>/`

每个渠道的**协议规格**都在 `docs/channels/<cid>/` 下（**与实现分离**：渠道包只带代码，
文档集中一处，便于一处读全、也便于按渠道检索）。协议规格是从上游客户端/实现里实测提取的，
**改渠道实现前先看这里**；源码注释里写的 `见 docs/channels/<cid>/PROTOCOL.md` 指的就是这些文件。
渠道之间的**通用用法**（登录 / 状态 / 接入 / 调试 / 端到端测试）在
[channels/README.md](./channels/README.md) 一处，各渠道的差异写在它自己的 `PROTOCOL.md`。

| cid | 产品 | 文档 |
| --- | --- | --- |
| `catpaw` | CatPaw（美团妙手） | [PROTOCOL](./channels/catpaw/PROTOCOL.md) |
| `loomy` | Loomy（讯飞） | [PROTOCOL](./channels/loomy/PROTOCOL.md) |
| `qwenworkcn` | 千问办公（QwenWorkCN，`gateway.qwenwork.cn`） | [PROTOCOL](./channels/qwenworkcn/PROTOCOL.md)；**COSY 协议的一个部署**（同族实现存档见 git 历史）：域名 / client_id / 深链 / 模型命名空间（`qwork`）/ 额度端点全不同 |
| `codebuddycn` | CodeBuddy 国内版（`copilot.tencent.com`） | [PROTOCOL](./channels/codebuddycn/PROTOCOL.md)（OAuth 授权页 + 轮询；对话体 gzip；官方 CLI 头族） |
| `raccoon` | Raccoon（商汤） | [PROTOCOL](./channels/raccoon/PROTOCOL.md) |
| `traecn` | TRAE（字节，中国版） | [PROTOCOL](./channels/traecn/PROTOCOL.md) |
| `workbuddy` | WorkBuddy（国内版 CodeBuddy） | [PROTOCOL](./channels/workbuddy/PROTOCOL.md) |

> 跨渠道的规范（契约、池化、存储、进程、日志、注释）见下表。
> GitHub 登录仅协议事实，未实现。

`catpaw` 的规格不是单文件，而是一条完整的凭据逆向链路（`PROTOCOL.md` 是它的索引）：

- [PROTOCOL.md](./channels/catpaw/PROTOCOL.md) —— 全部结论速览 + 方法论 + 证据等级约定 + 端到端数据流

## 4. 规则文件

| 位置 | 是什么 |
| --- | --- |
| `README.md`（**仓库根**） | 仓库门面（GitHub 只渲染根 README），全中文 |
| `AGENTS.md`（**仓库根**） | 仓库级规则（工具从根读，不能搬） |

收尾流程与端到端验收判据都在 `docs/` 内（[WORKFLOW.md](./WORKFLOW.md)「收尾」、
[LOGGING.md](./LOGGING.md) §10.9），机械自检跑 `npm run repo:check`。
仓库不再维护项目内技能 —— 单步操作交给 `scripts/`，多步判断写进 docs。

## 5. 其它客户端怎么接（任意 OpenAI 客户端）

网关是一个**普通 HTTP 端点**，不依赖 ZCode：任何能配 OpenAI 兼容 base url 的客户端直接指向
`http://127.0.0.1:4412/v1` 就能用。模型 id 是**裸模型名**：在册 23 个，对外只开放注册表 `expose`
里的那几个（默认 `deepseek-v4.1-flash`，`/v1/models` 只列其中有渠道供给的）—— 渠道对客户端透明，
由网关按账号池剩余额度自动挑；开放哪些由你在 设置 → 模型 或 `mx model expose` 决定，
不在开放集合里的名字一律 400（见 [POOL-ARCHITECTURE.md](./POOL-ARCHITECTURE.md) §2）。

**不需要**为任何客户端做适配层：网关就是标准 OpenAI 兼容端点，任何客户端把 base url
指到 `http://127.0.0.1:4412/v1` 即可（凭据与账号池都由网关统一管理）。

## 6. 新增一个渠道要动哪些地方

1. 建 `packages/core/channels/<cid>/`：7 个 `src/*.ts`（`channel`/`cli`/`index` + `cred`/`upstream`/`catalog`/`billing`）
   + `package.json` + `tsconfig.json`（**渠道不做测试**，无需 `tests/`；见 `AGENTS.md` 的「测试规则」第 1 条）
2. `docs/channels/<cid>/PROTOCOL.md`（协议规格，实测结论 + 使用与实测 + 参考实现清单）；
   渠道目录**不放 `README.md`**（通用用法在 `docs/channels/README.md`）
3. `packages/cli/src/channels.ts` 加一行 `import "@modelmux/<cid>"`（包名 = `@modelmux/` + 目录名，装好后由工作区软链解析）
4. 工作区根 `package.json` 的 `workspaces`（`packages/cli` 不必声明依赖：发布 bundle 自包含）
5. `npm install && npm test`（自带 `build`；`verify-storage` 校验落点规范、`verify-docs` 校验文档归属）

