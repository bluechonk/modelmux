# Raccoon 协议规格（商汤小浣熊）

实现见 `packages/core/channels/raccoon/src/`。本仓不实现的登录路径（短信 / 阿里云验证码）
其协议形态与判据见 §2.3。

---

## 目录

1. [端点与常量](#1-端点与常量) —— 五个前缀、端点清单、基址解析、关键常量
2. [认证](#2-认证) —— 头清单、凭据字段、唯一登录路径、未采纳路径、续期、用户信息
3. [对话请求](#3-对话请求) —— 请求体、必需头、思考控制、特殊约束
4. [流式响应](#4-流式响应标准-openai-兼容)
5. [模型目录](#5-模型目录) —— 拉取、响应字段、图片能力、展示名、目录来源、缓存、规格
6. [额度查询](#6-额度查询) —— 三个来源、每日积分领取状态、余额、登录奖励、业务信封
7. [特殊机制](#7-特殊机制)
8. [使用与实测](#8-使用与实测) —— 登录差异、推荐模型、限制与坑、怎么测
9. [参考实现](#9-参考实现)
10. [已知边界](#10-已知边界) —— 功能缺口、待真机验证

## 1. 端点与常量

### 1.1 端点清单

API 基址 `https://xiaohuanxiong.com`，五个前缀：

```
RACCOON_AUTH_PREFIX    = '/api/web/auth/v1'
RACCOON_LLM_PREFIX     = '/api/web/llm/v2'
RACCOON_POINTS_PREFIX  = '/api/web/points/v1'
RACCOON_DESKTOP_PREFIX = '/api/web/desktop/v1'
RACCOON_OFFICE_PREFIX  = '/api/web/office/v3'      # 每日积分领取状态挂在这里
```

| 用途 | 方法 | 认证 |
|---|---|---|
| 授权页（网页登录第一步；**desktop 兼容模式**，本渠道主用本地回调模式见 §2.4） | GET | 无 |
| 授权码换凭证（网页登录第二步） | POST | 无 |
| 续期 | POST | 无（body 带 refresh_token） |
| 用户信息 | GET | Bearer |
| 对话 | POST | Bearer |
| 模型目录 | GET | Bearer |
| 积分余额 | GET | Bearer |
| 账单（查奖励是否已领 / 今日入账） | GET | Bearer |
| 登录奖励（一次性） | POST | Bearer + `X-Client-Platform`（本仓只导出备用，不调用） |
| 每日积分领取状态（`daily_point_claim`） | GET | Bearer + `X-Client-Platform` |

**续期的桌面端备份前缀**：`/api/electron/auth/v1/refresh` `[参考]`
（`reference/raccoon2api/README.md:86-91` 记录 web 面与 electron 面等价）
—— **本仓未实测**，只作记录；实际续期一律走 web 面 `/api/web/auth/v1/refresh`。

### 1.2 chat / 模型请求的确切 URL

| 用途 | 方法 | 端点路径 | 必需 query | 来源 |
|---|---|---|---|---|
| 对话 | POST | `/api/web/llm/v2/chat/completions` | **无** | `src/upstream.ts` 的 `CHAT_PATH` + `chatUrl()` |
| 模型目录 | GET | `/api/web/llm/v2/model_catalog` | **无** | `src/upstream.ts` 的 `MODEL_CATALOG_PATH` + `modelsUrl()` |

两条端点在四份来源里**完全一致**（无 query、无路径变体）`[参考]`：
`reference/agent2api/.../providers/raccoon/mod.rs:78`（`DEFAULT_LLM_BASE_URL`）与 `:129`、
`reference/xiaohuanxiong2api/src/internal/upstream/client.go:98`、
`reference/xiaohuanxiong2api/src/internal/upstream/catalog.go:48`、
`reference/raccoon2api/README.md:13` / `:26` / `:27`。

**基址解析（唯一真源，`src/upstream.ts` 的 `channelBaseUrl()`）**：
优先级自上而下 —— ① 调用方显式指定的基址（取值等于默认值时视为未指定）→
② 环境变量 `RACCOON_API_BASE_URL` → ③ 磁盘上游描述符 `upstream.json` 的 `baseUrl` →
④ `https://xiaohuanxiong.com`。**鉴权域与推理域必须用同一个基址**
（若鉴权域只认环境变量、推理域只读磁盘描述符 ⇒ 设了环境变量会出现
「登录在镜像、对话在官方」，镜像签发的 token 被官方拒 401）。

**关键常量**：
- 业务请求超时 `HTTP_TIMEOUT_MS = 60_000`
- 登录轮询窗口 `LOGIN_TIMEOUT_MS = 5 * 60 * 1000`（等待用户完成网页登录）
- access_token 寿命约 3 小时（JWT `exp - nbf = 10805s`），到期靠 401/403 触发续期
- 授权页参数：本地回调模式 `appname='办公小浣熊客户端' + redirect=http://127.0.0.1:<port>/callback`
  （不带 `login_source`）；兼容 desktop 模式 `login_source='desktop'`
- 回调：本地 `http://127.0.0.1:<port>/callback?authorization_code=…&state=…`（主路径）；
  `office-raccoon://auth/callback?code=…&state=…`（桌面客户端兼容）；换码失败业务码 `200035`
- 客户端身份常量（`src/upstream.ts`）：`CLIENT_PLATFORM = 'desktop-windows-x64'`、
  `CLIENT_VERSION = 'v1.1.5'`、`USER_AGENT = 'Raccoon Work/1.1.5 (Windows)'`（官方桌面端 1.1.5）

---

## 2. 认证

**本渠道只有一条登录路径**：授权码网页登录（§2.4）。短信验证码链路与阿里云验证码
本仓不实现，仅保留协议事实备查（见 §2.3）。

### 2.1 必需请求头清单

| 头名 | 值来源 | 是否鉴权 | 刷新时机 | 备注 |
|---|---|---|---|---|
| `Authorization` | `Bearer <access_token>`；token 来自授权码换凭证或续期 | **是** | 见下方「401/200003 的处置」 | 上游**只认这个头**：`token` / `X-Access-Token` / `Cookie` 均 401 `[参考]`（`reference/raccoon2api/README.md:37`） |
| `Content-Type` | 固定 `application/json` | 否 | — | 有 body 时必带 |
| `Accept` | 对话 `text/event-stream`；JSON 端点 `application/json` | 否 | — | 参考实现对话用 `*/*` `[参考]`，本仓用更严格的子集 `[实测]` |
| `X-Org-Code` | `office_identity`（个人账号为空串） | 否 | 随凭据 | 参考实现**完全不发**该头 `[参考]` |
| `X-Raccoon-Language` | 固定 `zh` | 否 | — | 参考实现只在签到链路发 `[参考]` |
| `X-Client-Platform` | 固定 `desktop-windows-x64` | 否 | — | 客户端身份六件套之一，由 `buildChatHeaders` 下发（旧文档写 `desktop-windows`） |
| `x-client-version` | 固定 `v1.1.5`（小写头名） | 否 | — | 必须匹配 `v?<x.y.z>`，不合法时整组身份头被上游丢弃 |
| `x-client-device-id` | access_token 派生的 32 hex | 否 | — | 按令牌派生而非落盘的 `device_id`；凭据里不存设备指纹 |
| `User-Agent` | 固定 `Raccoon Work/1.1.5 (Windows)` | 否 | — | 基础对话族**不带**，只有 JSON 端点族（`jsonHeaders`）带；参考实现把 UA 做成可配 `[参考]` |

**两种请求形态**（`src/upstream.ts`）：

- **基础族**（`buildHeaders`，也用于业务端点）：`Authorization` + `X-Org-Code` +
  `X-Raccoon-Language`，对话再加 `Content-Type` + `Accept: text/event-stream` +
  `X-Client-Platform` = **6 个头**
- **对话专用族**（`buildChatHeaders`，网关 `buildChatHeaders` 钩子）：在基础族上再追加
  客户端身份五件（`x-client-name` / `x-client-platform` / `x-client-version` /
  `x-client-os-version` / `x-client-channel` / `x-client-device-id`）与链路关联三件
  （`X-Request-Id` / `X-RACCOON-Session-ID` / `X-RACCOON-Turn-ID`）
- **JSON 端点族**（`jsonHeaders`：模型目录 / user_info / 账单）：基础族的 `Accept` 换成
  `application/json` 并加 `User-Agent`

本仓的对话形态比两份参考实现**多发多项**（`X-Org-Code` / `X-Raccoon-Language` /
客户端身份六件套 / 会话关联头）：参考实现各只发 3 个（`Content-Type` / `Accept` /
`Authorization`）`[参考]`（`reference/agent2api/.../providers/raccoon/mod.rs:122-127`、
`reference/xiaohuanxiong2api/src/internal/upstream/client.go:103-108`）。
多发通常无害，但是否被上游用于风控判定**未验证**（见 §10.2）。

**两处 401 / `200003` 语义不同**，不要混谈：

- **业务端点**（对话 / 目录 / 额度）回 HTTP 401/403 或 `code === 200003` → access_token
  失效，**续期一次并同账号重试**（`billing.fetchCredits` 的 `refreshOn401`；对话链路同理）
- **续期请求本身**回 HTTP 401 或 `code === 200003` → refresh_token 也被吊销，
  抛 `RefreshTokenExpiredError` **终态**，只能重新走网页登录（见 §2.6）

### 2.2 凭据字段

实现见 `packages/core/channels/raccoon/src/cred.ts:63-78`。

| 字段 | 必需 | 说明 |
|---|---|---|
| `access_token` | 是 | JWT（服务端下发） |
| `refresh_token` | 是 | 续期用 |
| `expires_at` | 否 | **毫秒时间戳字符串**，由 JWT 的 exp 推算 |
| `office_identity` | 否 | `personal` 或组织码 |
| `user_id` | 否 | 用户 id（取自 JWT，字段顺序见下） |
| `nickname` | 否 |  服务端的 `name` 是**自动生成的默认名**（实测 `RaccoonAva`），登录**不回传用户昵称** |
| `phone` | 否 | 绑定/注册的手机号，用于**多账号消歧** |
| ~~`device_id`~~ | — | **本仓不存**（随短信路径）：不再落盘、不再上行；老凭据里的该字段读到即忽略 |

**JWT 里的用户 id 取哪个字段**：本仓按 **`sub` → `iss` → `user_id` / `userId` / `uid`**
顺序取第一个非空者（`src/cred.ts` 的 `jwtSubject`）。三份来源口径互不相同：

| 来源 | 口径 | 证据 |
|---|---|---|
| 本仓（改前） | 只取 `sub` | — |
| agent2api | `sid`(hex→十进制) → `iss`(hex→十进制) → `sub`/`id`/`user_id`；其本机实测记录明确说 **`sid` 不是纯 hex（带 `w` 前缀与 `-`），真正命中的是 `iss`** | `reference/agent2api/.../providers/raccoon/jwt.rs:53-78` `[参考]` |
| xiaohuanxiong2api | `user_id` / `userId` / `uid` / `userID` | `reference/xiaohuanxiong2api/src/internal/upstream/jwt.go:41-78` `[参考]` |

本仓**只取原值**、不做 hex→十进制换算（换错了比空值更难排查）`[推断]`；
真机确认哪个字段才是用户 id 之前不下定论（见 §10.2）。

**过期时间取值优先级**（`src/cred.ts` 的 `expiresAtMs`）：`expires_at`（显式字段）
→ **JWT 的 `exp`**（本地 base64url 解码 payload，**只解码不验签**）

**回退到 JWT 是必需的，不是锦上添花**：`expires_at` 是可选字段，
老凭据或手工导入的凭据可能没有它。只读 `expires_at` 会让过期判定**恒为 false**，
于是这些账号的凭据一直被判为有效 —— 表现为「凭据悄悄过期、直到上游回 401 才暴露」。

### 2.3 本仓不实现的三条路径（协议事实备查）

三条路径**本仓均无实现**（代码里没有 `encryptPhone` / `sendSms` / `loginWithSms`，也没有本地登录页），
也不构成第二条登录路径。保留端点形态只为将来若要恢复时有据可依 ——
**恢复前必须先解决 `captcha_param`（阿里云滑块产物）的来源问题**。

**为什么不做**：授权码路径有端到端实测，短信路径一条都没有；`send_sms` 的 `captcha_param`
必需而本仓没有任何代码能产出该产物；三份参考实现全树检索 `send_sms` /
`login_with_sms` / `aes-128-cfb` 零命中，两家都只实现授权码一条。

**手机号加密形态**（`send_sms` 的 `phone` 字段要求）：

```text
key   = 16 字节公开常量（客户端硬编码在前端 bundle 里，不是安全边界）
iv    = 随机 16 字节
mode  = CFB, padding = NoPadding（CFB 是流密码，setAutoPadding 输出一致）
输出  = Base64(iv ‖ ciphertext)
```

必须显式写 `aes-128-cfb`：密钥是 16 字节，写成 `aes-256-cfb` 会因长度不足抛错。
不加密直接提交时上游回 `100003 params_encryted_error`。

**第 1 步 发短信**：

```text
POST https://xiaohuanxiong.com/api/web/auth/v1/send_sms
body: { "captcha_param": "<阿里云滑块产物>", "nation_code": "86", "phone": "<加密后 base64>" }
```

`captcha_param` 必需，缺失回 `100006 captcha_verify_error`。

**第 2 步 登录**：

```text
POST /api/web/auth/v1/login_with_sms
body: { "nation_code": "86", "phone": "<加密后>", "sms_code": "<6位>" }
→ { code: 0, data: { access_token, refresh_token, office_identity } }
```

**阿里云验证码**（产出 `captcha_param`，本仓不加载该脚本）：

```text
script src = https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js
sceneId    = 1pkmy0x3
prefix     = hk1r5l
mode       = popup
language   = cn
```

脚本未加载（离线 / 被拦截）时退化为提交空 `captchaParam`，让服务端报明确原因。

### 2.4 唯一登录路径：授权码网页登录（本地回调）

优先走**本地 HTTP 回调**，不依赖 `office-raccoon://` 自定义协议：

```
① CLI 在 127.0.0.1 随机端口起 /callback，打印授权页：
   https://xiaohuanxiong.com/code/authorize?appname=办公小浣熊客户端&state=<32位hex>&redirect=http://127.0.0.1:<port>/callback
   （不带 login_source：页面走非 desktop 分支；页面校验器只允许
     127.0.0.1 / localhost / [::1] 且必须带端口）
② 用户在页面上用微信 / 验证码 / 密码登录成功
   → 页面自动跳转 redirect：
     http://127.0.0.1:<port>/callback?authorization_code=…&state=…
   → 本地服务逐字校验 state，回共享层 `loginFlow.callbackPageHtml("ok")`
     （落地即尝试自关，关不掉时显示「登录成功 · 账号已入池」+「返回控制台」）
③ 换凭证：
POST https://xiaohuanxiong.com/api/web/auth/v1/login_with_authorization_code
Content-Type: application/json
body: { "authorization_code": "<回调里的 authorization_code>" }
→ { code: 0, data: { access_token, refresh_token, office_identity, office_org_name, office_org_role } }
   失败：HTTP 400 + { "code": 200035, "message": "authorization_code_not_found_error" }（终态：码已失效/已消费）
```

**换码失败业务码 `200035`** 是终态（码已失效/已消费），CLI 报错提示重新登录；`state` 逐字校验，裸 code 或没带 `state` 的回调记为未校验（`stateVerified: false`）。

**兼容路径**：官方桌面端用 `login_source=desktop`，登录后跳
`office-raccoon://auth/callback?code=…`。本插件是宿主侧 Node 进程，注册不了自定义协议，
浏览器没有桌面客户端时不会跳转；`parseLoginCallback` 仍接受这种 URL，供手工/脚本注入。

**测试 / 脚本注入**：`RACCOON_LOGIN_CALLBACK` 或 login options 的 `callback`；
本地 HTTP 回调和 `office-raccoon://` 两种 URL 都能解析。

**为什么不用 `/login/mp?code=…`**：那条是**官方手机 App 扫码**专用（官方桌面端的
二维码、网站自己的微信登录二维码都用它），但网页端**没有该路由** —— 真实浏览器
打开只会落到 SPA 兜底页，是死链（真机踩过）。授权码链路才是「浏览器里能走通」的那条。

### 2.5 未采纳的登录路径

短信验证码链路（`send_sms` / `login_with_sms` / 阿里云滑块）**结构上跑不通、零实测、
参考实现零背书**，故只保留授权码网页登录一条；判据与协议形态见 §2.3。

另两条**协议事实级**的落选项同样不采纳：

- `/login/mp?code=…`（官方手机 App 扫码专用）—— 网页端**没有该路由**，真实浏览器打开只会落到
  SPA 兜底页，是死链（真机踩过）。
- `office-raccoon://auth/callback?code=…`（桌面客户端自定义协议）—— 本插件是宿主侧 Node 进程，
  注册不了自定义协议；`parseLoginCallback` 仍接受这种 URL，供手工/脚本注入。

### 2.6 续期流程

```
POST https://xiaohuanxiong.com/api/web/auth/v1/refresh
body: { "refresh_token": "<refresh_token>" }
→ { code: 0, data: { access_token, refresh_token? } }
```

**终态判定**：HTTP 401 **或** `envelope.code === 200003` → 抛「登录态已过期，请重新登录」（**不重试**）

服务端可能**只返回新的 access_token**（不带新 refresh_token），此时必须**保留旧值**
—— 否则续期一次就把账号变成不可续期。
服务端不返回的附加字段（昵称、身份）也要保留。

**单飞 + 比较写回**（`src/cred.ts` 的 `refresh`）：

- **单飞**：同一 `refresh_token` 的并发续期**只发一次**上游请求，其余等待同一结果。
  上游的 refresh_token **会轮换**，两次并发里后到的会把先到的作废 ⇒ 账号变不可续期
  `[参考]`（`reference/agent2api/.../providers/raccoon/credentials.rs:504-545`）。
  单飞 key 是 refresh_token 的 SHA-256 指纹（截断 16 hex）——**明文不进 key、不打印**。
- **比较写回**：写回前先读磁盘；盘上的 refresh_token 已不是刷新前那份（用户重登 /
  另一轮刷新先落地）时**不覆盖**，改用盘上的最新值返回
  `[参考]`（`reference/agent2api/.../providers/raccoon/credentials.rs:689-742`）。

**续期由业务端点的状态码触发，不由抛错触发**（`src/billing.ts` 的 `getJsonAuthed`）：
`getJson` 把非 2xx 与业务码都收成**普通返回值**（它要让调用方判定业务码），因此
「在 `getJson` 外面 `catch (NotLoggedInError)` 再续期」是**死分支** —— 那个异常永远不会抛。
额度 / 账单 / `setting_info` 三个端点统一走 `getJsonAuthed`：返回 401 / 403 / `200003`
时续期一次并重试，仍被拒才抛 `NotLoggedInError`。

> IAM 令牌（`iss=<host>/iam`、`sub=pu-*`、30 天）**没有独立 refresh_token**：
> 凭据里 `refresh_token === access_token`，续期必然被上游拒。这类账号过期后只能重新
> 走网页登录 —— 上面的续期路径对它只能如实报「未登录」，不会白等。


### 2.7 用户信息

```
GET https://xiaohuanxiong.com/api/web/auth/v1/user_info
→ { code: 0, data: { id, name, office_identity, phone } }
```

失败时返回**空对象**而不是抛错：用户信息只用于昵称展示。
`nickname` 取的是远端的 `name`，而**它是服务端自动生成的默认名**，
故多账号消歧要靠 `phone`。

### 2.8 本插件的登录交互（非上游协议）

**没有本地登录页**：`mx login raccoon` 在 127.0.0.1 随机端口起本地回调服务器，
打印授权页 URL；用户在浏览器里完成登录后，页面自动跳回本地回调，CLI 收到
`authorization_code` 后换凭证并落盘，**无需粘贴**。
非交互场景可用环境变量 `RACCOON_LOGIN_CALLBACK` 注入回调 URL（本地 HTTP 或
`office-raccoon://` 均可）。

**注入回调模式**：`options.callback` 或 `RACCOON_LOGIN_CALLBACK` 给出回调 URL 时不启动本地回调服务器，
直接把注入值交给 `parseLoginCallback`，取其中的 `authorization_code` 换凭证
（`pasteCode` / stdin 只在注入 URL 缺失时参与等待）。服务端已签发深链时，
用户把地址栏那一整条粘回来即可：

1. 面板 / CLI 发起登录，打开打出的授权页；
2. 官方页登录完成，地址栏变成 `office-raccoon://auth/callback?code=…&state=…`；
3. 把整条 URL 粘回控制台的输入框，`pasteCode` 通道解析后调
   `POST {authBase}/login_with_authorization_code` 换凭证。

state 逐字校验（预期值非空且回带不一致即拒）；回调解析要求 `scheme=office-raccoon` / `host=auth` /
`path=/callback` 全等，不做前缀匹配。

**短信登录链路本仓不实现**（代码里没有 `send_sms` / `login_with_sms`）——
判据与协议形态见 §2.3；本渠道**只有授权码网页登录一条**。

---

## 3. 对话请求

### 3.1 请求体

```json
{
 "model": "<模型 id，如 sn-glm-5-3>",
 "messages": [ ... ],
 "stream": true,
 "max_tokens": <number>,
 "temperature": <number>,
 "stop": [ ... ],
 "tools": [ { "type": "function", "function": { "name", "description", "parameters" } } ],
 "extra_body": { "thinking": { "type": "enabled" | "disabled" } }
}
```

- `system` 提示词拼为 `messages[0]` 的 `{role:'system', content}`
-  **`tools` 必须真的下发到请求体顶层** —— Qoder 与 TRAE 都因漏发而让模型在正文里臆造
 XML 工具调用，harness 认不出 → 任务终止
-  **`thinking` 必须在 `extra_body` 内** —— 上游忽略直接下发的顶层 `thinking`；本仓把它当输入意图翻译进 `extra_body.thinking`

### 3.2 必需请求头

**对话请求实际携带的头**（`buildChatHeaders`：基础族 + 客户端身份六件 + 链路/会话关联三件；完整清单与来源见 §2.1）：

```
Accept: text/event-stream
Content-Type: application/json
Authorization: Bearer <access_token>
X-Org-Code: <office_identity or "">
X-Raccoon-Language: zh
X-Client-Platform: desktop-windows-x64
```

`X-Client-Platform` 下发 `desktop-windows-x64`；对话专用头族另追加 `x-client-name` / `x-client-platform` /
`x-client-version` / `x-client-os-version` / `x-client-channel` / `x-client-device-id` 与链路及会话关联三件
（`X-Request-Id` / `X-RACCOON-Session-ID` / `X-RACCOON-Turn-ID`）。

对话请求**不带** `User-Agent`；鉴权域请求（换码 / 续期 / 用户信息）由 `cred.ts` 单独构造头族，模型目录由 `jsonHeaders` 带 `User-Agent`。
对话请求不带短信登录路径用过的 `X-Client-Version` / `X-Client-Device-ID`（小写 `x-client-*` 是另一组头，见上）。

### 3.3 思考控制的完整实测结论

实现见 `upstream.ts` 的 `buildChatBody`。

**唯一有效通道是 `extra_body.thinking.type`**（Anthropic 风格对象），
服务端报错原文确认其枚举：
```
thinking.type: expected one of `adaptive`, `enabled`, `disabled`
```

实测（每组 6~8 次，判据为服务端上报的 `reasoning_tokens`）：

| 请求 | 结果 |
|---|---|
| 基线（不发参数） | 均值 **222**，6/6 有思考 |
| `extra_body.thinking={type:'disabled'}` | **6/6、8/8 全为 0** →  真关闭 |
| `extra_body.thinking={type:'enabled'}` | 均值 **218** →  与默认等价 |

**`reasoning_effort` 虽然被服务端接受，但实测无效果**：8 轮配对实验（`temperature=0`）

| 档位 | `reasoning_tokens` 均值 |
|---|---|
| `minimal` | 197 |
| `max` | 226 |

逐轮配对差值 `max - minimal`：**正差 4 次 / 负差 4 次**（纯随机）。
且 `none` 均值 301 ≠ `disabled` 的 0，说明**它也不控制思考开关**。

** 无效的写法（都实测过，别照着试）**：

| 写法 | 结果 |
|---|---|
| `extra_body.enable_thinking=false` |  无效 |
| `extra_body.extra_body.enable_thinking=false`（双层） |  无效 |
| `reasoning_effort`（单层/双层/顶层） |  被接受但**无效果** |
| `thinking` 放**顶层**（不在 `extra_body` 内） |  上游忽略；本仓把它当输入意图翻译进 `extra_body.thinking` |
| `thinking.budget_tokens` |  仅被**格式校验**（`max_tokens < budget_tokens` 回 400），1~4096 全接受但思考量无规律 |

客户端注释说 `extra_body` 双层嵌套是 **LiteLLM SDK 的调用约定**
—— 但实测**单层才生效**，故以实测为准。

**实现口径**（`src/upstream.ts` 的 `resolveThinkingType`）：取值优先级为
合法 `extra_body.thinking` > 合法顶层 `thinking` > `reasoning_effort`；三处都没有则
**不发该字段**。顶层的 `reasoning_effort` 与 `thinking` 会被删掉，绝不通透。

- 服务端接受的枚举是 `adaptive` / `enabled` / `disabled`（`THINKING_TYPES`），
  没有 `on` / `off`
-  `reasoning_effort` 中 `off`/`none`/`disabled`/`false`/`no`/`0` → `disabled`，
  其余任何值 → `enabled`：只有明确的「关闭」才关，未知档位按开启处理
-  默认（不发字段）与显式 `{type:'enabled'}` 的思考量**等价**（实测）
-  实测 `extra_body.thinking` 是 **provider 级方言**，与具体模型无关
  ⇒ 不做 per-model 分派（那会是凭空猜测）

### 3.4 特殊约束

**① `max_tokens` 只放行安全正整数**
远端是外部输入：`0` / 负数 / `NaN` 会让下游 harness 在最大输出校验上直接报错，
**整轮对话起不来**（不是降级，是崩）。实现见 `src/upstream.ts` 的 `sanitizeMaxTokens()`。

**② 图片约束是上游的请求体字节上限，本仓不做预裁剪**

实测 `HTTP_413: request body exceeds 10MB` —— 一张 2560×1600 的截图
（原图 2.87 MiB → base64 后 ≈3.9 MB）过、四张必爆。实现侧只负责如实透传 413，
不预先按像素或字节裁图。

**③ 401 / 403 先续期一次并重试**；只有续期请求本身被拒才是终态
（两层语义见 §2.1「两处 401 / `200003` 语义不同」）。

---

## 4. 流式响应（标准 OpenAI 兼容）

`chat.completion.chunk` + `data: [DONE]`，**无加密、无信封、无格式转换**。

思考字段名：标准 `delta.reasoning_content`。

**业务失败也可能以 HTTP 200 + SSE 内嵌错误帧返回**。

空闲超时：首 token / chunk 间隔各 120_000 ms（上游协议值）。

**网关侧的首帧等待放宽到 180_000 ms**（`upstream.idleTimeoutMs()`，
`packages/core/channels/raccoon/src/upstream.ts`）。

1. **长上下文首字很慢**：实测 313 条消息 / 19 万 prompt token 的首字 105 秒、
   1106 条 / 46 万 token 的 99 秒；同期成功请求耗时 62–115 秒，**正好卡在共享层
   120 秒线上**，慢几秒就被掐成 `upstream header timeout after 120000ms`
   （2026-10-26 实测两次）。
2. **超时会被记成账号连败**：`http/chat/attempt.ts` 对 `status <= 0` 计连败，
   两次就把健康账号打成 `error` 而锁死路由 —— 实测 RaccoonCharlotte 累计到
   「连续失败 2 次」。

---

## 5. 模型目录

**对外模型面**由统一模型注册表决定：随包表 `packages/core/gateway/models.json` 是在册全集，
顶层 `expose` 决定对外开放哪些模型，默认只开放 `deepseek-v4.1-flash`（用户在设置 → 模型 或
`mx model expose|unexpose` 自行开关）。归属文档是 [MODEL-CATALOG.md](../../MODEL-CATALOG.md) 与
[POOL-ARCHITECTURE.md](../../POOL-ARCHITECTURE.md) §2。

**本渠道在注册表里的声明**：在册全集 23 条的 `channels` 段有 6 条指向 Raccoon ——
`deepseek-v4.1-flash` → `sn-deepseek-v4-1-flash-1017`、`glm-5.3-flash` → `sn-glm-5-3-flash`、
`kimi-k3.1-pro` → `sn-kimi-k3-1-pro`、`glm-5.4` → `sn-glm-5-4`、`minimax-m4` → `sn-minimax-m4`、
`qwen4-max` → `sn-qwen4-max`。

**上游 id**：`deepseek-v4.1-flash` 的 Raccoon 上游 id 是 `sn-deepseek-v4-1-flash-1017`（生效倍率 0.25）；
同目录另有 `sn-deepseek-v4-1-flash-1214` 条目（生效倍率 0.45），注册表不指向它。
注册表条目含模型规格与上游 id 映射；渠道模型清单的实时来源是本渠道的上游目录。

**渠道隐藏标记**：`hiddenModelIds()` 并集读用户表 `<root>/channels/<cid>/models.json` 与随包快照
（`packages/core/gateway/src/runtime/channel-models.ts:113-124`），随包快照缺失时按空集处理；
它只做渠道维度的展示过滤。本渠道没有随包快照，Raccoon 用户表与快照都没有 `hidden` 行，
`sn-glm-5-3-flash` 不带隐藏标记；条目是否对外由注册表的 `expose` 决定。

**目录来源**：清单来自远端目录缓存 `<root>/channels/raccoon/cache/models.json`（`fetched_at` 记录
拉取时刻，`source: "remote"`）。新装首启尚未拉到时缓存不存在，候选由统一注册表 `channels.raccoon`
的 6 条声明兜底（[MODEL-CATALOG.md](../../MODEL-CATALOG.md) §5）。本渠道包没有 `models.json`，新装没有可浇种的离线表。

**deepseek-v4.1-flash 供给实测（2026-11-14）**：上游 id `sn-deepseek-v4-1-flash-1017`——
上下文窗口 `1000000` / 最大输出 `100000` / 倍率 x0.25（`effectiveMultiplier` 同值）。
缓存字段 `prompt_tokens_details.cached_tokens`（形态② OpenAI），14 天全量加权命中率
实测 **86.0%**（707/814 条带缓存字段；口径见 [CACHE-HIT-RATE.md](../../CACHE-HIT-RATE.md)）。

**glm-5.3-flash 供给实测（2026-11-14）**：上游 id `sn-glm-5-3-flash`——上下文窗口
`1000000` / 最大输出 `100000` / 倍率 x0.2（`effectiveMultiplier` 同值）。同目录的
`sn-glm-5-3`（1M / 100000 / x0.75）是同族另一型号，不进 glm-5.3-flash 池。

### 5.1 拉取

```
GET https://xiaohuanxiong.com/api/web/llm/v2/model_catalog
Accept: application/json
Authorization: Bearer <access_token>
X-Org-Code: <office_identity or "">
X-Raccoon-Language: zh
超时 20_000 ms
→ { code: 0, data: { categories: [ { type, models: [ ... ] } ] } }
```

失败时返回**空数组**：适配器据此回退离线来源（同 §5 开头）。

### 5.2 响应字段名

解析规则：只取 `categories[].type === 'chat'` 的那个分类，过滤 `visible === false`，按 id 去重。

| 远端字段 | 用途 |
|---|---|
| `name` | **模型 id**（ 是 `name` 不是 `id`！） |
| `visible` | `false` 则过滤；**缺省视为可见** |
| `description` | 展示名主体 |
| `billing_effective_multiplier` | **当前生效**倍率 |
| `billing_multiplier` | 原价倍率 |
| `billing_status` | `'discount'` / `'limited_free'` / 其它→`'normal'` |
| `billing_status_note` | 状态角标文案 |
| `params.context_window` | 上下文窗口 |
| `params.max_tokens` | 单次输出上限 |
| `tags` | 小写化后判图片能力（见下） |

实测已穷举 9 个条目的**键并集**：顶层 14 个键、`params` **只有** `context_window`
与 `max_tokens`。用模态相关词扫描，**命中 0 个**。⇒ 远端**从未下发**模态字段。

### 5.3 图片能力判据（`tags` 不是契约）

**症状**：给 `sn-deepseek-v4-1-flash` 发图，模型回「无法读取图片 / 不支持图片」。

**根因链**：
1. 我们把「远端 `tags` 含 `vision`」当成了服务端能力声明
2. `sn-deepseek-v4-1-flash` 的 `tags` 是 `["general","code","html","analysis","reasoning","auto"]`
  —— **没有** `vision`
3. ⇒ `inputModalities` 播报 `['text']`
4. ⇒ **DSH 在 `LlmRuntime` 里把图片替换成文本占位符** —— **图片根本没发出去**
5. ⇒ 用户看到模型说「读不到图片」，而端点其实完全正常

**决定性证据：带图实测 6/6 全部读对**（同一张「随机 6 位数字」图）：

| 模型 | 远端 tags 含 vision | 实测读图 |
|---|---|---|
| `sn-deepseek-v4-1-flash` |  |  **5/5** |
| `sn-glm-5-3-flash` |  |  1/1 |
| `sn-sensenova-6-8-flash` |  |  2/2 |
| `sn-sensenova-6-8-flash-lite` |  |  1/1 |
| `sn-kimi-k3` |  |  1/1 |
| `sn-glm-5-3` |  |  1/3（provider 侧节点不一致） |

`tags` 的真实用途是**客户端「Raccoon-Auto 选模」的偏好标签** —— 它回答的是
「该模型适不适合处理这类任务」，**不是**「能不能吃图」。

**判定顺序**（`src/catalog.ts` 的 `supportsImage`）：先看用户表 `<root>/channels/raccoon/models.json`
里同 id 条目的 `supportsImage` 声明（`=== true` 即直接可用），未声明再看远端 `tags` 是否含
`vision` / `image` / `image-understanding`。没有「按模型 id 的硬编码白名单」—— 已确认的个案是
**数据**（用户表里的 `supportsImage` 字段），不是代码分支。
没有随包快照可浇种，新装用户的该表只可能来自用户自己编辑或旧安装残留。

**顺带发现：`sn-glm-5-3` 节点不一致（provider 侧缺陷）**
它 3 次里只对 1 次。错误体暴露网关有 3 个 fallback 组
（`raccoon-4eb26a` / `raccoon-0c119c` / `raccoon-ecc5fd`），**部分节点是纯文本的**。

### 5.4 倍率字段解析（不做展示名拼接）

远端的 `billing_effective_multiplier`（当前生效）、`billing_multiplier`（原价）、
`billing_status`、`billing_status_note` 被解析进目录条目（`src/catalog.ts` 的
`ModelEntry`），供池层取倍率用。**展示名里的倍率后缀由谁拼接、按什么规则，本仓
没有实现**；展示名 `name` 直接取远端的 `description`（缺失时回落目录条目的 `name` 或 id），
不经二次格式化。

`ModelEntry` 里没有 `supportsImage` 字段的条目会被判成纯文本；旧安装残留的用户表里若有该字段，
按 §5.3 的判定顺序优先于远端 `tags`。

### 5.5 当前目录（2026-12-18 刷新实测）

上游 `GET /api/web/llm/v2/model_catalog` 的 `chat` 分类（`visible !== false`）共 9 条：

| id | 生效倍率 | contextWindow | maxOutput |
|---|---|---|---|
| `sn-sensenova-6-9-flash` | 0（原价 0.5，`limited_free`） | 1_000_000 | 100_000 |
| `sn-sensenova-6-8-flash-lite` | 0（原价 0.5，`limited_free`） | 262_144 | 65_536 |
| `sn-qwen4-max` | 0.75 | 1_000_000 | 100_000 |
| `sn-minimax-m4` | 0.75（原价 1，`discount`） | 1_000_000 | 262_144 |
| `sn-glm-5-4` | 1 | 1_000_000 | 100_000 |
| `sn-kimi-k3-1-pro` | 1 | 1_000_000 | 100_000 |
| `sn-glm-5-3-flash` | 0.2 | 1_000_000 | 100_000 |
| `sn-deepseek-v4-1-flash-1017` | 0.25（原价 0.5，`discount`） | 1_000_000 | 100_000 |
| `sn-deepseek-v4-1-flash-1214` | 0.45（原价 0.5，`discount`） | 1_000_000 | 100_000 |

2026-09-26 实测过的 `sn-glm-5-3`、`sn-sensenova-6-8-flash`、`sn-kimi-k3`、`sn-deepseek-v4-1-flash`
已不在这次目录里。

**不含 `Raccoon-Auto`**：它是客户端 i18n 条目渲染的「自动选模」入口，不是远端模型 —— 直接发给 `chat/completions` 会 404。
也不含 `visible:false` 的 `raccoon-*` 内部模型。

`sn-deepseek-v4-1-flash-1017` 的 2026-11-14 供给值（1_000_000 / 100_000 / x0.25，§5 开头）仍是目录里该条目的生效值；`sn-glm-5-3-flash` 的目录条目是 0.2（折扣已结束，`billingStatus` 为 `normal`）。
2026-12-18 的目录是当前实测记录；后续刷新以 `model_catalog` 的响应为准。

### 5.6 缓存策略

只缓存**真实远端目录**（成功结果 5 分钟、失败/空结果 30 秒冷却），离线兜底每次现算。
同一时刻的并发刷新**没有去重**：多个请求会各拉一次，靠 TTL 降低概率而非互斥。

### 5.7 渠道规格（`modelSpec` 钩子）

`catalog.modelSpec(modelId)` 回答本渠道某模型的「上下文窗口 / 单次回复最大输出」（契约见
[CONTRACT-TS.md](../../CONTRACT-TS.md) §4.1），供池层在**离线兜底**时透出。

**取值优先级**（三层）：上游目录声明（`params.context_window` / `params.max_tokens`，见 §5.2）在
本渠道目录条目里优先用；上游没下发时用用户表 `<root>/channels/raccoon/models.json` 的规格行兜底；
两者都没有时是网关兜底值（200000 / 65536）。

**对外报值不取这条链**：`/v1/models` 的上下文窗口与输出上限由统一注册表决定，见
[MODEL-CATALOG.md](../../MODEL-CATALOG.md)；`mx model spec` 的诊断取值链见 [MODEL-SPECS.md](../../MODEL-SPECS.md) §0。
上游声明的其实是「平台配额」而非逐型号规格（2026-10-20 实测：`glm-5.3` / `kimi-k3` / `glm-5.3-flash` /
`deepseek-v4.1-flash` 一律 `1_000_000` / `100_000`，只有 `sensenova-6.8-flash(-lite)` 是
`256_000` / `63_999`），客户端据此请求不会被上游打回 4xx。

**回退规格（数据相，键是归一后的规范模型名，`sn-glm-5-3-flash` → `glm-5.3-flash`）**：

| 规范模型名 | contextWindow | maxOutputTokens | 来源 |
|---|---|---|---|
| `glm-5.3` | 1_048_576 | 131_072 | 公开规格 |
| `glm-5.3-flash` | 1_048_576 | 131_072 | 公开规格 |
| `kimi-k3` | 1_048_576 | 1_048_576 | 公开规格 |
| `deepseek-v4.1-flash` | 1_048_576 | 393_216 | 公开规格 |
| `sensenova-6.8-flash` | （留空） | （留空） | 官方无公开规格 |
| `sensenova-6.8-flash-lite` | （留空） | （留空） | 官方无公开规格 |

来源：旧版随包表的数据。本渠道包**没有** `models.json`，新装时这条链读不到任何行，`modelSpec()` 返回
`undefined`；旧安装的用户表残留仍会读到。渠道目录条目里的值（§5.5）才是目录自身的规格。
**官方无公开规格的型号一律留空**（回落兜底值），不编造数字。

2026-12-18 的目录共 9 条可见 chat 型号（§5.5）；`sn-glm-5-3`、`sn-kimi-k3` 与 `sn-sensenova-6-8-flash`
三条不在其中。`sn-kimi-k3-1-pro` 是注册表模型 `kimi-k3.1-pro` 的上游 id（§5 开头）。

---

## 6. 额度查询

### 6.1 三个来源的语义

| 来源 | 金额 | 触发方式 | 本模块 |
|---|---|---|---|
| 新人注册礼包 | 3000 | 注册时服务端自动发放 | 不涉及 |
| 每日积分 | 300 | **网页端手动领取**（`setting_info` 只回报 `daily_point_claim` 状态） | 只读状态，不代领 |
| 桌面端登录奖励 | 3000 | `POST …/login/points/grant`（幂等一次性） | 导出备用（不与签到混跑） |

**每日积分自 2026-12-09 起只能人工领取**：领取动作绑在网页 / 桌面端的「领取积分」
按钮上，并与阿里云滑块验证写在同一个官方前端回调里 —— 纯 token 调用产不出
`captcha_param`，所以「调触发器就发放」的旧假设不再成立。

- `[实测]` 2026-12-16 本机：`setting_info` 回 `daily_point_claim: { enabled: true,
  status: "claimable", points: 300, business_date_timestamp }`，`point_grant_popups` 为空数组。
- `[实测]` 同账号账单：最后一次「每日积分发放 `+300`」是 2026-12-08，此后每天只有
  「每日积分到期清零 `-300`」。
- `[参考]` magpie-community/plugins 的 raccoon 插件（2026-12-12）记「2026-12-09 起
  不再自动发放，需网页端手动领取并过阿里云滑块」：https://github.com/magpie-community/plugins
- `[参考]` robbsluo/coding2api 的验证码侧车（2026-12-13）记「验证与领取必须同一次
  回调，纯 token 恒 `400 captcha_invalid`」：https://github.com/robbsluo/coding2api

**本仓只读状态、不代领**：`status()` 报「可领 / 已领」，`claim()` 返回人工领取说明与
入口（`https://xiaohuanxiong.com/work`），不写共享层台账；不做验证码侧车（见 §10.1 第 20 条）。

**「今天」按北京时间（UTC+8）**：`business_date_timestamp` 是当日 0 点的时间戳，跟机器
时区走会让海外 / 容器部署把日界算前一天（参考实现 agent2api 也定了北京时间口径）。

### 6.2 每日积分领取状态（`setting_info`）

```
GET https://xiaohuanxiong.com/api/web/office/v3/setting_info
（需 Bearer + X-Client-Platform）
→ { code: 0, data: { daily_point_claim: { enabled, status, points, business_date_timestamp }, … } }
```

| 字段 | 含义 |
|---|---|
| `enabled` | 活动是否开启 |
| `status` | `claimable`（今日可领未领）/ `claimed`（今日已领）；本机只见到 `claimable` |
| `points` | 当日额度（实测 300） |
| `business_date_timestamp` | 所属自然日 0 点（UTC+8）的时间戳 |

未验证：`status` 是否存在第三种取值、`claimed` 形态的完整字段。实现里对陌生取值
两个判据都取 `false`，不猜。

### 6.3 查余额（只读）

```
GET https://xiaohuanxiong.com/api/web/points/v1/balance
→ { code: 0, message, data: { total_chargeable_points, available_points, reward_points,
                             daily_points, topup_points, monthly_points } }
```

- **可用额度取 `total_chargeable_points`，回退 `available_points`**：前者含企业加油包等
  全部可计费额度，选路按账号池剩余额度排序，只读后者会漏掉这部分而提前判账号耗尽。
  两个字段都没有才说明响应形状不对 —— 抛 `CreditsError`，**不显示成 0**
- 各池**分开作 package**：`奖励积分`（`reward_points`）/ `每日积分`（`daily_points`）/
  `会员积分`（`monthly_points`，**仅 > 0 时才加**）/ 充值积分（`topup_points`）
-  在「打开面板」这类高频路径上**绝不**触碰写端点

### 6.4 登录奖励（一次性，幂等）

```
POST https://xiaohuanxiong.com/api/web/desktop/v1/login/points/grant
（无 body）
→ { code: 0, data: { granted: bool, popup: { points } } }
```

-  **需要 `X-Client-Platform` 头**
-  **不是每日签到**：实测该端点是幂等一次性的
-  **幂等判据是 `granted`**，故映射成 `already-claimed` 而**不是** `claimed`
- 默认额度 `RACCOON_LOGIN_REWARD_POINTS = 3000`
- 本函数**不抛错**

### 6.5 查询奖励是否已领

```
GET https://xiaohuanxiong.com/api/web/points/v1/bills?paging.limit=50&paging.offset=0
→ { code: 0, data: { items: [ { biz_type, event_name, points } ] } }
```

判据：存在 `biz_type === 'reward_grant'` **且** `event_name === '桌面端登录奖励'` 的记录。

**不能靠 `balance` 推断** —— 余额是多个来源的合计。
**不能只按 `biz_type === 'reward_grant'` 判定** —— 「新人注册礼包」也是 `reward_grant`。
**服务端没有单独的奖励状态端点**，故只能查账单明细。
查询失败时保守返回 `claimed: false`。

### 6.6 业务信封

实现见 `cred.ts` 的 `envelopeMessage`。

```python
code = record.code if isinstance(record.code, int) else (status if status >= 400 else 0)
# code === 0 为成功
```

失败可能带 HTTP 400/401，也可能 HTTP 200 + 非 0 code。
错误消息拼接：`message` 与 `details` 用 `: ` 连接。

---

## 7. 特殊机制

- **登录走官方授权码链路，回调优先用本地 HTTP**：授权页在非 desktop 模式
 （`redirect=http://127.0.0.1:<port>/callback`）下把 `authorization_code` 拼到 redirect；
 本插件起本地回调服务器自动收码，不再依赖 `office-raccoon://` 自定义协议。
 桌面端的自定义协议回调仍作为兼容 URL 被 `parseLoginCallback` 接受（手工/脚本注入）。
 浏览器登录页本身用官方同款 `/code/authorize`（见 §2.4）
- **只有一条登录路径**：短信验证码链路本仓不实现（判据见 §2.3），
  `X-Client-Version` / `X-Client-Device-ID` / `device_id` 随之退场
- **端点表与基址解析唯一真源在 `src/upstream.ts`**：所有前缀、端点路径与完整 URL
  都在那里，`src/cred.ts` 单向导入它；**鉴权域与推理域共用同一个基址**
  （优先级见 §1.2）
- **续期单飞 + 比较写回**：见 §2.6
- **凭据不读客户端任何文件**：凭据存插件自有的 `ctx.credentials`
- **账号昵称修复（cred.ts 的 syncProfile）**：启动时主动补一次：
 读凭据 → 缺 `phone` 就拉一次 `user_info` 补上 → 重算昵称并写回账号池。
 语义约束：**幂等**、**失败不阻塞启动**、**不发写请求**
- **账号池有效期回写**：`refreshAll` 在凭据仍有效时主动比对账号池与凭据本的 `expires_at`：
 **不一致**时以凭据为准回写（实测 JWT `exp` 有效而池内记录已过期时，UI 会误报「已过期」）
- **lead-time 过滤**：raccoon 沿用「**已过期**才刷」（不是共享的 1 小时 lead）
 —— raccoon 的 access_token 寿命约 3 小时
- **`refreshAll` 只按 `refreshable` 过滤，绝不看 `enabled`**
- **`refreshAccountCredential(refName)` 只读写传入的 ref**

---

## 8. 使用与实测

### 8.1 登录方式（渠道差异）

网页**授权码链路**（**本渠道唯一登录路径**），两步：打开打印出的 `/code/authorize` 授权页用微信 / 验证码 / 密码登录 →
页面自动跳回 `http://127.0.0.1:<port>/callback`，CLI 收到授权码并落盘，**无需粘贴**
（协议细节见 §2.4 / §2.8；短信链路本仓不实现，见 §2.3）。

- 浏览器无法访问 localhost（远程环境）时，重新执行 `mx login raccoon`；
- 也可用 `RACCOON_LOGIN_CALLBACK` 注入回调 URL（本地 HTTP 或 `office-raccoon://` 均可）。

### 8.2 推荐模型

下表是 2026-11-14 前后的实测结论（生效倍率以 §5.5 的当前目录为准）；型号是否开放由注册表 `expose` 决定（§5 开头）。

| 模型（池 id） | 结论 | 等级 |
| --- | --- | --- |
| `raccoon/sn-glm-5-3-flash`（文档中亦记作 `glm-5.3-flash`） | **本渠道倍率最低**（原价 0.2 → 生效 0.1），自动化测试首选 | `[实测]` |
| `raccoon/sn-sensenova-6-8-flash` / `sn-sensenova-6-8-flash-lite` | 原价 0.5 → **生效 0（免费）**，可作免费档备选 | `[实测]` |
| `raccoon/sn-glm-5-3` | 倍率 0.75；上游**节点不一致**（3 次里只对 1 次），见「已知边界」V10 | `[实测]` |

### 8.3 已知限制与账号坑

1. **免费档只有 sensenova 系**：当前目录里 `sn-sensenova-6-9-flash` / `sn-sensenova-6-8-flash-lite`
   生效倍率 0（限时）；其余型号最低是 `sn-glm-5-3-flash`（0.2）。自动化测试优先用免费档。
2. **工具往返在上游侧不稳定**（工具轮次长时间不返回），2026-10-19 实测只做了单轮最小对话。
3. **账号池薄**：池内账号少，被判 `error` 后没有备选可切，网关直接回 503 `not_authenticated`；
   用 `mx relogin raccoon` 重新授权即可恢复（见下「实测」）。
4. **只有一条登录路径**：短信验证码链路本仓不实现（零实测、`captcha_param` 拿不到、
   参考实现零背书 —— 见 §2.3）。要恢复必须先解决阿里云滑块产物的来源问题。
5. **续期是被动的**：只在业务端点回 401/403 时触发一次。本渠道没有声明
   `refreshIfExpired`，也没有基于 `expires_at` 的定期刷新扫描 —— access_token
   寿命约 3 小时，未命中 401 的请求就一直用旧 token。


### 8.4 怎么测这个渠道

端到端由 Agent 直连 `http://127.0.0.1:4412/v1` 跑真实会话（验收判据见 [LOGGING.md §10.9](../../LOGGING.md)）：

```bash
mx login raccoon
mx status raccoon
mx model raccoon --refresh
```

### 8.5 端到端测试覆盖

登录入池 / `mx model raccoon --refresh` / 最小对话 / 流式 SSE；
工具往返上游不稳定（见「已知限制」第 2 条），2026-10-19 只做了单轮最小对话。
账号被判 `error` 时的恢复步骤见「已知限制」第 3 条。

## 9. 参考实现

### 9.1 2026-11-20 生态对齐

- **客户端身份头族六件套**（`x-client-name/@raccoon/office-desktop`、`x-client-platform/
  desktop-windows-x64`、`x-client-version/v1.1.5`、`x-client-os-version`、`x-client-channel/
  official`、`x-client-device-id` 按账号派生）+ `X-Request-Id`（relay_js_ 形态）+ 会话关联头
  （`X-RACCOON-Session-ID` 首条 user 消息派生会话内稳定；`X-RACCOON-Turn-ID` 消息集哈希）。
  版本不合法时整组头被上游丢弃（JustCnc），取抓包值。
- **IAM 令牌体系**（官方桌面端已签发）：`iss=<host>/iam`、`sub=pu-*`、30 天、无 refresh_token；
  `/api/web/auth/v1/iam/confirm` 必需。本仓 JWT/uid 口径没有 IAM 兼容分支（见 §2.6 的说明与 §10.2 V1）。
- **授权页校验器变更风险**（待真机复核）：现行解析器要求 64-hex state + `/auth/callback`
  路径 + `desktop_callback=loopback`；本仓 32-hex + `/callback` 形态不在 2026-11-05 解析器
  白名单内（三份实现已走通新形态）。
- 余额主字段改用 `total_chargeable_points`（含企业加油包的全部可计费额度），
  回退 `available_points`（§6.3）。目录 `display_name` 与账单 `type=income`
  本轮未采用，继续登记。

clone 到 `reference/` 的学习材料（不入库）；结论进本文件。
下表与 `packages/core/channels/raccoon/reference/` 下实际 clone 的目录逐条对应。

| 仓库 | 关键文件 | 用途 |
| --- | --- | --- |
| [aimod-cc/agent2api](https://github.com/aimod-cc/agent2api) | `core/providers/raccoon/{mod,jwt,balance,credentials,models,oauth,onboarding}.rs`、`core/account_store/raccoon_{accounts,import}.rs` | 主参照（642 文件）：登录回调、请求头形态与错误分类 |
| [swysgh/xiaohuanxiong2api](https://github.com/swysgh/xiaohuanxiong2api) | `src/internal/upstream/{client,catalog,jwt,oauth,balance}.go`、`src/internal/server/login.go`、`config.example.json` | 协议补充参照 |
| [xxhhlk/raccoon2api](https://github.com/xxhhlk/raccoon2api) | `README.md` | 接口结构参考（仅 README + LICENSE，信息量少） |

## 10. 已知边界

本节收纳**未做**的功能缺口与**尚需真机验证**的开放问题。
证据等级：`[实测]`（真机跑通）/ `[代码]`（源码可查）/ `[推断]`（静态推理）/ `[参考]`（第三方参考实现所载）。
参考实现的证据位置写在 `packages/core/channels/raccoon/reference/` 下，路径以 `reference/<repo>/...` 缩写。

### 10.1 功能缺口（参考实现有、当前实现没有）

| # | 缺口 | 参考实现证据 | 备注 |
|---|---|---|---|
| 1 | **SSE 帧 `model` 名回写**（上游把 chunk 里的 model 换成内部名，客户端要看到自己请求的名字） | `reference/agent2api/.../providers/raccoon/mod.rs:295-302` `[参考]` | 客户端流里看到的是上游内部模型名 |
| 2 | **导入本机桌面端实时登录态**（`~/.box-agent/config/auth.json`，凭证实时读、刷新回写同一文件） | `reference/agent2api/.../providers/raccoon/credentials.rs:149-151`、`:244-271`、`:315-370` `[参考]` | 本仓只读自己的 `credentials.json` |
| 3 | **手动粘贴 token 添加账号**（`access_token` + `refresh_token`，或整份 auth.json） | `reference/agent2api/.../core/account_store/raccoon_accounts.rs:10-12`；`reference/xiaohuanxiong2api/README.md:321-326` `[参考]` | 本仓只有 `login()` 一条入口 |
| 4 | **旧账号文件一次性导入**（`~/.raccoon-proxy/accounts.json`） | `reference/agent2api/.../core/account_store/raccoon_import.rs:1-17` `[参考]` | — |
| 5 | **手机端首次登录奖励** `POST /api/web/mobile/v1/login/points/grant`（身份头 `app-android`；与桌面端额度互不共享） | `reference/agent2api/.../providers/raccoon/onboarding.rs:9-13`、`:74-87`；`.../providers/raccoon/balance.rs:322-327` `[参考]` | 本仓只有桌面端一条 |
| 6 | **订阅 / 会员权益查询** `GET /api/web/auth/v1/entitlement_info` | `reference/agent2api/.../providers/raccoon/balance.rs:10-12`、`:117-121`、`:227-267`；`reference/xiaohuanxiong2api/src/internal/upstream/balance.go:64-91` `[参考]` | — |
| 7 | **`visible:false` 的内部模型仍可调用** | `reference/raccoon2api/README.md:64`、`:67-70` `[参考]` | 本仓把 `visible === false` 全部过滤，这三个模型不可选 |
| 8 | **默认模型别名** `raccoon-chat-ml-5-5` → `raccoon-8c4485` | `reference/raccoon2api/README.md:30`；`reference/agent2api/.../providers/raccoon/models.rs:60-66` `[参考]` | 本仓只排除了 `Raccoon-Auto`（该 id 在参考实现的模型表里并不存在） |
| 9 | **渠道级错误分类**（401→TokenExpired、429→QuotaLimited、内容策略→ContentBlocked） | `reference/agent2api/.../providers/raccoon/mod.rs:143-172` `[参考]` | 本仓不做业务码分类：429 原样透传后换候选，不冷却账号 |
| 19 | **每账号并发闸门**（上游对每账号同时只放行 10 个在飞请求，第 11 个起回 `429 + code=200103 limiter_request_error`；参考实现在本地排队压在 10 以内 + 短重试） | `reference/JustCnc-raccoon2api/README.md:26`、`:28`、`executor.go:975` `[参考]` | 本仓无并发闸，多账号并发时会持续撞 200103；见 §10.2 V11 |
| 10 | **余额字段 `topup_frozen`** | `reference/raccoon2api/README.md:99` `[参考]` | 本仓只读 5 个钱包字段 |
| 11 | **Anthropic 兼容端点** `POST {llm_base}/messages` | `reference/raccoon2api/README.md:28` `[参考]` | 上游支持、本渠道不暴露（优先级低） |
| 12 | **图像生成** `POST {llm_base}/images/gen` | `reference/raccoon2api/README.md:29` `[参考]` | 同上 |
| 13 | **登录 state 的一次性消费 + 独立 TTL 状态机** | `reference/xiaohuanxiong2api/src/internal/server/login.go:35-108`、`:287-304` `[参考]` | 本仓靠本地回调服务器的一次性生命周期 |
| 14 | **`office_org_name` / `office_org_role` 落盘** | `reference/agent2api/.../providers/raccoon/oauth.rs:266-275`；`reference/xiaohuanxiong2api/src/internal/upstream/oauth.go:109-115` `[参考]` | 换码响应里有这两个字段，本仓只取 `office_identity` |
| 15 | **多模态图片输入的实测口径**（传远程 URL 是**上游去下载**会等到超时；优先用 `data:` URL） | `reference/xiaohuanxiong2api/README.md:282-302` `[参考]` | 本仓不做图片预算与形态改写，按上游 413 如实报错 |
| 16 | **四段基址独立可配**（主站 origin / 鉴权基址 / LLM 基址 / 积分基址） | `reference/xiaohuanxiong2api/config.example.json:4-19`；`reference/agent2api/.../providers/raccoon/mod.rs:407-415`、`:balance.rs:14-20` `[参考]` | 本仓已把基址**统一**到一处（§1.1），但仍只有「一个基址 + 一个环境变量」 |
| 17 | **模型目录的 `default_model` 分类字段** | `reference/agent2api/.../providers/raccoon/models.rs:355-356` `[参考]` | 本仓只按 `type === 'chat'` 过滤 |
| 18 | **账单分页条数**（参考实现用 20，本仓用 50） | `reference/agent2api/.../providers/raccoon/balance.rs:301-303` `[参考]` | 该接口慢（实测约 9 秒），条数越大越慢 |
| 20 | **每日积分的验证码侧车**（手机号 + 密码登录网页、点真实「领取积分」按钮、必要时拖滑块，再把领取结果交回主服务） | https://github.com/robbsluo/coding2api `[参考]` | 本仓不做：需要常驻手机号密码与浏览器自动化，易碎且撞风控；签到只报状态与人工入口（§6.1） |

### 10.2 待真机验证的开放问题

| # | 问题 | 影响面 |
|---|---|---|
| V1 | JWT 里 `sub` / `iss` / `sid` / `user_id` 到底哪个是真实 user id（agent2api 的实测记录指向 `iss`） | `uid` / `user_id` 口径与多账号消歧（§2.2） |
| V2 | 授权页在**非 desktop 模式**（带 `redirect`、不带 `login_source`）下是否官方支持 | 本地回调路径的稳定性 |
| V3 | 对话请求多发的 3 个头是否被上游用于风控或身份判定 | 能否收敛到参考实现的 3 头形态 |
| V4 | `X-Client-Platform` 的取值（`desktop-windows-x64` vs 参考实现的 `desktop-windows`）与必需性 | 签到 / 登录奖励失败的归因（§2.1） |
| V5 | 客户端身份六件套在**对话**请求上是否必需，或反而抬高风险（参考实现完全不发） | 能否收敛到参考实现的最小头族（§2.1） |
| V6 | access_token 真实寿命是 2h（参考口径）还是 3h（本仓实测） | 是否需要引入临期主动刷新（当前**没有**） |
| V7 | refresh_token 是否真的轮换、并发刷新是否互相顶掉 | 单飞 + 比较写回（§2.6）的实际收益 |
| V8 | `POST /api/electron/auth/v1/refresh` 是否与 web 面等价 | 是否显式化备用前缀（§1） |
| V9 | 未知模型名是否真的静默回落默认模型并返回 200 | 本仓的池 id 校验是否已足够（`reference/raccoon2api/README.md:57-60`） |
| V10 | `sn-glm-5-3` 的「3 次只对 1 次」是上游节点缺陷还是账号 / 机房路由 | 要不要做节点亲和或退避 |
| V11 | 工具往返在上游侧不稳定的根因 | 上游限制 vs 请求体构造问题 |
| V12 | 手机端 grant 端点是否真的可用、`app-android` 身份头是否必需 | 缺口 5 是否值得做 |
| V13 | `entitlement_info` 的真实响应形状 | 缺口 6 的实现成本 |
| V14 | `bills` 的分页条数取 20 还是 50 | 缺口 18 |
| V15 | `desktop/v1/login/points/grant` 的 `popup.points` 与账单 `event_name` 判据 | 本仓用「账单明细」判据，参考实现用「本地结算台账」，口径不同可能误判 |
| V16 | 短信路径在**有**阿里云滑块产物时到底能不能走通 | 若能走通，§2.3 的「不实现」结论要改成「保留但需手工 captcha」 |
| V17 | `200103` 并发限流的真实阈值是否恒为 10、是否按账号而非设备计数；本地排队能否完全规避 | 缺口 19：是否值得在本仓加每账号并发闸 |
