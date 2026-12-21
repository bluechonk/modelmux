# TRAE 协议规格（字节跳动）

本文件的事实以本仓渠道包 `packages/core/channels/traecn/src/`（`upstream.ts` / `cred.ts` / `catalog.ts` / `billing.ts`）为准；最初的协议草稿提取自一份第三方 vendor 包（`dsh-our-free-model`，不在本仓），其结论已全部落到下述章节。第三方参考实现的出处见文末「参考实现」一节。

---

## 目录

1. [端点与常量](#1-端点与常量) —— 四个 host、版本号准入、两套互不兼容的传输
2. [认证](#2-认证) —— 唯一登录路径的判据与流程、凭据字段、续期
3. [对话请求](#3-对话请求) —— 四族请求头、请求体归一化、特殊约束
4. [流式响应](#4-流式响应自定义-sse非-openai-标准) —— 事件类型、错误码与换号
5. [模型目录](#5-模型目录) —— Remote 网页目录、Solo 拉取、通道白名单、兜底表、规格表
6. [额度查询（签到）](#6-额度查询签到) —— 签到头、三个端点、错误分类、对话可用余额口径
7. [其他特殊机制与坑](#7-其他特殊机制与坑) —— 传输与 AppID、设备指纹、目录展示、空正文
8. [使用与实测](#8-使用与实测) —— 登录、推荐模型、限制、环境变量、两次端到端实测
9. [参考实现](#9-参考实现)
10. [已知边界](#10-已知边界) —— 不做的、14 条缺口、9 条待验

## 1. 端点与常量

### 1.1 基址

| 字段 | 值 | 来源 |
|---|---|---|
| `agentHost`（对话 + 模型列表） | `https://trae-api-cn.mchost.guru` | `packages/core/channels/traecn/src/cred.ts:30` |
| `ugHost`（签到/积分） | `https://api.trae.cn` | `packages/core/channels/traecn/src/cred.ts:55` |
| `oauthHost`（ExchangeToken / GetUserInfo） | `https://api.trae.com.cn` | `packages/core/channels/traecn/src/cred.ts:33` |
| `consoleHost`（登录门户） | `https://www.trae.cn` | `packages/core/channels/traecn/src/cred.ts:58` |
| `clientId`（**登录门户用**） | `ono9krqynydwx5` | `packages/core/channels/traecn/src/cred.ts:66`（常量 `CLIENT_ID`） |
| `IDE_CLIENT_ID`（**本仓登录链路不用**） | `en1oxy7wnw8j9n` | `packages/core/channels/traecn/src/cred.ts:72`；网页授权门户对它**实测回 404**，见 §2.1.2 |
| `appId` | `6eefa01c-1036-4c7e-9ca5-d891f63bfcd8` | `packages/core/channels/traecn/src/cred.ts:85`；参考实现逐字一致（`trae_client.py` / `constants.go` / `auth.js`）`[参考]`；`[实测]` 见 §3.1.1 |
| `ideVersion` / `ideVersionCode` | `0.1.52` / `20260811` | `packages/core/channels/traecn/src/cred.ts:87-88` |
| `deviceBrand` / `osVersion` | `Apple` / `macOS 15.7.4` | `packages/core/channels/traecn/src/upstream.ts:217-218` |
| `function`（默认通道） | `solo_work_lite` | `packages/core/channels/traecn/src/upstream.ts:75` |
| `pluginVersion`（登录 URL 用，≠ideVersion） | `2.3.62834` | `packages/core/channels/traecn/src/cred.ts:91` |
| `userAgent` | `Trae/0.1.52` | `packages/core/channels/traecn/src/cred.ts:91` |

**源码中不存在国际版（trae.com）配置** —— 只有这一份 CN 配置。
`trae.cn`（UG/登录门户）与 `trae.com.cn`（OAuth）是同一份配置里的两个 host。

**版本号是模型准入条件**：上游按 `X-Ide-Version` / `X-App-Version-Code` 决定哪些模型可返回，
版本过低时 glm-5.3 等新模型报 `4001 param is invalid`。

### 1.2 chat / 模型请求的确切 URL

上游有**两套互不兼容的传输**，方法、URL、请求体形状、事件流语义都不同。
**当前实现是混合态：chat 走 A 套，模型目录主源走 B 套。** `[代码]`

| | **A. solo / IDE 传输** | **B. work / chat_sessions 传输** |
|---|---|---|
| 形态 | 单次 POST，SSE 直接吐 `event:output` | **两段式**：先 POST 建会话拿 `chat_session_id` + `message_id`，再 GET `/events` 拉流 |
| base | `https://trae-api-cn.mchost.guru` | `https://trae-api-cn.mchost.guru/api/remote/v1` |
| 请求体 | `{stream, function, model, config_name, messages[], tools[]}`（SOLO 形状） | `{mode, environment_id, initial_message{…common_params…}, env:"remote", auto_create_project, origin}` |
| 事件流 | `metadata` / `output` / `token_usage` / `notify_usage` / `done` / `error` | `metadata` / `plan_item` / `output` / `token_usage` / `done` |
| 当前实现 | **chat 走这套** | **chat 未实现**；模型目录主源走这套的 `/models` |

> 两套不能混用 base：IDE/SOLO 路由的 base 若带上 `/api/remote/v1`，
> 会拼出 `/api/remote/v1/api/agent/...` 拿到误导性 404/502
> （参考实现 `reference/autumnsentiment_Trae2api-cn/src/trae_client.py` 明确警告）。

**端点全表**。完整 URL = host 表的值 + 端点路径；本机回调不挂任何 host，整串写在表里。

| host | 值 |
|---|---|
| 对话 / 模型目录 | `https://trae-api-cn.mchost.guru` |
| OAuth（ExchangeToken / GetUserInfo） | `https://api.trae.com.cn` |
| 签到 / 额度 | `https://api.trae.cn` |
| 登录门户 | `https://www.trae.cn` |

| 用途 | 传输 | 方法 | 端点路径 | 必需 query | 当前实现 |
|---|---|---|---|---|---|
| **chat** | **A** | **POST** | `/api/agent/v3/llm_utils_chat` | **无**（请求体里也不存在 `query` 字段） | `packages/core/channels/traecn/src/upstream.ts:48` `CHAT_PATH` |
| chat（work） | B | POST | `/api/remote/v1/chat_sessions` | 无（`mode` / `agent_type` / `common_params` 在 body 的 `initial_message` 里） | **无**（常量已登记，见本节末注） |
| 拉事件流（work） | B | GET | `/api/remote/v1/chat_sessions/{session_id}/events` | **`reply_to_message_id`**（建会话响应里的 `message_id`） | **无** |
| 停止会话（work） | B | POST | `/api/remote/v1/chat_sessions/{session_id}/stop` | 无 | **无** |
| **模型目录（主源）** | **B** | **GET** | `/api/remote/v1/models` | **`functions`（三组通道，逗号分隔且 URL 编码）+ `show_custom_model=true`** | `packages/core/channels/traecn/src/upstream.ts:66-73`（`REMOTE_MODELS_PATH` / `REMOTE_FUNCTIONS` / `REMOTE_SHOW_CUSTOM_MODEL`） |
| 模型目录（回落） | A | POST | `/api/ide/v1/batch_get_detail_param` | 无（22 个 `functions` 通道在 body 里） | `packages/core/channels/traecn/src/upstream.ts:57` `MODELS_PATH` |
| 模型目录（单通道，**无调用方**） | A | POST | `/api/ide/v1/get_detail_param` | 无 | **无** |
| TraeCode 原生 raw | A | POST | `/api/ide/v2/llm_raw_chat` | 无 | **无**（见「已知边界」） |
| ExchangeToken | — | POST | `/cloudide/api/v3/trae/oauth/ExchangeToken` | 无（body 四字段） | `packages/core/channels/traecn/src/cred.ts:43` `OAUTH_EXCHANGE_PATH` |
| GetUserInfo | — | POST | `/cloudide/api/v3/trae/GetUserInfo` | 无（body `{ReqSource:"IDE", IDEVersion}`） | `packages/core/channels/traecn/src/cred.ts:52` `OAUTH_USER_INFO_PATH` |
| 签到状态 | — | POST | `/trae/api/v2/ug/checkin_credits/status` | 无（body `{}`） | `packages/core/channels/traecn/src/billing.ts:18` `CHECKIN_STATUS_PATH` |
| 签到领取 | — | POST | `/trae/api/v2/ug/checkin_credits/claim` | 无（body `{}`） | `packages/core/channels/traecn/src/billing.ts:20` `CHECKIN_CLAIM_PATH` |
| 积分余额 | — | POST | `/trae/api/v2/pay/ide_user_ent_usage` | 无（body `{require_usage, req_source}`） | `packages/core/channels/traecn/src/billing.ts:22` `USAGE_PATH` |
| 授权页（浏览器） | — | GET | `/authorization` | `auth_callback_url`（**必须叫这个名**）、`machine_id`、`device_id`、`x_device_id`、`x_machine_id`、`login_trace_id`、`client_id`、`hide_saas_login=true` 等 | `packages/core/channels/traecn/src/cred.ts:320-350` `buildAuthorizeUrl` |
| 登录回调 | — | — | `http://127.0.0.1:18080/authorize/<nonce>` | — | `packages/core/channels/traecn/src/cred.ts:104-107`（`CALLBACK_PORT` / `CALLBACK_PATH`） |

超时：控制面 `30000ms`；登录总超时 `600000ms`（`packages/core/channels/traecn/src/cred.ts:128-129`）。

> **work / chat_sessions 三端点：协议已知，但本仓未实现**（端点与必需 query 见上表）。
> 切换过去是**会话管理器级**改造（建会话 / 事件流 / 消息 id / 账号绑定快照），风险高，
> 本渠道不实现 —— 理由见 §「已知边界」。

---

## 2. 认证

### 2.1 唯一登录路径：浏览器授权 + 本地回调

本渠道**只有一条**取凭据路径（`packages/core/channels/traecn/src/cred.ts:656-731` 的 `login()`），
不提供第二种登录方式。

#### 2.1.1 判据

1. **唯一实测跑通**：2026-10-19 端到端实测通过（见本文「使用与实测」）。`[实测]`
2. **与国内版主参照 autumn 逐字同构**：授权 URL（`auth_callback_url` / `hide_saas_login` /
   `login_trace_id`）→ 本地回调 → 解析 → `ExchangeToken` → `GetUserInfo` → 落盘，
   参数集与端点逐字一致。`[代码]`
   - 参考：`reference/autumnsentiment_Trae2api-cn/src/web_login.py`（独立登录脚本）、
     `reference/autumnsentiment_Trae2api-cn/src/main.py`（服务端 `/authorize` 回调端点）、
     `reference/JeffHu0912_trae2api/internal/server/callback.go`（`BuildLoginURL` / `ParseCallback`）、
     `reference/JeffHu0912_trae2api/internal/server/login.go`（Web 面板闭环）。

**其余路径为何不采纳**：

| 候选路径 | 参考实现出处 | 不采纳的理由 |
|---|---|---|
| OAuth 设备码流 | `reference/autumnsentiment_Trae2api-cn/src/auth_cli.py` | 主参照**自述** `/cloudide/api/v3/trae/oauth/Authorize` 返回 404、该流程**不可用**。`[参考]` |
| 桌面客户端 `storage.json` 解密 | `reference/autumnsentiment_Trae2api-cn/src/trae_decrypt.py` | 需把平台相关解密代码搬进渠道包，违反「渠道包 `src/` 只能 7 文件、零第三方运行依赖」的仓库契约。 |
| 手工粘贴 Cloud-IDE-JWT / 粘贴回调链接 | `reference/autumnsentiment_Trae2api-cn/src/main.py`（`/api/web-auth`）、`reference/JeffHu0912_trae2api/login.sh`、`reference/A-23187_trae-api/auth.js` | 那是**凭据导入**而非登录；多账号应由共享层账号池承载，不该在渠道里再造第二套登录流程。 |
| `.env` 读取 | `reference/autumnsentiment_Trae2api-cn/src/auth.py` | 与本仓库「落点由共享层按 cid 推导」的存储约定冲突（`docs/STORAGE-CONVENTION.md`）。 |

**保留条件**：若真机发现 `ExchangeToken` 续期链路上游已判死（连续 401/403，账号必须天天手工重登），
届时也只应加**「凭据导入」入口**（把已有 token 塞进账号池），**不是**第二套登录流程。

#### 2.1.2 流程

**回调直接回传 token**，不是 OAuth `?code=`。

登录 URL：`{consoleHost}/authorization?` + **20 个参数**（`packages/core/channels/traecn/src/cred.ts:326-348`），逐字为：

```
login_version=1
auth_from=solo
login_channel=native_ide
plugin_version=2.3.62834
auth_type=local
client_id=ono9krqynydwx5（网页授权门户专用；IDE 客户端 ID en1oxy7wnw8j9n 实测被门户回 404）
redirect=0
login_trace_id=<machineId+deviceId 拼接的尾 16 字符>
auth_callback_url=<实际回调地址>
machine_id
device_id
x_device_id
x_machine_id
x_device_brand=PC
x_device_type=PC
x_os_version=1.0
x_env=
x_app_version=0.1.52
x_app_type=stable
hide_saas_login=true（**实测不带会 404**）
```

**参数名必须是 `auth_callback_url`**（没有 `callback_url`/`redirect_uri`），
写错登录页**永远停在授权中**。

**回调解析**（`packages/core/channels/traecn/src/cred.ts:392-438`）：
- `refreshToken`（query，缺则回退 `userJwt.RefreshToken`）
- `userInfo.UserID`、`userInfo.ScreenName`、**`userInfo.TenantID`**（不是 EnterpriseID）
- `userJwt.Token`
- 另有 PKCE 新流程变体 `code` / `authCode` / `authCodeInfo`（**不支持**，明确报「上游走了 PKCE 流程」）
- 昵称有 latin-1 双重编码乱码（实测 `Óû§8847309959`），用 `raw.encode('latin1').decode('utf8')` 修复；
 修不好且无 CJK 时回退 `用户+uid末4位`

**ExchangeToken**（`packages/core/channels/traecn/src/cred.ts:954-968`）：
```
POST {oauthHost}/cloudide/api/v3/trae/oauth/ExchangeToken
Headers: Content-Type: application/json, Accept: application/json, User-Agent
Body: {"ClientID":"ono9krqynydwx5","RefreshToken":"<refreshToken>","ClientSecret":"-","UserID":""}
→ {Result:{Token, RefreshToken, TokenExpireAt, TokenExpireDuration, RefreshExpireAt}}
```
（大小写两种键都接受。**access 与 refresh 都轮换**，续期后必须回写）

**GetUserInfo**（`packages/core/channels/traecn/src/cred.ts` 的 `fetchUserInfo()`）：同 host，头加 `X-Cloudide-Token: <accessToken>`；
体 `{"ReqSource":"IDE","IDEVersion":"0.1.52"}`；
响应 `Result.{UserID, ScreenName, EnterpriseID, NonPlainTextMobile, NonPlainTextEmail}`。失败不阻塞登录。

> **鉴权头必须是 `x-cloudide-token`**：用 `Authorization: Cloud-IDE-JWT` 会被 401
> （参考实现 `reference/autumnsentiment_Trae2api-cn/src/trae_client.py` 明确记录）。`[参考]`
>
> 当前实现**已接入**这一步（`packages/core/channels/traecn/src/cred.ts` 的 `fetchUserInfo()`）：登录拿到 access token 后
> 调一次 `GetUserInfo`，用它补全 `uid` / `nickname` / `phone` / `email` / `enterprise_id`；
> 失败**不阻塞登录**，沿用回调里的 `userInfo`。`[代码]`
> 另外：回调**只带 refreshToken**（老流程）时，登录会先调 `ExchangeToken` 换出 access token
> —— 否则落盘的 `access_token` 为空，`load()` 会直接判定「未登录」。`[代码]`

**回调端口 18080**，被占用（EADDRINUSE/EACCES）时回退随机端口，登录 URL 用**实际**端口重算（`packages/core/channels/traecn/src/cred.ts:473-554`）。

**回调路径固定 `/authorize`，不带任何后缀或 query**：上游对 `auth_callback_url` 做整条 URL
精确匹配（实测 2026-12-05，见 §9.2），路径多一段即授权页失败。防注入因此改用
`loginTraceID` 关联，且**校验是强制的**：回调必须回传与本次登录 `login_trace_id` 相同的值，
缺参数与值不符同样拒绝（缺 trace 但带 token 时返回可诊断文案，提示上游可能已停止回显）。
粘贴通道同口径（`packages/core/channels/traecn/src/cred.ts:509-540`、`:661-672`）。

取舍：把 trace 当可选会退化成「谁先回调谁生效」的登录 CSRF —— 攻击者在用户登录期间塞一条
带自己 token 的回调即可让本机按他的身份入池。代价是上游若不再回显 trace，登录会明确失败。
`trae2api-hub` 的 `docs/OAUTH.md` 记了同样的取舍：官方客户端静态代码未证明各地区都回显
trace，但选择「未带 trace 的回调明确失败，不猜测、不绑定到最近会话」。`[参考]`

**身份生成**：`machine_id` = 16 随机字节的 32 位 hex；`device_id` 同样 **32 位 hex**
（协议要求 hex 形态，`packages/core/channels/traecn/src/cred.ts:249-251`）。

### 2.2 凭据字段

实现见 `packages/core/channels/traecn/src/cred.ts:151-172`。

`access_token`、`refresh_token`、`expires_at`（**毫秒字符串**，兼容秒/ISO/JWT exp 兜底）、
`uid`、`nickname`、`phone`（脱敏手机号）、`email`（脱敏邮箱）、
**`machine_id`（32 hex，登录后绝不变）**、**`device_id`（32 hex，每账号互不相同）**、
`domain?`、`api_host?`、`enterprise_id`

同日两账号共用 device_id 会被「该设备已签到」拦截。

### 2.3 续期

同 ExchangeToken 流程；只改 `access_token`/`refresh_token`/`expires_at`，设备指纹字段完全不动（`packages/core/channels/traecn/src/cred.ts`）。

**终态（需重新登录）三条任一**：
- HTTP 401/403
- 错误分类为 `session-dead`
- **2xx 且响应是 JSON 却没有 accessToken**

凭据失效时网关返回 HTML 错误页，必须先 `text()` 再试 `JSON.parse`，不能直接 `.json()`。

---

## 3. 对话请求

### 3.1 必需请求头清单

上游**按场景用不同的头族**：对话（A 套）、Remote 目录（B 套）、签到/额度（UG 域）、OAuth。
下表逐族列出当前实现实际发的头。`[代码]`

#### 3.1.1 对话 / 模型目录（18 固定 + 条件 `X-Uid`）

| 头 | 值 | 鉴权 | 刷新时机 |
|---|---|---|---|
| `Content-Type` | `application/json` | 否 | 常量 |
| `Accept` | `text/event-stream`（流式）/ `application/json`（目录） | 否 | 按用途 |
| `User-Agent` | `Trae/0.1.52` | 否 | 常量 |
| `Authorization` | `Cloud-IDE-JWT <access_token>` | **是** | 换 token 时 |
| `X-Cloudide-Token` | `<access_token>` | **是** | 换 token 时 |
| `X-Ide-Token` | `<access_token>` | **是** | 换 token 时 |
| `X-Uid` | `uid`（非空才发） | **是**（账号绑定） | 换账号时 |
| `X-App-Id` | `6eefa01c-1036-4c7e-9ca5-d891f63bfcd8` | **是（app config 绑定）** | 常量 |
| `X-App-Version` | `default` | 否 | 常量 |
| `X-Ide-Version` | `0.1.52` | **是（模型准入条件）** | 常量 |
| `X-Ide-Version-Code` | `20260811` | **是** | 常量 |
| `X-App-Version-Code` | `20260811` | **是** | 常量 |
| `X-Ide-Version-Type` | `stable` | 否 | 常量 |
| `X-Device-Type` | `macos` | 否（指纹） | 常量 |
| `X-OS-Version` | `macOS 15.7.4` | 否（指纹） | 常量 |
| `X-Device-Brand` | `Apple` | 否（指纹） | 常量 |
| `Request-Traffic-Type` | `prod` | 否 | 常量 |
| `X-Machine-Id` | `machine_id`（32 hex，登录后不变） | 风控身份 | 换账号时 |
| `X-Device-Id` | `device_id`（32 hex，每账号不同） | 风控身份 | 换账号时 |

**同一 token 设三处**（Authorization / X-Cloudide-Token / X-Ide-Token），**缺任一个都可能被拒**。
本表与参考实现 `reference/JeffHu0912_trae2api/internal/upstream/headers.go` 逐字一致。`[代码]`

##### `X-App-Id` 是「app config」绑定键（**关键**）

上游在鉴权后会**按 `X-App-Id` 查一条 app config 记录**；查不到就直接把对话打死：

```
HTTP 200
event:error | data:{"code":2001,"message":"failed to do chat: failed to get app config: record not found"}
event:done   | data:{"finish_reason":"stop"}
```

- **报错形态是「HTTP 200 + 流内 error 帧」**，不是 4xx → 网关按流内错误处理（502
  `failed to do chat: …`），**不会**触发换号/刷 token。`[实测]`
- AppID 取值必须是 **`6eefa01c-1036-4c7e-9ca5-d891f63bfcd8`**（`packages/core/channels/traecn/src/cred.ts:85`）；旧值
  `6eefa01a-…` 已被上游撤下 → 记录 not found。`[实测]`
  参考实现逐字一致（`autumnsentiment_Trae2api-cn/src/trae_client.py`、
  `reference/autumnsentiment_Trae2api-cn/src/raw_client.py`、
  `reference/JeffHu0912_trae2api/internal/upstream/constants.go`、
  `reference/connectedGraph_trae2api-web/internal/upstream/constants.go`、
  `reference/A-23187_trae-api/auth.js`）。`[参考]`
- Work 客户端的 AppID 是 **`931506`**（参考实现的 `work_client.go`），带它打对话同样
  `2001 app config: record not found`。`[实测]`
- **除 AppID 外，头族本身不是触发条件**：同一请求只换 AppID（`01a` → `01c`）、
  其余头保持不变，`function` 取 `solo_work_lite` / `solo_work_remote`、
  模型取 `glm-5.3-flash` / `deepseek-v4.1-flash` 均**实测通过**；把头族整体换成
  参考实现的 windows/`stable_cn`/`icube-ai` 组合（`01c`）同样通过。`[实测]`
  → 结论：判定 2001 时**先查 AppID**，不要怀疑设备指纹或 `function` 取值。
- 上游轮换 AppID 时本渠道会整体失效（对话 + Solo 目录同时报 2001），
  修法是改 `packages/core/channels/traecn/src/cred.ts:85` 的 `APP_ID` 一个常量。`[实测]`

#### 3.1.2 Remote 目录（21 个）

端点 `/api/remote/v1/models`。

= §3.1.1 的 **19 个**（18 固定 + 条件 `X-Uid`）+ `Origin` / `Referer` = **21 个**
（`Origin` / `Referer` 只在该端点发，对话不发 —— `packages/core/channels/traecn/src/upstream.ts:605-606`
的 `fetchRemoteModels()`）。

| 头 | 当前实现 | 参考实现 | 差异 |
|---|---|---|---|
| `Origin` | `https://www.trae.cn` | `https://solo.trae.cn` | **值不同**（参考：`reference/autumnsentiment_Trae2api-cn/src/trae_client.py`）`[参考]` |
| `Referer` | `https://www.trae.cn/` | `https://solo.trae.cn/` | 同上 |
| `X-Trae-Client-Type` | **不发** | `web`（work 模式 `lite`） | **缺**（参考：`trae_client.py`）`[参考]` |
| `X-Preferenced-Language` | **不发** | `zh-CN` | **缺**（参考：`trae_client.py`）`[参考]` |
| `x-user-region` | **不发** | `CN` | **缺**（参考：`trae_client.py`）`[参考]` |

> **本渠道不补这 3 个头、也不改 `Origin` 值** —— 当前实现实测能取到目录（§5.1），
> 差异是否必要**未验证**，见「已知边界」的待验证项。`[推断]`

#### 3.1.3 签到 / 额度（`api.trae.cn`，21 个）

| 头 | 值 |
|---|---|
| `Content-Type` | `application/json` |
| `Accept` / `Accept-Encoding` | `*/*` / gzip, deflate |
| `Accept-Language` | `zh-CN` |
| `User-Agent` | `VSCode 1.107.1 (TRAE SOLO CN)` |
| `Authorization` | `Cloud-IDE-JWT <access_token>` |
| `X-Market-Client-Id` | `VSCode 1.107.1` |
| `X-Market-User-Id` | `<派生 UUIDv4>` |
| `X-User-Region` | `CN` |
| `X-Device-Id` | `<派生 15 位数字>`（**签到专用**，与对话头的 32 hex 不同值） |
| `X-Lgw-Req-Sdk-Type` | `3` |
| `Package-Type` | `stable_cn` |
| `X-Lscbd-Aid` / `X-Lscbd-Platform` | `787976` / `windows` |
| `App-Version` | `0.1.52` |
| `X-Tt-Trace-Id` | `00-<32 位小写 hex>-01`（16 字节随机数的 hex，**不是 16 个 hex 字符**） |
| `Vscode-Sessionid` | `<派生 64 hex>` |
| `X-Request-Id` | `<uuidV4>` |
| `Sec-Fetch-Dest/Mode/Site` | `empty/no-cors/none` |

> **同名不同值**：签到头的 `X-Device-Id` 是**签到专用派生值**（`packages/core/channels/traecn/src/cred.ts:259-270` 的
> `deriveCheckinDeviceId`），对话头的 `X-Device-Id` 是**账号级 32 hex**。
> 参考实现同样把这两个场景分开（`trae_client.py` 的签到头与对话头是两处）。别「统一」。`[代码]`
>
> 参考实现的签到头**少得多**（autumn 5~7 个、jeff 5 个），本实现是更完整的
> trae-mate `device_map.rs` 对齐版，且**已实测**（§6.2）→ 不改。`[实测]`

#### 3.1.4 OAuth（3 + 1 个）

| 头 | 值 | 备注 |
|---|---|---|
| `Content-Type` | `application/json` | |
| `Accept` | `application/json` | |
| `User-Agent` | `Trae/0.1.52` | |
| `x-cloudide-token` | `<access_token>` | **仅 GetUserInfo**；用 `Authorization: Cloud-IDE-JWT` 会 401 |

### 3.2 请求体

上游侧为 `transformToSOLOBody`，本仓实现是 `buildChatBody`
（`packages/core/channels/traecn/src/upstream.ts:438-520`）。

1. `stream` **强制 true**
2. `function` = 该模型所属通道（缺省 `solo_work_lite`）
3. `model` 与 `config_name` **双字段都设为 config_name**；`__` 后缀（`__dev`/`__max`）去掉
4. `messages[].content` 字符串 → `[{type:"text",text:...}]`；已是数组则透传；
   内容为空（null / 空串 / 空数组）时**不带 `content` 键**（不塞空文本块）
5. assistant 的工具调用保持 **`tool_calls` 数组**形态，元素为
   `{id, type:"function", function_call:{name, arguments}}`；无 `function_call.name` 的调用被剔除。
   **不能**改写成单个 `function_call` 对象：上游按「前序消息带 `tool_calls`」校验工具结果，
   改写后客户端回传的 `role:'tool'` 消息会被直接拒收
   （`code=4027 Messages with role 'tool' must be a response to a preceding message with 'tool_calls'`）
   （[参考] `autumnsentiment_Trae2api-cn/src/raw_client.py` 的 `_traecode_tool_calls`）
6. `tools[].function.parameters` 对象 → **JSON 字符串**（SOLO 要求）
7. `tool_choice` 归一化：`"none"`/`{type:"none"}` → 删 `tool_choice` + 删 `tools`/`functions`；
  `auto`/`required` → 字符串；`{type:"function",function:{name}}` → 字符串 name
8. `max_tokens` 收敛到安全上限 **64000**（实测客户端索要 131072 会被上游打成 4xx）；
   入口先经共享层 `translateMaxCompletionTokens` 把新名 `max_completion_tokens` 换算过来
   （实测 ZCode 只发新名，值 384000 —— 不换算则上游侧 `max_tokens` 缺失）
9. `reasoning_effort` 原样透传
10. **消息序列归一化**（共享层 `openaiNormalize`，在 content 数组化之前对消息数组副本跑）：
    `dropEmptyAssistantMessages`（剔除「无正文且无 tool_calls」的空壳 assistant ——
    纯思考消息重放到本渠道会退化成 `{role,reasoning_content}`，上游 4001，
    实测见「使用与实测」2026-10-23）、`mergeAdjacentToolCalls` / `repackToolResultBlocks` /
    `cleanupOrphanToolCalls`（批次合并 / 结果紧跟 / 孤儿裁剪，4027 前置防线）

**Max 模式（1M 上下文）字段**（`packages/core/channels/traecn/src/upstream.ts:506-518`，仅远端 `display_config.max_mode === true` 的模型允许）：
`model_auto_selection:{strategy:'max',...}`、`model_selection_strategy:'max'`、`mode_type:1`、
`context_window_size:<maxContext>`、`prompt_max_tokens:936000`、`max_tokens:<__max 明细或 64000>`
只调大 `max_tokens` 无效，必须成套下发。

### 3.3 特殊约束

- 请求体**不存在** `query` 字段
- **本地无历史裁剪闸门**
-  **工具消息顺序硬约束**：`role:'tool'` 必须紧跟其 assistant `tool_calls`，
 中间插任何消息（含带图 user 消息）会被拒
 `code=4027 Messages with role 'tool' must be a response to a preceding message with 'tool_calls'`；
 坏报文会落进会话历史导致**永久无法对话**（参考实现的 `trae-adapter.ts`）
- 图片能力逐模型判定：Remote 目录的 `models[].multimodal`（顶层布尔，如
  `Doubao-Seed-2.1-Turbo` / `deepseek-v4.1-flash` / `kimi-k3` / `minimax-m3` 为 `true`；
  `glm-5.3*` 为 `false`）；同名模型出现在多个 function 组时任一组为 `true` 即算多模态。
  Solo 目录对应字段在 `display_config.multimodal`。
- 空响应（HTTP 200 但一个事件都没发）判为可重试的 TRANSPORT，同账号重试一次

---

## 4. 流式响应（自定义 SSE，非 OpenAI 标准）

### 4.1 事件类型

实现见 `packages/core/channels/traecn/src/upstream.ts:846-932`。

| event | data 字段 | 说明 |
|---|---|---|
| `metadata` / `timing_cost` / `extra_info` | 未消费 | 出现即算「上游已开工」 |
| `output` | `response`（正文**增量**）、`reasoning_content`（思考**增量**）、`tool_calls`（null 或数组） | 主要帧 |
| `token_usage` | `prompt_tokens`、`completion_tokens`、`reasoning_tokens`、`cache_read_input_tokens`、`cache_creation_input_tokens`（各带 `_total` 变体）、`cluster` | 用量。缓存字段**实测恒为 0**（2026-11-09，4 个模型 × 3 次请求，含 9235 token 相同前缀连发），`_total` 变体同样恒 0 —— 判为未填充的占位字段，**不映射**（映射会把「上游没给」变成假的 0%） |
| `notify_usage` | `billing_mode`、`cn_credits_remain_info.{ide_credits, work_credits}` | **通道余额**；不产出客户端帧，只落盘（见 §6.4） |
| `done` | `finish_reason` | **流结束标志** |
| `error` | `code`、`message` | 业务错误 |

- `tool_calls[]` 里 `function_call` → `function`，并清理 SOLO 专属字段 `namespace` / `partial_arguments`
- 帧格式：`event:<name>\n` + `data:<json>\n\n`，空行是事件分隔；`data:` 可跨行拼接；
 注释行（`:`）忽略（`packages/core/channels/traecn/src/upstream.ts:850-857`）
- 结束：`done` 事件（非 `[DONE]`）；转成 OpenAI 时最后发 `data: [DONE]\n\n`
- `notify_usage` 的载荷可能裹在 `data` / `usage` 下，解析时逐层找；
  事件名不认识但载荷带 `cn_credits_remain_info` 的也照样记。`[代码]`

### 4.2 错误码与换号

| 码 | 语义 / 分类 | 处置 |
|---|---|---|
| `1005` | Plan 权益不足 → `hard-plan`；`quotaSignal` 上报 `balance` | **账号进冷却**直到额度重置（报文带「将在 YYYY-MM-DD HH:MM:SS 重置」时按该时刻 +08:00 解析，否则次日本地 0 点）；**不计连败**。该账号冷却后，下次选路自然落到别的账号 |
| `4008` | 配额耗尽 → `quota-exceeded`（**判定必须先于 4011**）；同样上报 `balance` | 同 `1005` |
| `4011` | 频率超限 → `soft-rate`；`quotaSignal` 判据**不含它**，返回 `null` | **不冷却**：账号保持可用，请求换下一条候选 |
| `3004` | 限流（文案「exceeded the rate limit」）→ `soft-rate`，上报 `rate_limit` | **渠道级短冷却**（60s），让请求先落到别家 |
| `4001` | 模型不可调用（`param is invalid`）→ 4xx 兜底 `client` | 如实报错，不冷却 |
| `4027` | tool 消息顺序错误 → 同上 `client` | 直接失败 |
| `4023` | `the model is unknown`（不可调用通道） | 通道白名单已挡 |
| `3003` | `model service is unavailable`（`inline_chat`） | 同上 |
| `9074` | 签到人数过多（设备级限流） | **轮换签到设备代次**并抛 `CreditsError`；**渠道层没有 300s 冷却** |

**逐码的判定来源**（实现位置与判据细节）：

- `1005` / `4008` / `4011` 的分类在 `src/upstream.ts` 的 `classifyError`（`:247` / `:248` /
  `:252`）；额度信号在 `quotaSignal`（`:279` / `:280` / `:283`），只有 `4008` / `1005` /
  `3004` / HTTP 429 会上报，**`4011` 不在其中**
- 额度冷却的落点在共享层 `runtime/account-pool.ts` 的 `noteAccountQuotaExhausted`；
  重置时刻由 `src/upstream.ts` 的 `quotaResetAt` 从报文解析，认不出回落次日本地 0 点
- `3004` —— 包在 **HTTP 200** 的流内 `event:error` 帧里（无 HTTP 状态码，只能靠报文内容认）。
  账号级冷却挡不住它：生效凭据照样被使用、其他账号额度又让渠道保持高优先级，同一账号被
  反复重试（实测 2026-11-09：连续 70 次失败后 `cooldown_until=0`、4 个账号全 `health=ok`）。
  故走 `rate_limit` → 共享层做渠道级冷却（`http/chat/stream.ts` 的
  `coolAccountOnQuotaSignal`、`http/chat/attempt.ts`）
- `4001` —— 本仓没有专门分支：`classifyError` 里没有这一项，落点是 4xx 兜底的 `client`
  （`:258`）；版本准入见 `src/cred.ts:87`
- `4001` 的第二个触发面 —— **空壳 assistant 消息**（无正文且无 tool_calls）也回 4001，
  已由消息序列归一化挡在网关侧（§3.2 第 10 条，实测见「使用与实测」2026-10-23）
- `4027`：本仓**没有** `4027` 专门分支：同样落点是 4xx 兜底的 `client`（`classifyUpstreamError`）
- `4023` / `3003`：白名单逻辑在 `src/catalog.ts:24-40`（`channelWhitelist`）
- `9074`：`src/billing.ts:186-201` 的 `handleDeviceRateLimit`，它调用的
  `rotateCheckinGeneration` 定义在 `src/cred.ts:879`

**流内 `event:error`** 只被转成一个 error 帧（`code` 一律转字符串保真转发），
共享层原样写给客户端 —— 产出逻辑在 `src/upstream.ts:907-924`（`handleEvent` 的错误分支）。
本渠道**没有**「内部哨兵码」「换号上限 3 个账号」「限流标记回退时长 1 小时」这套机制 ——
账号切换是选路结果（冷却账号被跳过），也可以用 `mx acct traecn use <key>` 手动指定。

---

## 5. 模型目录

### 5.1 Remote 网页目录（当前主来源）

2026-10 实测。

**背景**：`batch_get_detail_param`（§5.2）的「全线 2001」**根因是 AppID 陈旧**
（§3.1.1），不是「账号无 SOLO 权益」—— AppID 用 `…01c…` 后同账号 22 个通道
**全部返回目录**（实测：`solo_work_lite` 47 条、`solo_agent_remote` 46 条、
`chat_v3` 58 条……）。`[实测]`
目录主源仍是 Remote（信息更全、模型更新），Solo 目录现可作补充源（上下文窗口 /
思考档位 / 倍率更细）。`[实测]`

```
GET {agentHost}/api/remote/v1/models?functions=solo_agent_remote%2Csolo_work_remote%2Csolo_design_remote&show_custom_model=true
Headers: 同对话头（buildHeaders）+ Origin/Referer: https://www.trae.cn/
→ HTTP 200 { data: { list: [ { function, models: [ { name, ... } ] } ] } }
```

- 三个组：`solo_agent_remote`（最全）、`solo_work_remote`、`solo_design_remote`
- 实测上游目录模型（2026-10-12，新登录账号）：`glm-5.3-flash`、`glm-5.3`、
  `glm-5.3-flashx`、`glm-5.2`、`deepseek-v4.1-flash`、`DeepSeek-V4-Flash-Official`、
  `DeepSeek-V4-Pro-Official`、`kimi-k3`、`kimi-k2.7-code`、`Doubao-Seed-*`、`mimo-v2.6-*`、`step-5-preview`
  （`glm-5.3-flash` 是否对外由统一注册表的 `expose` 决定，注册表已为 traecn 声明该模型，见 §8.2）
- **deepseek-v4.1-flash 供给实测（2026-11-14）**：目录条目 `contextWindow: 1000000` /
  倍率 x0.06；**最大输出上游不给**（`maxOutput: 0`，共享层兜底 65,536，见
  [MODEL-CATALOG.md](../../MODEL-CATALOG.md) §6）。缓存：原始响应带
  `cache_read_input_tokens` 等占位字段但恒为 0（判不映射），对话 usage 无缓存字段，
  命中率显示 `—`（口径见 [CACHE-HIT-RATE.md](../../CACHE-HIT-RATE.md) §5.3）。

- **glm-5.3-flash 供给实测（2026-11-14）**：目录条目 `contextWindow: 1000000` /
  倍率 x0.08；最大输出上游同样不给（兜底 65,536）。同目录的 `glm-5.3-flashx`
  （1M / x0.31）是同族另一型号，不进 glm-5.3-flash 池。
- 模型名大小写混排（`deepseek-v4.1-flash` 与 `DeepSeek-V4-Flash-Official` 并存）；
  池白名单在共享层做 case-insensitive 匹配
- **倍率在 `features`**（JSON 字符串，须二次 parse）：顶层 `consumption_rate`
  是**对象** `{enable:true, data:{rate:0.8}}`（不是裸数字），基础倍率取 `data.rate`；
  活动开启时（`activity_discount.enable`）优先取 `data.current.consumption_rate`
  的折后值（实测 subsidy 活动 0.4→0.2）。共享层据此产出 `PoolModelMeta.multiplier`
  （实测 20/20 模型全有倍率）
- **上下文窗口在 `context_window_tokens{dev,max}`**（实测三组都有该字段）：
  `dev` 是默认档（多在 200000 / 232768 / 256000），`max` 是 Max 档
  （多数型号 1000000，`mimo-v2.6-*` 是 981504，部分型号为 0 = 无该档）。
  **Remote 目录不下发输出上限**（只有 Solo 目录的 `model_detail_list` 有），
  故 `/v1/models` 的 `max_output_tokens` 按公开规格给（见 §5.5）。
- 三组的窗口档位**不一致**（同一型号三个值）⇒ 取**各组最大值**报能力上限；
  通道（`function`）仍取**先出现**的那组（改动会改变请求路由）。
  实测载荷的组序是 **`solo_design_remote` → `solo_work_remote` → `solo_agent_remote`**
  （`agent_remote` 排**最后**，不是最先 —— 代码里的旧注释写反了），
  故只取先出现那组会丢掉 `agent_remote` 的 1M 档

### 5.2 拉取（Solo 通道）

实现见 `packages/core/channels/traecn/src/upstream.ts:525-575`；AppID 修正后实测可用。

```
POST {agentHost}/api/ide/v1/batch_get_detail_param
Body:
 functions: [22 个通道，逐字]
   ui_builder_v2, solo_coder, chat_v3, solo_builder, builder_v3, builder,
   chat, inline_chat, git_ai, custom_agent_generation, utils, code_reviewer,
   code_review_summary, solo_agent, solo_agent_remote, solo_work_remote,
   solo_agent_lite, solo_work_lite, solo_design_lite, solo_design_remote,
   multimodal, system_diagnosis
 agent_type: ""
 current_config_info: { config_name: "", is_custom_model: false }
 mode_type: 0
 access_type: 0
 ab_force_vids: ""
 ab_autotest_advanced_mode: 0
 show_custom_model: true
```

响应 `{function_configs:[{function, config_info_list:[...]}]}`，每个 function 各自一套目录。

条目字段：

| 字段 | 形态 | 说明 |
| --- | --- | --- |
| `config_name` | string | 模型 id |
| `display_config` | `{display_name, is_custom_model, max_mode, multimodal, tool_response_multimodal}` | 展示名与能力位 |
| `context_window_tokens` | `{dev, max}` | 两档上下文窗口 |
| `model_detail_list` | `[{model_name, max_tokens}]` | `__dev` / `__max` 后缀区分 |
| `reasoning_effort_config` | `{default_level, options[], support_thinking}` | 思考档位 |
| `display_contact_config` | **JSON 字符串** | 内含 `consumption_rate` 与 `activity_discount` |
| `usage` / `config_switch` / `is_invisible_to_user` | — | 用量、开关、官方隐藏标志 |

缓存 TTL 30 秒、含空结果。

### 5.3 通道白名单机制

白名单（顺序即优先级，共 15 个，可用 `TRAE_CHANNELS` 覆盖整张表）：

```
solo_agent, solo_work_lite, solo_agent_remote, solo_work_remote, solo_agent_lite,
chat_v3, builder_v3, solo_coder, solo_design_lite, solo_design_remote,
git_ai, code_reviewer, code_review_summary, multimodal, system_diagnosis
```

它**同时是白名单与排序表**（`packages/core/channels/traecn/src/catalog.ts:299-333`）：不在表内的通道**整组丢弃**（连同其独有模型）。
同一模型被多个白名单通道列出时，按「空档位不得覆盖有档位」→「两侧都有档位时取更靠前者」→
其余「后覆盖前」合并。

**稳定被拒的通道**：`chat`（4023）、`builder`（4001）、`inline_chat`（3003）
**目录恒空**：`ui_builder_v2`、`solo_builder`、`custom_agent_generation`、`utils`

**硬过滤**：`usage !== 'chat_completion'` 剔除、`config_switch === false` 剔除、
`is_invisible_to_user === true` 剔除；`is_custom_model === true` 运行时过滤（实测 5/5 报 4001）。

### 5.4 兜底模型表（数据，不是代码）

读取实现见 `packages/core/channels/traecn/src/catalog.ts:133-151` 的 `seedEntries()`：
清单与 `hidden` 标记是**用户表** `<root>/channels/traecn/models.json` 的数据，渠道包根没有 `models.json`。
读取该表靠 `ensureChannelModels()`（`packages/core/gateway/src/runtime/channel-models.ts:257-267`），候选种子路径是随包快照与包根 `models.json`，两处都没有时该表可为空。
代码只补平台默认值（`DEFAULT_FUNCTION` 与各布尔/档位的初值）。

用户表的模型 id 清单（当前 32 条，`(hidden)` 为用户表里 `hidden: true` 的 4 条）：

```text
DeepSeek-V4-Flash-Official, Doubao-Seed-2.1-Pro, seed-code-pro-0430,
Doubao-Seed-2.1-Turbo, Doubao-Seed-2.0-Code, browser_use_subagent(hidden),
glm-5.2, glm-5-turbo, glm-5, DeepSeek-V4-Pro, DeepSeek-V4-Flash,
kimi-k3, kimi-k2.7-code, kimi-k2.6, minimax-m3, qwen-3.7-plus,
sagitta, aquila, custom_model_gemini, custom_model_placeholder,
custom_model_1M_text, custom_model_1M, custom_model_kimi, custom_model_claude,
custom_model_gpt-5, custom_model_no-fc, custom_model_deepseek_chat,
custom_model_deepseek_reasoner, custom_model_deepseek_v4,
explore_sub_agent_v13(hidden), explore_sub_agent_v2(hidden), summary(hidden)
```

兜底表只给**模型 id**：窗口 / 输出上限**不写估值**（上游没声明就是未声明）。
数值由 `modelSpec` 先从用户表取，取不到返回 `undefined`，不编造数字（见 §5.5）。

### 5.5 已知规格表（`modelSpec` 钩子）

`catalog.modelSpec(modelId)` 回答「上下文窗口 / 单次回复最大输出」
（契约见 [CONTRACT-TS.md](../../CONTRACT-TS.md) §5.4），
透出到 `GET /v1/models` 的 `context_window` / `max_output_tokens`。

**取值优先级：目录（上游声明）→ 规格表 → 网关兜底值**
（三层，见 [MODEL-SPECS.md](../../MODEL-SPECS.md) §0）：

1. **目录里的上游声明** —— 目录条目只写上游**真实声明**的值：
   - 上下文窗口：Remote 目录的 `context_window_tokens{dev,max}`（§5.1），
     取**两档的较大者**（能力上限）；
   - 输出上限：只有 Solo 目录的 `model_detail_list[].max_tokens`（§5.2）会声明；
     **Remote 目录根本不下发输出上限** ⇒ 绝大多数型号走第 2 层。
   - **只认远端目录**：内置兜底表（§5.4）里的数值不是上游声明。
2. **规格表**（本节）—— 上游没声明的字段按**公开规格**补。
3. 都没有 → 回落网关兜底值（200000 / 65536），不编造数字。

目录条目里只写上游声明（未声明 = 0），估值只留在**请求体**一侧
（Max 模式成套下发需要 `context_window_size`，见 §3.2）。

**实测的上下文窗口声明**（2026-10-20，Remote 目录）：

| 型号 | 声明的窗口 | 备注 |
|---|---|---|
| 同窗口的 13 个型号 | 1_000_000 | `solo_agent_remote` 组带 `max` 档（`dev` 档是 200000/256000） |
| `mimo-v2.6-flash` / `mimo-v2.6-pro` | 981_504 | `max` 档 981504 |
| `Doubao-Seed-2.1-Turbo` / `Doubao-Seed-Code` | 256_000 | 只有 `dev` 档（`max` = 0） |
| `kimi-k2.6` / `kimi-k2.7-code` | 200_000 | 只有 `dev` 档（`max` = 0） |

上述分组的型号清单：

- **同窗口的 13 个型号**：`glm-5.3`、`glm-5.3-flash`、`glm-5.3-flashx`、`glm-5.2`、`deepseek-v4.1-flash`、`DeepSeek-V4-*-Official`、`kimi-k3`、`minimax-m3(-1-flash)`、`step-5-preview`、`qwen3.8-max`、`qwen-3.7-plus`、`Doubao-Seed-2.1-Pro`、`Doubao-Seed-Evolving`

**规格表（键是归一后的规范模型名，`DeepSeek-V4-Flash-Official` → `deepseek-v4-flash`）**：

| 规范模型名 | contextWindow | maxOutputTokens | 来源 |
|---|---|---|---|
| `deepseek-v4-flash` | 1_048_576 | 393_216 | 公开规格 |
| `deepseek-v4-pro` | 1_048_576 | 393_216 | 公开规格 |
| `deepseek-v4.1-flash` | 1_048_576 | 393_216 | 公开规格 |
| `doubao-seed-2.1-pro` | 1_048_576 | 262_144 | 公开规格 |
| `doubao-seed-2.1-turbo` | 262_144 | 262_144 | 公开规格 |
| `doubao-seed-evolving` | 1_048_576 | 262_144 | 公开规格 |
| `glm-5` | 202_752 | 131_072 | 公开规格 |
| `glm-5.2` | 1_048_576 | 131_072 | 公开规格 |
| `glm-5.3` | 1_048_576 | 131_072 | 公开规格 |
| `glm-5.3-flash` | 1_048_576 | 131_072 | 公开规格 |
| `glm-5.3-flashx` | 1_048_576 | 131_072 | 公开规格 |
| `kimi-k2.6` | 262_144 | 32_768 | 公开规格 |
| `kimi-k2.7-code` | 262_144 | 32_768 | 公开规格 |
| `kimi-k3` | 1_048_576 | 1_048_576 | 公开规格 |
| `mimo-v2.6-flash` | 1_048_576 | 131_072 | 公开规格 |
| `mimo-v2.6-pro` | 1_048_576 | 131_072 | 公开规格 |
| `minimax-m3` | 1_048_576 | 131_072 | 公开规格 |
| `minimax-m3.1-flash` | 1_000_000 | 524_288 | 公开规格 |
| `qwen-3.7-plus` | 1_000_000 | 131_072 | 公开规格（本文写作 `qwen3.7-plus`） |
| `qwen3.8-max` | 1_000_000 | 131_072 | 公开规格 |
| `step-5-preview` | 1_048_576 | 65_536 | 公开规格 |

数值落点为**用户表** `<root>/channels/traecn/models.json`（读取见 §5.4 的 `seedEntries()` 与 `packages/core/channels/traecn/src/catalog.ts:103-122` 的 `modelSpec`）。
对外规格以统一注册表为准，见 [MODEL-CATALOG.md](../../MODEL-CATALOG.md)。

**留空（官方无公开规格 / 非公开型号）**：
`doubao-seed-code`（**该型号官方无公开输出规格**，方舟模型列表与价格页均无
该 id）、`doubao-seed-2.0-code`、`glm-5-turbo`、`seed-code-pro`、`sagitta`、
`aquila`、各 `custom_model_*`、各 `*_subagent` / `summary`（TRAE 内部子代理）。
一律不写数字，让 `/v1/models` 回落兜底值。

**`max_output_tokens` 是模型上限，不是本渠道的请求上限**：
本渠道请求体里的 `max_tokens` 仍收敛到 **64000**（实测索要 131072 会被上游打成 4xx，
见 §3.2）—— 公开规格可能比上游宽松，客户端应能降档重试。

---

## 6. 额度查询（签到）

全部走 `https://api.trae.cn`（**硬编码**，未用 `product.ugHost`）。

### 6.1 签到头（约 20 个）

实现见 `packages/core/channels/traecn/src/billing.ts:107-132`。

```
Content-Type: application/json
Accept: */*
Accept-Encoding: gzip, deflate
Accept-Language: zh-CN
User-Agent: VSCode 1.107.1 (TRAE SOLO CN)
Authorization: Cloud-IDE-JWT <token>
X-Market-Client-Id: VSCode 1.107.1
X-Market-User-Id: <派生 UUIDv4>
X-User-Region: CN
X-Device-Id: <派生 15 位数字>
X-Lgw-Req-Sdk-Type: 3
Package-Type: stable_cn
X-Lscbd-Aid: 787976
X-Lscbd-Platform: windows
App-Version: <product.ideVersion>
X-Tt-Trace-Id: 00-<32 位小写 hex>-01
Vscode-Sessionid: <派生 64 hex>
X-Request-Id: <uuidV4>
Sec-Fetch-Dest/Mode/Site: empty/no-cors/none
```

**设备身份确定性派生**（对齐 trae-mate 的 `device_map.rs`，实现见 `packages/core/channels/traecn/src/cred.ts:259-285`）：
只有签到设备号串接计数器，另两个是单次哈希：
- `deviceId15` salt=`devid`：`SHA256("devid:"+uid ++ counterBE32)` 取前 32 hex → 十进制前 15 位
- `marketUserId` salt=`market`：`SHA256("market:"+uid)` 前 32 hex 拼成 version 4 / RFC4122 的 UUID
- `sessionId` salt=`sess`：`SHA256("sess:"+uid)` 全 64 hex

每个账号稳定唯一，从而规避「每设备每天一次」配额。

### 6.2 三个端点

```
POST /trae/api/v2/ug/checkin_credits/status   body {} 
 → {code:0, checked_in, credits, enable, streak_days, total_credits}

POST /trae/api/v2/ug/checkin_credits/claim    body {}（不是 {"req_source":2}）
 → 成功响应仅 {"code":0,"message":"success"}，**不含积分数**，必须补查一次 status 拿 credits（实测 150）

POST /trae/api/v2/pay/ide_user_ent_usage      body {"require_usage": true, "req_source": 2}
 → user_entitlement_pack_list[]，每条取 entitlement_base_info.display_desc（包名）、
   entitlement_base_info.quota.credits_limit、usage.credits_amount、
   条目级 expire_time（**秒**级 Unix，×1000 才是毫秒）
   remaining = credits_limit - used
```

**每日签到发放额 = 100 积分**（实测 2026-11-07）：领一次后 `signin.claim()` 回报
`reward {amount:100, unit:"积分"}`，同刻账单 `remain` 2442.85 → 2542.85（+100），
且 `size` 2500 → 2600（上游新开一个 100 的权益包）。上游**没有**每日额度查询字段，
故 `billing.quotaPeriod()` 报这个实测常量；日界按本机自然日（跨天即恢复可签）。

**签到按账号独立**（`signin.perAccount: true`）：签到设备 id 由账号 uid 派生，
上游按「设备 + 账号」判当日是否已签 —— 池里每个账号都有自己的一份 100 积分。
共享层逐个账号带凭据调用 `claim({ credential })`，台账按账号记账（控制台账号详情读账号级
记录）；只对生效凭证领一次会让其余账号的当日额度白丢（2026-11-10 实测：4 个账号里只有
生效账号有额度、其余 remain 为 0，而卡片仍显示「已签到 +100」）。

### 6.3 错误分类

判据实现见 `packages/core/channels/traecn/src/upstream.ts:245-260` 的 `classifyError()`。

**本仓的分类实现是「子串包含 + 正则 + 状态码」三者串联**，
不是**参考实现**那种「标记数组」逐项比对：

`classifyError(status, body)`（`packages/core/channels/traecn/src/upstream.ts:245-260`，
先把报文转小写）：

| 顺序 | 判据 | 结果 |
|---|---|---|
| 1 | 报文**包含子串** `1005` | `hard-plan`（Plan 权益不足） |
| 2 | 报文**包含子串** `4008` | `quota-exceeded`（配额耗尽） |
| 3 | 报文**包含子串** `4011` | `soft-rate`（频率超限） |
| 4 | 状态码 401 / 403 | `session-dead` |
| 5 | 报文命中**正则** `/token invalid\|token 失效\|session\|unauthorized\|login/` | `session-dead` |
| 6 | 状态码 429 | `soft-rate` |
| 7 | 状态码 404 | `not-found` |
| 8 | 状态码 ≥ 500 | `server` |
| 9 | 状态码 ≥ 400 | `client` |
| 10 | 其余 | `none` |

- **配额只看 `4008`**：本仓**没有** `quota` / `exceeded the quota` 这类文案判据
  （那是**参考实现** `trae-errors.ts` 的标记数组口径）。
- **`4008` 必须先于 `4011`**：报文里两个码都有时按配额耗尽处理（顺序不可颠倒）。
- `session-dead` 的兜底措辞里含 `login` 子串 —— 报文出现 `login` 也会被判成会话失效。

**冷却秒数**：**渠道层没有冷却表**。
**对话链路上真正生效的冷却来自共享层**
`packages/core/gateway/src/pool/pool-usage.ts:398` 的 `noteFailure()`
（默认 `FAIL_COOLDOWN_MS = 60s`，`packages/core/gateway/src/pool/pool-usage.ts:33`）。


### 6.4 对话可用余额的口径

`ide_user_ent_usage` 返回的是**权益包列表**，含 work 专属包。
**「权益包剩余」≠「SOLO 通道能对话的余额」** —— 不分维度就会出现
「对话报 4008 配额耗尽、额度页却显示余额富余」。`[参考]`

当前实现的处理（`packages/core/channels/traecn/src/billing.ts:299-413` 的 `fetchCredits()`）：`[代码]`

| 项 | 口径 |
|---|---|
| `packages[]` | **全量**权益包（work 包也列出来，便于看明细） |
| `total` | 只统计**通用（SOLO）维度**：包带 `entitlement_base_info.available_endpoint === 0`；**上游没下发该字段时不瞎猜**，回落统计全部包（保持旧口径） |
| `total.remain` | 若对话流观测到过 `notify_usage`，用它的 `ide_credits`（**上游自己算的余额，权威**）；否则用 `size - used` 推导值 |
| `channel_credits` | 观测快照原样带出（`ide_credits` / `work_credits` / `observed_at`），仅 `mx bill --json` 可见 |

**边界情形**：上游下发了维度但**没有 0 维包**（该账号没有通用 IDE 权益）时，
若也没有对话流观测值，则回落旧口径统计全部包 —— 避免显示成 `0/0` 让人误判。`[代码]`

**对话流余额快照**：`notify_usage` 的观测值落在渠道层 `cache/usage.json`
（`{uid, ide_credits, work_credits, observed_at}`）。
余额**按账号归属** —— 快照 `uid` 与当前账号不符（换过号）就不采信。`[代码]`

> `available_endpoint` 的取值语义（`0` = 通用 IDE / `1` = work 专属）来自参考实现
> `reference/autumnsentiment_Trae2api-cn/src/trae_client.py`，**本仓库未复验**。`[参考]`
> 真机确认前，若该字段不存在则自动回落旧口径，不会显示错数。`[推断]`

---

## 7. 其他特殊机制与坑

### 7.1 传输与 AppID

- **AppID 是硬约束**：上游按 `X-App-Id` 查 app config 记录，查不到就 2001 把对话打死（详见 §3.1.1）。
- 传输选型见 §1.2（chat 走 SOLO 传输）与 §10.1（work / `chat_sessions` 未实现）。

### 7.2 设备指纹

- **machine_id 登录后从不轮换**：本仓 `machine_id` 登录时**一次生成**并落盘
  （`packages/core/channels/traecn/src/cred.ts:244` 的 `generateMachineId()`），
  之后只读不改 —— 缺失时补齐的分支也保持「同一账号恒定」
  （`packages/core/channels/traecn/src/cred.ts:809-822`），请求头恒发该值
  （`packages/core/channels/traecn/src/upstream.ts:220`）。`[代码]`
  `DSH_TRAE_ROTATE_MACHINE_ID=1`「每 4 次请求派生一代」是**参考实现**的开关与行为，
  **本仓没有这个环境变量、也不轮换 machine_id**。`[参考]`
- **签到设备轮换代次**：`deriveCheckinDeviceId` = `sha256(base#genN)` 前 32 hex；
 9074 是 **device_id 级**限流

### 7.3 模型目录与展示

- **思考档位**：`reasoning_effort_config.options` 是单值字符串（既展示名也是 wire 值）；
 默认档**采信上游 `default_level`**（实测上游会下发不在 options 里的 `default_level:'max'`，
 此时必须退到最强档，不能照抄）
- **展示名带倍率**：`名称 · x0.08` 或活动期 `名称 · x0.80→x0.08`；`rate===0` 显示「免费」；
 `display_contact_config` 必须二次 `JSON.parse`（它是字符串）
- `is_invisible_to_user`（官方隐藏）与「能否调用」是两个独立维度：
 `glm-5.1` 属「可调用但被官方隐藏」
### 7.4 昵称与空正文

- **模型昵称**：`ScreenName` 是按 uid 自动生成的默认名（`用户00000000000`），
 必须用 `NonPlainTextMobile`（脱敏手机号）优先、邮箱兜底
- **思考模型偶发「只有思考、没有正文」**（2026-10-20 实测）：上游 `event:output`
  帧里只有 `reasoning_content`、**没有** `response` → 网关侧 `content` 为空，
  但 HTTP 仍是 200、`finish_reason: stop`。抓原始 SSE 确认**上游就没发 content 帧**
  （不是翻译层丢帧）。实测 `deepseek-v4.1-flash` 7 次里 3 次如此，
  `glm-5.3-flash` 未见。**判「对话坏掉」前先看 HTTP 状态码**：200 + 空 content
  是模型行为，重发即可。`[实测]`

## 8. 使用与实测

### 8.1 登录方式

`mx login traecn` 走**浏览器授权 + 本地回调**：CLI 起 `127.0.0.1:18080`（被占用时回退随机端口）
回调服务器 → 打开 `{consoleHost}/authorization?…`（**`auth_callback_url` 参数名不能写错**）→
人工授权一次 → 回调直接回传 `refreshToken` 与 `userInfo` → `ExchangeToken` 换 access token →
`GetUserInfo` 补全账号信息 → 落盘。

**唯一登录路径与「其余路径为何不采纳」的判据见 §2.1**（设备码流 404、桌面 `storage.json` 解密、
手工粘贴凭据等一律不采纳）。

### 8.2 推荐模型

| 模型（池 id） | 结论 | 等级 |
| --- | --- | --- |
| `traecn/mimo-v2.6-flash` / `doubao-seed-code` | **本渠道倍率最低**（0.06）；不在统一注册表 `expose` 开放集合里，网关一律 400，仅渠道直连调试用 | `[实测]` |
| `traecn/deepseek-v4.1-flash` | 2026-10-20 AppID 修复后实测可用（非流式 / 流式均 200）；在册且默认开放，自动化测试走网关时选它 | `[实测]` |
| `traecn/kimi-k3` | 倍率 1.83 —— **禁用于自动化测试** | `[实测]` |

**对外暴露范围**：由统一模型注册表和顶层 `expose` 开关决定，本渠道不另设范围（机制见 [POOL-ARCHITECTURE.md](../../POOL-ARCHITECTURE.md) §2）。
注册表为 traecn 声明了 16 个模型（`packages/core/gateway/models.json:31` 的 `glm-5.3-flash` 等），随包默认 `expose` 只有 `deepseek-v4.1-flash`（`packages/core/gateway/models.json:3`）。
其余在册模型默认未开放，可在设置 → 模型 或 `mx model expose <模型名>` 打开，不在开放集合里的名字一律 400。
`catalog.exposedIds()` 仍按共享层 `hiddenModelIds()` 并集读用户表与随包快照过滤 `hidden` 条目（`packages/core/channels/traecn/src/catalog.ts:584-598`，快照读不到时返回空集）。

### 8.3 已知限制

- **没有倍率 0 的模型**：最低 0.06；测试须选这一档。
- **AppID 是硬约束**：上游按 `X-App-Id` 查 app config 记录，查不到就 2001 把对话打死
  （HTTP 200 + 流内 `event:error`）。上游轮换 AppID 时本渠道会**整体失效**，
  修法是改 `packages/core/channels/traecn/src/cred.ts:85` 的 `APP_ID` 一个常量（§3.1.1）。
- **SOLO 传输的 assistant 工具调用必须保持 `tool_calls` 数组**（`{id, type, function_call}`）：
  改写成单个 `function_call` 对象后，客户端回传的 `role:'tool'` 消息会被上游拒收
  （`code=4027`，见 §3.2 第 5 条）。
- **工具消息顺序是硬约束**：`role:'tool'` 必须紧跟其 assistant `tool_calls`，
  中间插任何消息都会 400，且坏报文会落进会话历史导致**永久无法对话**（§3.3）。
- **偶发「HTTP 200 但 `content` 为空、只有 `reasoning_content`」**：那是**上游模型行为**
  （原始 SSE 里就没有 content 帧），不是翻译丢帧 —— 判「对话坏掉」前先看 HTTP 状态码（§7）。
- **模型 id 大小写混排**（`deepseek-v4.1-flash` 与 `DeepSeek-V4-Flash-Official` 并存），
  池白名单在共享层做 case-insensitive 匹配（§5.1）。

### 8.4 环境变量

| 变量 | 作用 |
| --- | --- |
| `TRAE_OAUTH_HOST` | 覆盖上游 OAuth host（离线自检用） |
| `TRAE_UG_HOST` | 覆盖签到 host（离线自检用） |
| `TRAE_MODELS_FILE` | 模型表文件注入：作为候选路径的第一位（缺失再回落 cwd / 包内 / 随包快照） |
| `TRAECN_LOGIN_PORT` | 登录回调监听端口（默认 `18080`） |
| `TRAECN_LOGIN_HOST` | 登录回调绑定地址（默认 `127.0.0.1`；容器部署设 `0.0.0.0`） |
| `TRAECN_PUBLIC_HOST` | 授权 URL 里的回调主机（默认同 `TRAECN_LOGIN_HOST`） |

容器部署的登录：

1. 容器跑 `--addr 0.0.0.0:4412`，并发布回调端口（`-p 18080:18080`）；
2. 设 `TRAECN_LOGIN_HOST=0.0.0.0`，`TRAECN_PUBLIC_HOST=127.0.0.1`；
3. 两个必须同时给：`0.0.0.0` 不能写进授权 URL（浏览器跳不过去），缺 `TRAECN_PUBLIC_HOST` 时 `login()` 直接报错而不是等到超时。

`TRAECN_PUBLIC_HOST` 只能填 `127.0.0.1`：授权页对 `auth_callback_url` 做整条 URL 精确匹配
（实测 2026-12-05，见 §9.2），宿主机 IP / 域名一律让授权页进「登录失败 / 网络错误」。
容器场景要走通，浏览器与容器必须在同一台机器上（回调端口发布到宿主机回环即可）；
跨机登录请改用粘贴通道 —— 但那同样受精确匹配约束，地址栏里拿到的回调 URL 必须逐字是
`http://127.0.0.1:<port>/authorize`。

绑非回环后回调地址对本网段可见，防护有三层：

- 回调必须带 `loginTraceID` 且等于本次登录派生的 trace（`machineId+deviceId` 末 16 位），
  对不上一律 404；
- 登录结束立即 `close()`，端口只在等待授权的那几分钟开放；
- 状态提示会显式标注「回调地址对本网段可见」。

仍应只在可信网络启用 —— token 走明文 HTTP，同网段可嗅探。

浏览器打不到回调端口时还有第二条路：把地址栏里整条回调 URL 粘回控制台 / 终端，`pasteCode`
通道会解析出同样的 token（同样校验 host 与 trace）。

### 8.5 怎么测这个渠道

端到端由 Agent 直连 `http://127.0.0.1:4412/v1` 跑真实会话（验收判据见 [LOGGING.md §10.9](../../LOGGING.md)）：

```bash
mx login traecn           # 登录入池（浏览器授权 + 本地回调，规格见 §2.1 / §2.1.2）
mx status traecn          # 状态与凭据
mx model traecn --refresh # 目录刷新
mx bill traecn            # 额度与倍率（测试后核对是否扣费）
```

### 8.6 端到端测试覆盖

登录入池 / `mx model traecn --refresh` / 最小对话 / 工具调用往返 / 流式 SSE。

### 8.7 2026-10-20 端到端实测

故障请求原样复现（`POST http://127.0.0.1:4412/v1/chat/completions`，
`{"model":"traecn/deepseek-v4.1-flash","messages":[{"role":"user","content":"只回两个字：收到"}],"stream":false,"max_tokens":64}`）：

| 场景 | 结果 |
|---|---|
| 非流式 | HTTP **200**，正文 `收到`，`reasoning_content` 正常，`usage` 35/16/51 |
| 流式 | HTTP **200**，34 帧增量 SSE，`finish_reason: stop` + `[DONE]` |
| `traecn/glm-5.3-flash` | HTTP **200**，正文 `收到` |

复测中偶见「HTTP 200 但 `content` 为空、只有 `reasoning_content`」——那是**上游模型
行为**（原始 SSE 里就没有 content 帧），不是翻译丢帧，见 §7.4。`[实测]`

同时实测：AppID 改正后 `batch_get_detail_param`（Solo 目录）22 个通道**全部**返回
目录，即「目录也随 AppID 一起恢复」。`[实测]`

排查路径（供后续复现）：先看流内错误码 2001 → 比对 `X-App-Id` → 再看头族 / `function` /
模型名。**只换 AppID 即可复现「通 / 不通」的差异**（其余变量逐一固定）。

另跑一次 `traecn/deepseek-v4.1-flash`：冒烟通过
（access 日志 `status: 200`、`stream: true`），与上表一致。`[实测]`

### 8.8 2026-10-23 端到端实测（4001 空壳 assistant）

ZCode 会话（session `d2b4c141`，30 次请求）调 `traecn/deepseek-v4.1-flash`：
**前 27 次成功（msgs 6→78），随后连续 3 次** `4001 We're sorry, the param is invalid`
（msgs 82/83/84）。全程参数不变（`max_completion_tokens: 384000` / `reasoning_effort: max` /
`tools: 9`），排除参数问题。`[实测]`

根因（证据链）：

1. 成功（msgs=78）与失败（msgs=82）请求**前 78 条消息逐字节相同**；新增 4 条中，
   第 80 条是 `content: ""` + 4266 字符 `reasoning_content` + 无 `tool_calls` 的 assistant
   —— 来源是 §7.4 记录的「HTTP 200 但 content 为空」模型行为 + 用户中途插话（`preempts
   active turn`），客户端把纯思考 assistant 存进了历史。
2. `toContentBlocks("")` 返回空数组后 `delete out["content"]`（§3.2 第 4 条规则），
   该消息发到上游时只剩 `{role,reasoning_content}` —— 全 82 条里唯一空壳。
   该规则对**纯工具调用消息**是对的（有 `tool_calls` 撑着），对空壳 assistant 不成立。
3. 反证：27 次成功请求空壳数全 0，3 次失败请求空壳数全 1，零例外
   （本地跑 `buildChatBody` 统计）。
4. 网关侧 3 次失败均 `status: 200` / `outcome: success` / `upstreamMs` 505/285/585ms
   —— 上游 HTTP 200 + 流内 `event:error`（4001），网关按既有路径原样转发。

修复：共享层新增 `dropEmptyAssistantMessages()`（剔除空壳 assistant，§3.2 第 10 条），
本渠道 `buildChatBody` 接入消息归一化管线；并接入 `translateMaxCompletionTokens`
（把 `max_completion_tokens` 换算成上游侧的 `max_tokens`）。
真机重放该失败请求验证通过。`[实测]`

---

## 9. 参考实现

### 9.1 2026-11-20 生态对齐
- **10101 客户端归属重试**：refresh token 与 client_id 归属由 OAuth client 强制（旧端点同样
  生效）；`10101 not matched to the client` 时自动换 SOLO 线 `en1oxy7wnw8j9n` 重试一次
  （dingminhua 四版本矩阵；401/403/2xx-无 token 三种形态都先读 body 再定）。
- **风险登记（未改实现）**：续期契约已迁 `/trae/api/v3/oauth/ExchangeToken` + DeviceInfo +
  DeviceProof（P-256 设备签名）；旧端点签出的 JWT 不带设备绑定、签到恒回 9074（magpie 引
  yetone/magpie#808 并排实测）。本仓仍走旧端点，靠自造 15 位设备号过签到——上游一旦对
  消费网关强制设备绑定，续期与签到同时失效，需按新契约重做真机验证。
- **PKCE 新登录（22 参数 + code_challenge）双轨并存，两条端点都活着**（2026-11-23 实测）：
  - 新协议：`POST https://api.trae.cn/trae/api/v3/oauth/ExchangeToken`，body 为
    `{ClientID, AuthCode, CodeVerifier, DeviceInfo, IDEVersion}`；假参数返回 400
    `10101 无效参数`（缺 DeviceInfo）。
  - 旧协议：`POST https://api.trae.com.cn/cloudide/api/v3/trae/oauth/ExchangeToken`，
    body 为 `{ClientID, RefreshToken, ClientSecret, UserID}`；假参数返回 401
    `20101 refresh token is invalid`。
  - 授权页对 `code_challenge` / `code_challenge_method=S256` **原样接受**（实测 200 并回显），
    与「PKCE 不可用」的旧说法不冲突——那说的是设备码流 `oauth/Authorize`（404），不是 web 授权页。
  - 新协议要求**登录时生成 EC P-256 设备密钥对并整份保存**，续期用同一把私钥签
    DeviceProof；只存 token 不存私钥，token 一过期凭据即废。本仓目前没有这条链路。
  - **旧端点下线有自动提示**：续期拿到 404/405 或非 JSON 响应（网关 HTML 页）时，
    日志打一条 `traecn ExchangeToken returned HTTP <code> on the legacy endpoint`，
    并指向本节。判据只在「换线重试也失败」之后生效，凭据失效（401/403 + `20101`）
    不触发，避免误报。同进程只打一次。
- UG 签到设备号口径：16 位被拒、15 位收（magpie #709 三账号实测）——维持本仓 15 位派生。

clone 到 `reference/` 的学习材料（不入库）；结论进本文件。

| 仓库 | 用途 |
| --- | --- |
| [JeffHu0912/trae2api](https://github.com/JeffHu0912/trae2api) | 协议规格参照（该仓库内的 `docs/work-wire-protocol-spec.md`、`docs/work-crypto-algorithm.md`）；**AppID 常量来源**：`internal/upstream/constants.go`、`internal/upstream/work_client.go`；**容器部署登录**：`internal/server/login.go` 起第二个 `http.Server` 绑 `":"+port`（全接口）收 `/authorize`，配 `ports: 18080:18080`；`login.sh` 另提供「不监听、粘贴地址栏」的脚本路径 |
| [autumnsentiment/Trae2api-cn](https://github.com/autumnsentiment/Trae2api-cn) | 国内版实现参照；**AppID 常量来源**：`src/trae_client.py`、`src/raw_client.py`；Remote（chat_sessions）传输与公共预设口径：`src/trae_remote_client.py`、`src/main.py`；**宿主机授权助手**：`web_login.py` 在宿主机监听 8765，解析后 `POST /api/web-auth` 把凭据交给容器 |
| [connectedGraph/trae2api-web](https://github.com/connectedGraph/trae2api-web) | Web 端协议参照（该仓库内的 `docs/RESEARCH.md`）；**AppID 常量来源**：`internal/upstream/constants.go`；与 JeffHu0912 同构 |
| [XCool-603/trae2api](https://github.com/XCool-603/trae2api) | **新 PKCE 登录契约的唯一完整实现**：`internal/traectl/oauth.go` 的 PKCE 配对（`base64.RawURLEncoding`，标准 base64 会被拒）、EC P-256 设备密钥对、`/trae/api/v3/oauth/ExchangeToken` + DeviceProof 续期 |
| [A-23187/trae-api](https://github.com/A-23187/trae-api) | 最小实现样本；**AppID 常量来源**：`auth.js` |

> 四份参考实现**逐字一致**地使用 `X-App-Id: 6eefa01c-1036-4c7e-9ca5-d891f63bfcd8`
> —— 与本渠道取值一致。四份均为 **MIT** 许可，
> 本渠道只借鉴**协议知识**（端点 / 头 / 常量），未复制其代码。`[参考]`


### 9.2 2026-12-05 授权页回调地址精确匹配

`auth_callback_url` 被上游做**整条 URL 精确匹配**。在已登录 `trae.cn` 的 Chrome 里逐组替换
单个变量渲染授权页，结果如下（其余参数保持不变）：

| 回调地址 | 授权页 |
| --- | --- |
| `http://127.0.0.1:18081/authorize` | 正常（「欢迎回来 / 登录并打开 TraeWork」） |
| `http://127.0.0.1:18080/authorize` | 正常 |
| `http://127.0.0.1:18081/authorize/<32hex>` | **登录失败 / 网络错误** |
| `http://127.0.0.1:18081/authorize?nonce=<32hex>` | **登录失败 / 网络错误** |
| `http://127.0.0.1:18081/authorize?`（空 query） | **登录失败 / 网络错误** |
| `http://localhost:18081/authorize` | **登录失败 / 网络错误** |

结论：scheme 必须 `http`、host 必须字面 `127.0.0.1`、path 必须正好 `/authorize`、不能带
query；端口不受限。页面报错文案「登录失败 / 网络错误，请刷新页面重试」是通用兜底
（来自 `errorMessageConfig`），与网络无关；此时 `CheckLogin` / `GetUserInfo` /
`GetUserToken` 均返回 200 且数据正常。

九家反代实现的回调地址全部是精确 `/authorize`（`let233/trae2api-panel`、
`autumnsentiment/Trae2api-cn`、`JeffHu0912/trae2api`、`connectedGraph/trae2api-web`、
`shuishuipingan/trae2api-hub`、`XCool-603/trae2api` 等），与本结论一致。
`[实测]`

本次同时核实：参数集新旧两代都能渲染成功（`auth_from=solo` 显示「登录并打开 TraeWork」、
`auth_from=trae` 显示「登录并打开 TRAE」），`plugin_version` / `x_app_version` 的取值随客户端
版本漂移、不是判据。`hide_saas_login` 有无都能渲染。

## 10. 已知边界

本节记录**参考实现有、当前实现没有**的能力，以及**待真机验证**的事项。
完整对照分析见 §10.1 下表。

### 10.1 本渠道不做的（附理由）

| 项 | 理由 |
|---|---|
| TraeCode 原生 raw `llm_raw_chat` | 主参照已把它从公共预设移除（只作内部诊断）；参考实现自述该路径需**企业版 app config/PAT**，个人账号固定 2001（参考实现的 `README.md`、`release-v1.0.2.md`）。`[参考]` |
| 多账号池 | **属共享层**（`packages/core/gateway/src/pool/`）；渠道层只负责「拿到一个可用账号」。渠道侧待定的只有「一账号一文件」的落点形状。 |
| 额度双口径（`req_source=1` / `2`）与账户级对账 / 投影 | 共享层账本与自动签到已有对账机制；渠道侧先只做「维度 + 对话流实测余额」。 |
| 思考档位白名单归一化 | 目录已解析出 `efforts`，但裁剪策略要与上游档位集对齐，需真机确认哪些档位被上游接受。 |
| `max_completion_tokens` 钳位 | 归一化层职责。 |
| 模型别名映射 | 本仓库对外模型 id 是 `<cid>/<规范模型名>`，别名表属可选便利。 |
| 多模态图片块构造与校验 | 需真机确认上游接受的图片块形状。 |
| 签到 9074 退避重试 | 退避策略属共享层 auto-signin；渠道侧只做「轮换设备代次 + 如实报错」。 |
| 签到 `device_id` 位数分歧（15 vs 16） | 见 §10.3 的 V4，先不动。 |
| 老 IDE 端点族（`/api/ide/v1/chat`、`create_agent_task` 等） | 参考实现里也已降级为兼容 / 诊断用途。 |
| Anthropic / Responses 协议适配 | **属共享层**归一化管线。 |
| 定时自动签到 | **属共享层** auto-signin。 |
| Web 面板 | **属共享层** `packages/ui/`。 |
| 账号导入导出 | **属共享层**账号池。 |
| 本地 WorkBridge（`ai-agent` IPC） | 需要本机装 Trae 桌面端，服务端不可用。 |
| OAuth 设备码流 | 主参照自述端点 404，不可用（§2.1）。 |
| 桌面 `storage.json` 解密 | 违反渠道包 7 文件 / 零第三方依赖契约（§2.1）。 |

**work / `chat_sessions` 传输改造**：**本网关契约是「一次上游请求 → 一条流」**（`chatUrl()` 收 POST、响应体直接喂翻译器），而 chat_sessions 是两段式（POST 建会话 → GET 拉事件流）→ 需要共享层支持两步，**属共享层改造**。SOLO 传输单次 POST 直出 SSE 且实测可用，故本渠道不做。**端点常量已登记**（§1.2）。


### 10.2 参考实现有、当前实现没有（14 条）

按优先级排序。括号内是参考实现的证据位置（`reference/` 下）。

1. **`GetUserInfo` 账号信息补全**（高）—— **已实现**：`packages/core/channels/traecn/src/cred.ts` 的 `fetchUserInfo()`，
   登录后调一次补全 `uid` / `nickname` / `phone` / `email` / `enterprise_id`。
   参考：`autumnsentiment_Trae2api-cn/src/trae_client.py`、
   `JeffHu0912_trae2api/login.sh`。
2. **work / `chat_sessions` 传输**（高）—— 见 §10.1。
   参考：`autumnsentiment_Trae2api-cn/src/trae_remote_client.py`。
3. **TraeCode raw 传输 + raw→legacy 回落**（中）——
   参考：`autumnsentiment_Trae2api-cn/src/raw_client.py`、
   `autumnsentiment_Trae2api-cn/src/main.py`。
4. **多账号池与账号轮询**（中，主体属共享层）——
   参考：`autumnsentiment_Trae2api-cn/src/auth.py`；
   `JeffHu0912_trae2api/internal/pool/pool.go`。
5. **对话流 `notify_usage` → 通道真余额**（中）—— **已实现**：翻译器解析
   `event:notify_usage` 的 `cn_credits_remain_info`，落盘到 `cache/usage.json`；
   `mx bill` 的 `total.remain` 用它（权威值），并在 `channel_credits` 字段带出观测时刻。
   参考（结论出处，非代码）：`JeffHu0912_trae2api/docs/RESEARCH.md`。
6. **额度双口径 + 账户级对账 / 投影**（中）—— 见 §10.1。
   参考：`autumnsentiment_Trae2api-cn/src/trae_client.py`、
   `autumnsentiment_Trae2api-cn/src/auth.py`。
7. **单通道模型目录 `get_detail_param`**（中）—— 参考：`JeffHu0912_trae2api/internal/upstream/client.go`、
   `autumnsentiment_Trae2api-cn/src/trae_client.py`。
8. **思考档位白名单归一化**（低）—— 参考：`autumnsentiment_Trae2api-cn/src/reasoning_effort.py`。
9. **`max_completion_tokens` 钳位**（低）—— 参考：`autumnsentiment_Trae2api-cn/src/model_limits.py`。
10. **模型别名映射**（低）—— 参考：`autumnsentiment_Trae2api-cn/src/trae_client.py`。
11. **多模态图片块构造与校验**（低）—— 参考：`autumnsentiment_Trae2api-cn/src/images.py`、
    `autumnsentiment_Trae2api-cn/src/trae_client.py`。
12. **签到 9074 退避重试**（低）—— 参考：`autumnsentiment_Trae2api-cn/src/main.py`、
    `autumnsentiment_Trae2api-cn/src/trae_client.py`。
13. **签到 `device_id` 形态分歧**（低）—— 参考用 **16 位**（`trae_client.py`、
    `JeffHu0912_trae2api/internal/auth/deviceid.go`），当前实现用 **15 位**
    （`packages/core/channels/traecn/src/cred.ts:259-270` 的 `deriveCheckinDeviceId`）；对话头另用 32 hex 账号级 device_id。
14. **老 IDE 端点族**（低）—— 参考：`autumnsentiment_Trae2api-cn/src/trae_client.py`、
    `JeffHu0912_trae2api/internal/upstream/work_client.go`。

### 10.3 待真机验证

| # | 待验证 | 需真机的原因 | 怎么验 |
|---|---|---|---|
| V2 | 切到 `chat_sessions` 后账号绑定 / 事件流是否稳定 | Remote 传输本身已实测可用（建会话 200 + 事件流 200 + 正常作答），但**网关契约是一次上游请求一条流**，两段式需共享层支持 | 若实施缺口 2，需共享层配合两段式，再比首 token 延迟与事件类型 |
| V3 | Remote 目录的 `Origin` / `Referer` / `User-Agent` 该用哪一套 | 参考用 `solo.trae.cn` + Chrome UA，当前用 `www.trae.cn` + `Trae/0.1.52`，且**实测能通** | 单变量 A/B：同一次请求只换 `Origin`，各拉一次比对条数 |
| V4 | 签到 `device_id` 要 15 位还是 16 位、纯数字还是 hex | 当前 15 位 vs 参考 16 位；jeff 自述真实注册号是 16 位纯数字 | 真账号触发一次**自动签到**（网关启动时跑，见 `packages/core/gateway/src/auth/auto-signin.ts`；结果看 `mx status traecn` 的签到摘要，CLI **没有** `signin` 动词）；**一天只试一次**，避免触发 9074 |
| V5 | 两条传输的对话流各自是否下发 `notify_usage`、能否拿到 `ide_credits` | 解析器两条传输共用（`src/upstream.ts` 的 `handleEvent`），但参考只给了结论（RESEARCH.md），本仓无抓包；2026-10-20 的一次 SOLO 实测未见该事件，**未排除偶发** | 各抓一次真实对话的原始 SSE（`TRAECN_DEBUG_DUMP`）；取不到值时 `mx bill` 的通道余额只能回落权益包口径（§6.4） |
| V6 | `ide_user_ent_usage` 的 `req_source=1` 是否返回不同数据 | 参考分两口径，当前只用 `req_source: 2` | 同账号各打一次，比对 `user_entitlement_pack_list` |
| V7 | Remote 目录是否需要 `X-Trae-Client-Type` / `X-Preferenced-Language` / `x-user-region` | 参考发、当前不发且实测 200 | 单变量：加 / 不加各拉一次，比对返回条数 |
| V8 | `chat_sessions` 建会话时 `mode` 与 `agent_type` 的正确组合 | 参考两处口径不同（`trae_remote_client.py` vs `main.py`） | 若实施缺口 2，需按 `agent_type` 分组逐一验证 |
| V10 | 上游下次轮换 AppID 时如何快速发现 | AppID 失效表现为「HTTP 200 + 流内 2001」，网关按 502 上报，易误判为上游抖动 | 见到 2001 `app config: record not found` → 先比对 `packages/core/channels/traecn/src/cred.ts` 的 `APP_ID` 与参考实现（`trae_client.py` / `constants.go` / `auth.js`） |
本渠道只借鉴**协议知识**（端点 / 头 / 常量），未复制其代码。`[参考]`
