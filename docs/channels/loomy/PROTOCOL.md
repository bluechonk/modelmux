# Loomy 协议规格（讯飞）

实现见 `packages/core/channels/loomy/src/`。微信扫码与账号密码两条登录路**本仓不实现**，
理由见 §2.1 与文末「不实现的能力」。

---

## 目录

1. [端点与确切 URL](#1-端点与确切-url) —— 业务域、账号域（HMAC-SHA1）、业务码
2. [认证](#2-认证) —— 登录路径、头清单（chat / attribution / 账号）、凭据、信封、签名算法
3. [对话请求](#3-对话请求) —— 请求体、必需头、特殊约束
4. [流式响应](#4-流式响应标准-openai-兼容)
5. [模型目录](#5-模型目录) —— 拉取、响应字段、倍率在 name 里、当前目录、缓存
6. [额度查询](#6-额度查询) —— 两个积分池、余额、每日重置、新手任务
7. [特殊机制](#7-特殊机制)
8. [模型窗口规格](#8-模型窗口规格) —— 上游逐型号的窗口与输出上限
9. [使用与实测](#9-使用与实测) —— 登录、推荐模型、延迟构成、限制、经济性、怎么测
10. [参考实现](#10-参考实现)
11. [已知边界](#11-已知边界)

## 1. 端点与确切 URL

业务基址 `https://loomyad.xunfei.cn`（API 前缀 `/api/v1`），账号基址 `https://account.xfinfr.com`。

### 1.1 业务域（模型网关）

| 用途 | 方法 | 端点路径 | query / body | 认证 |
|---|---|---|---|---|
| 对话 | POST | `/api/v1/chat/completions` | **无 query**；`model` / `messages` / `stream` 全在 body（`stream` 恒 `true`） | `Authorization: Bearer <session>` + `token: <session>` |
| 模型列表 | GET | `/api/v1/models` | **无 query**；新格式是 `{object:"list", data:[...], reasoning_catalog_version}`（顶层无 `code`） | `token: <session>` |
| 积分明细（只读） | GET | `/api/v1/points/records` | `pageNo` / `pageSize` **必须 camelCase**（上游只认 camelCase，snake_case 被静默忽略，`[参考]`）；`recordType` 与参考实现的 `record_type` 命名分歧 → **待真机确认** | `token` |
| 每日额度初始化（写） | POST | `/api/v1/points/first-login` | body 固定 `{}` —— **无 body 参数**；参考实现可带 `inviteCode` + `deviceId`（成对出现），本渠道未启用 | `token` |
| 新手任务列表 | GET | `/api/v1/onboarding/tasks` | **无 query** | `token` |
| 完成单个任务 | POST | `/api/v1/onboarding/tasks/complete` | body `{key}`（**只有 key**） | `token` |

### 1.2 账号域（登录，全部 HMAC-SHA1 签名）

**本渠道只使用下面两条**（其余端点属于本仓不实现的登录路，见文末「不实现的能力」）：

| 用途 | 方法 | 端点路径 | param | 认证 |
|---|---|---|---|---|
| **手机验证码发码** | POST | `/login/phone/sendMsgCode` | `{ "ccode": "86", "phone", "expire": 300 }` | HMAC-SHA1 |
| **手机验证码换 session** | POST | `/login/phone/checkCode` | `{ "ccode": "86", "phone", "mcode", "msgid", "expire": 1209600 }` | HMAC-SHA1 |

**没有 refresh 端点**（`packages/core/channels/loomy/src/cred.ts`）：`session` 是登录时声明 14 天得来的，
过期只能**重新走登录流程**（再收一次短信）。渠道因此不声明任何续期钩子。

超时：业务请求 60s（`HTTP_TIMEOUT_MS`），模型目录 30s（`MODELS_TIMEOUT_MS`）。

### 1.3 业务成功与错误码

常量定义见 `packages/core/channels/loomy/src/upstream.ts` 的 `OK_CODE` / `AUTH_ERROR_CODE` /
`BAD_REQUEST_CODE`（`AUTH_ERROR_CODE` 是模块私有常量，不对渠道外导出）。

```
OK_CODE          = '000000'   业务成功
AUTH_ERROR_CODE  = '100002'   登录失效 —— 收到它不得重试
BAD_REQUEST_CODE = '100001'   参数错误（如未知 task key）
```

**Loomy 的业务失败以 HTTP 200 返回业务码**，带 `code` 的响应成败只能读 `code`。
只看状态码会把「登录已失效」误判成成功。

**`GET /api/v1/models` 例外**：新格式没有业务信封，HTTP 200 即有效，不判 `code`。

响应信封：`{ code, desc | message, data }`（`desc` 优先于 `message`）。

---

## 2. 认证

### 2.1 登录路径

`login()` **只有手机验证码一条路**（两步）：

| 环节 | 端点 | 输入来源 | 状态 |
|---|---|---|---|
| **验证码发码** | `POST /login/phone/sendMsgCode` | 控制台输入卡 / `LOOMY_PHONE` | `[实测]` 2026-10-22 真机跑通（返回 `msgid`） |
| **验证码换 session** | `POST /login/phone/checkCode` | 控制台输入卡 / `LOOMY_SMS_CODE` + `LOOMY_SMS_MSGID` | `[实测]` 2026-10-22 真机跑通（入池 + 额度 4999） |

输入来源两条路（渠道先试 `options.requestInput`，拿不到再回落环境变量）：

| 变量 | 第一步 | 第二步 | 说明 |
|---|---|---|---|
| `LOOMY_PHONE` | 必填 | 必填 | CLI 用；控制台从输入卡拿 |
| `LOOMY_SMS_CODE` | — | 必填（6 位验证码） | CLI 用；控制台从输入卡拿 |
| `LOOMY_SMS_MSGID` | — | 必填（第一步输出） | CLI 用；**控制台不需要** —— 同一次调用里 `msgid` 在内存里 |

发码失败的常见原因：手机号格式不对（要 11 位大陆号）、发码过于频繁（上游限流）。
`msgid` 有效期与验证码同步（300 秒），超时需重新发码。

> **本仓不实现的两条路**（微信扫码 / 账号密码）在代码里没有对应实现，
> 不要照着重写（尤其别再引入 `LOOMY_PASSWORD` / `LOOMY_LOGIN_ID`）。

### 2.2 必需请求头清单

#### 2.2.1 chat 端点

`POST /api/v1/chat/completions`。

| 头名 | 值来源 | 是否鉴权 | 刷新时机 | 备注 |
|---|---|---|---|---|
| `Authorization` | `Bearer <session>` | **是**（chat 只认它） | session 过期后重新登录（**无 refresh 端点**） | `Bearer ` 前缀**必需**，实测无前缀回 `100002 缺少 token` |
| `token` | `<session>` | **是**（业务端点只认它；chat 两个都发） | 同上 | 官方客户端在 session 模式下也是两个都发 |
| `Accept` | 常量 `text/event-stream` | 否 | — | `[参考]` 实现发的是 `application/json` → **待真机确认** |
| `Content-Type` | 常量 `application/json` | 否 | — | — |
| `traceparent` | `00-<32 hex>-<16 hex>-01`，**每请求新生成** | 否（链路追踪） | 每请求 | `[参考]` 标注为**必需**（缺失会挂死到超时）；本仓 2026-10-19 端到端**未发也跑通** → **待真机 A/B 复核** |
| `loomy-version` | 常量 `0.9.39`（官方客户端版本号） | 否（网关只检查它存在） | — | `[参考]` 0.9.39 为官方 CDN 实测最新版（2026-11-14）；已对齐 |
| `X-Loomy-Request-Purpose` | 无图 `chat.message`；**请求体带图片分片时 `kb.vision`** | 否（服务端按用途**路由链路**并记账） | 每请求 | attribution 五头之一，经 `buildChatHeaders` 钩子按请求体取值（见 §3.3 ③、§2.2.2） |
| `ChatId` / `MsgId` / `TurnId` | `chat-<uuid>` / `msg-<uuid>`，**每请求新生**（`TurnId`=`MsgId`） | 否（会话关联） | 每请求 | attribution 五头；会话级稳定 + 每请求新 msgid 会被判同对话并发/重放（偶发 409，生态实测） |
| `InvokeOrigin` | 常量 `user` | 否 | 每请求 | attribution 五头之一 |

#### 2.2.2 attribution 头与思考开关实测（2026-11-19）

同一 prompt 交错真机 A/B（baseline / +attribution 五头 / `/no_think` 前缀 /
`reasoning_effort=none` / `enable_thinking=false`+`chat_template_kwargs`）：

- **生成相位 TPS（40-58 tok/s）对五种形态全部不敏感** —— 速度由上游推理排队支配，
  请求头/字段改不动它；与生态实测一致（首包 7~100s 随机波动，换网关不会更快）。
- **思考关不掉**：三种关思考手段全部压不掉 reasoning token（每请求 100-301）。
- 小 `max_tokens` 会被思考吃穿：上限 300 时 completion 恰好打满 300（其中 reasoning
  226-301），正文被截 → `max_tokens` 按目录上限拉满（只抬高不压低，计费按实际用量）。

#### 2.2.3 账号端点（HMAC-SHA1 签名）

| 头名 | 值来源 | 是否鉴权 | 刷新时机 | 备注 |
|---|---|---|---|---|
| `Authorization` | `account {akId}:{sig}` | **是** | 每请求 | 前缀是 `account`，**不是** `Bearer` |
| `Date` | UTC 字符串 | **是（参与签名）** | 每请求 | 必须与签名串里的是**同一个字符串** |
| `Nonce` | uuid4 | **是（参与签名）** | 每请求 | 同上 |
| `Content-Type` | `application/json` | **是（参与签名）** | — | — |
| `Content-MD5` | `base64(md5(body 的 utf8 字节))` | **是（参与签名）** | 每请求 | **body 为空则不发该头**，且签名串该段为空串 |

**两套认证头（本渠道最容易踩的坑）**：

- 业务端点（`/models`、`/points/*`、`/onboarding/*`）只发 `Accept: application/json` + `token`；
- chat 端点两个都发（`Authorization: Bearer` + `token`）。

`/chat/completions` 只认 `Authorization: Bearer`，而 `/models`、`/points/*`、
`/onboarding/*` 只认 `token`。实测交叉验证：带错的那个 → HTTP 200 + `{"code":"100002","desc":"缺少 token"}`。

`Bearer ` 前缀**必需**：实测无前缀同样回 `100002 缺少 token`。
chat 端点两个都发是因为官方客户端在 session 模式下也是两个都发。
业务端点**不发** `traceparent` / `loomy-version`（本仓 2026-10-19 实测目录刷新正常）。

### 2.3 凭据字段

实现见 `packages/core/channels/loomy/src/cred.ts:56-71`。

| 字段 | 必需 | 说明 |
|---|---|---|
| `access_token` | 是 | 讯飞 `session`，**32 位小写 hex** |
| `userid` | 是 | 讯飞用户 id，**18 位数字串** |
| `phone` | 是 | 绑定的手机号（11 位） |
| `nickname` | 否 | Loomy 无昵称接口，缺省时 UI 回退到账号 id |
| `expires_at` | 否 | **毫秒时间戳字符串**，由登录时刻 + 14 天**本地推算** |

`access_token` 字段名**必须**是这个。

### 2.4 账户请求信封

实现见 `packages/core/channels/loomy/src/cred.ts:206-218`。

```json
{
  "base": {
    "appid": "GM3LOOMY",
    "modelid": "Web",
    "version": "1.0.0",
    "devid": "web",
    "ua": "Loomy|Desktop|Electron|macOS",
    "traceid": "<32 位 hex = uuid4 去连字符>"
  },
  "param": { ... }
}
```

`ua` 硬编码 `Loomy|Desktop|Electron|macOS`，**客户端在 Windows 上发的也是这个值，照抄不要改**。
`traceid` 每次调用重新生成。

`LOOMY_SESSION_TTL_SECONDS = 1_209_600`（14 天）：服务端只声明有效期，响应不带到期时间戳，
凭据的 `expires_at` 由本地按此推算。

### 2.5 登录流程：手机验证码（两步）

```
1. sendPhoneLoginCode(phone)  → { msgid }
2. loginByPhoneCode(phone, mcode, msgid) → session + userid + phone
```

| 步骤 | URL | param |
|---|---|---|
| 1 | `/login/phone/sendMsgCode` | `{ "ccode": "86", "phone", "expire": 300 }` |
| 2 | `/login/phone/checkCode` | `{ "ccode": "86", "phone", "mcode", "msgid", "expire": 1209600 }` |

**两步的绑定关系**：第 2 步必须带第 1 步返回的 `msgid`（上游用它把「这次发的码」和「这次校验」配对）。
故本渠道把发码结果打进错误信息里交给用户（CLI 下不能吞掉，否则第二步无从下手）。
`expire: 300` 是验证码有效期；`expire: 1209600` 是**要申请的 session 有效期**（14 天）。

`session` 是唯一的凭据（32 位小写 hex），响应里还会带 `userid` 与 `phone`。

### 2.6 本仓不实现的登录路（参考）

微信扫码与账号密码两条路**本仓不实现**（判据见 §2.1）。

> 以下为**参考实现的观察，本仓未核**（无实现、`reference/` 未 clone），不作为实现依据：
> 其实现者记录「授权页每次加载生成新 uuid，长轮询认 uuid 而非 state」「回调页线上 404，
> 只能让用户粘回地址栏链接」。恢复这两条路之前需自行真机验证。

### 2.7 签名算法（逐字节复刻客户端）

实现见 `packages/core/channels/loomy/src/cred.ts:150-204`。

**Python 标准库完全可以实现**（`hashlib` / `hmac` / `base64` / `uuid` / `email.utils`，无需第三方）。

#### 2.7.1 签名字符串（9 段，`\n` 连接）

```
{METHOD}\n{ESCAPED_PATH}\n{ESCAPED_QUERY}\n{Content-MD5}\n
{Content-Type}\n{Date}\n{Nonce}\n{SignedHeaders}\n{CanonicalizedHeaders}
```

**后两段在本项目恒为空串**，故最终字符串**以两个换行结尾**。
这是 `join('\n')` 在 9 个元素上的自然结果，**不要「顺手」去掉尾随换行**。

#### 2.7.2 各段构造规则

1. **`{METHOD}`**：大写（`POST`）
2. **`Content-MD5`**：`base64(md5(body_utf8_bytes))`
   **空 body 返回空串**（而不是空串的 md5）
3. **`ESCAPED_PATH`**：
   - 补前导 `/`；若长度 > 1 且以 `/` 结尾则剥掉末尾 `/`
   - 按 `/` 切段，**逐段**做 RFC3986 转义，再拼回
   - 空段保留为空（不丢弃）
4. **RFC3986 转义**：`encodeURIComponent` + 补转 `! ' ( ) *`
   - Python 等价：`urllib.parse.quote(seg, safe='')` —— **完全一致**
5. **`ESCAPED_QUERY_STRING`**：
   - `key=value` 用 `&` 连接，**不排序**（保持传入顺序）
   - key 与 value **都**转义
   - `null` / `undefined` 值转成空串
   - 无 query 时为空串
6. **`Content-Type`**：`application/json`（默认值）
7. **`Date`**：**UTC 字符串**
   - Python：`email.utils.formatdate(usegmt=True)` → `Wed, 08 Oct 2026 12:34:56 GMT`
8. **`Nonce`**：**UUID** —— 带连字符的 `str(uuid.uuid4())`
9. **`SignedHeaders` / `CanonicalizedHeaders`**：本项目**恒 `''`**
   - 这只在「账号端点**不发任何 `x-*` 自定义头**」时成立。
     参考实现是**通用**的：收集全部 `x-` 前缀头 → 小写排序 → `SignedHeaders` 用 `;` 连接，
     `CanonicalizedHeaders` 拼成 `k:v\n` 行并去掉尾部换行。
     **将来给账号端点加 `x-*` 头时，必须同步实现 canonical 化，否则签名失配。**

#### 2.7.3 签名与请求头

```python
signature = base64.b64encode(
   hmac.new(secret.encode('utf-8'), string_to_sign.encode('utf-8'), hashlib.sha1).digest()
).decode('ascii')
```

请求头：
```
Authorization: account {accessKeyId}:{signature}     ← 前缀是 account，不是 Bearer
Date: <与签名时同一个 UTC 字符串>
Nonce: <与签名时同一个 UUID>
Content-Type: application/json
Content-MD5: <base64 md5>                            ← 仅当 body 非空时才带
```

**认证头前缀是 `account`**（`account {ak}:{sig}`），**不是** `Bearer`。

**body 必须先序列化一次，签名与发送共用该字符串**：二次序列化会改变字节
（键序、空格），签名随即失效。Python 对应做法：
```python
body_str = json.dumps(body, separators=(',',':'))
# 签名用 body_str；发送时直接传 body_str.encode()，不要让 requests 重新序列化 dict
```

#### 2.7.4 密钥来源

取值见 `packages/core/channels/loomy/src/cred.ts:22-24`。

```
accessKeyId     = <讯飞 AccessKey id>
accessKeySecret = <讯飞 AccessKey secret>
appId           = 'GM3LOOMY'
```

取值见 `src/cred.ts`（随客户端分发 + AES 混淆的公开常量），本文件不复制取值。

**AccessKey 的定位**：它只用于**讯飞账号**端点的 HMAC-SHA1 签名（登录链路）。
业务与推理端点用的是用户登录后的 `session`，与 AccessKey 无关。
故 AccessKey 泄露不涉及任何用户数据（官方也只是「随客户端分发 + AES 混淆」）。

---

## 3. 对话请求

### 3.1 请求体

```json
{
  "model": "<模型 id，如 spark-x>",
  "messages": [ ... ],
  "stream": true,
  "max_tokens": <number>,
  "temperature": <number>,
  "stop": [ ... ],
  "reasoning_effort": "<档位>",
  "tools": [ { "type": "function", "function": { "name", "description", "parameters" } } ]
}
```

- `system` 提示词拼为 `messages[0]` 的 `{role:'system', content}`
  （ 必须**先拼再放进对象**，不要依赖「后面的键覆盖前面」的隐式行为）
- 所有可选字段用**条件展开**（`undefined` 时不发该键），不是发 `null`

### 3.2 必需请求头

```
Accept: text/event-stream
Content-Type: application/json
Authorization: Bearer <session>
token: <session>
```

完整清单（含 `traceparent` / `loomy-version` 与账号端点表）见 **§2.2**。

### 3.3 特殊约束

**① `reasoning_effort` 必须校验档位在该模型的 `efforts` 内**

-  **不能靠 HTTP 状态码判断该字段是否生效**：实测传 `reasoning_effort` /
   `reasoningEffort` / `thinking` 三种名字**都返回 200** —— 服务端对未知字段静默忽略
- 校验不过时**静默不下发**（退回服务端默认档）
- DSH 会把用户选的档位直接透传，给一个远端不认的值比不给更糟

**② 思考档位表来自远端**（`GET /models` 下发 `reasoning_efforts` +
`default_reasoning_effort` + `reasoning_catalog_version`）

-  档位缺失时**不写这两个键**（而不是写空数组）
- 档位 id → 中文展示名映射（**必须与官方 IDE 一致**；Loomy 基于 **opencode** 构建）：
  `none→关闭思考`、`minimal→最小`、`low→低`、`medium→中`、`high→高`、`xhigh→极高`、`max→最大`
-  **默认档位用本插件自己的 `high`，不采信远端的 `default_reasoning_effort`（它声明的是 `low`）**
-  默认档必须落在该模型的 `efforts` 内

**③ 图片输入：缺的不是能力，是用途头**

- 能力标记来自远端 `capabilities.input_modalities` 含 `image`；**过滤判据是 `type === 'chat'`，
  不能看 `input_modalities`**
- **但只有能力标记不够**：服务端按 `X-Loomy-Request-Purpose` 决定请求走哪条链路。
  本机真机 A/B（2026-11-25，64×64 纯红 PNG，`deepseek-v4.1-flash`，仅改这一个头）：
  - 发 `chat.message` → `prompt_tokens` **63**（图片没进上下文），答「无法确定」
  - 发 `kb.vision` → `prompt_tokens` **137**，答「红色」
- 故 `buildChatHeaders` 读网关传入的已序列化请求体，命中 `image_url` 分片时发 `kb.vision`
  （判定函数 `hasImagePart`）；`kb.vision` 也是官方客户端为带图请求选取的路由，
  计费归属与之一致
- 离线兜底条目不声明图片能力（宁可少报）

---

## 4. 流式响应（标准 OpenAI 兼容）

（2026-09-26 实测）：`data:` 帧 + 空 `data:` 终止帧，
思考在 **`delta.reasoning_content`**，**无加密、无信封、无格式转换**。

**业务失败也可能以 HTTP 200 + SSE 内嵌错误帧返回**。

空闲超时：首 token / chunk 间隔各 120_000 ms。

---

## 5. 模型目录

**对外模型面**由统一模型注册表决定：随包表 `packages/core/gateway/models.json` 是在册全集，
顶层 `expose` 决定对外开放哪些模型，默认只开放 `deepseek-v4.1-flash`。归属文档是
[MODEL-CATALOG.md](../../MODEL-CATALOG.md) 与 [POOL-ARCHITECTURE.md](../../POOL-ARCHITECTURE.md) §2。

**本渠道在注册表里的声明**（在册全集 23 条的 `channels` 段；用户文件 `~/.modelmux/models.json`
按条目覆盖规格）：`deepseek-v4.1-flash` → `deepseek-v4.1-flash-1214`、`glm-5.3-flash` →
`GLM-5.3-Flash`（带渠道级窗口 1048576）、`hy4flash` → `Hy4-Flash`、`qwen3.8-flash` →
`qwen3.8-flash`。`channels` 段只声明上游 id（可带渠道级窗口），不是本渠道的模型清单——
清单的实时来源是上游目录；对外的 `contextWindow` / `maxOutput` 由注册表的模型级条目给。

**上游 id 以注册表声明为兜底**：请求下发时优先问 `catalog.resolveModel()`，目录不认时回落
注册表，且回落值必须仍在当前目录里（`packages/core/gateway/src/pool/model-pool.ts:19`）。
2026-12-18 刷新目录时，`deepseek-v4.1-flash` 的上游 id 是 `deepseek-v4.1-flash-1214`；
旧名 `DeepSeek-V4.1-Flash` 会被上游当作另一个请求的模型回包（HTTP 200，响应 `model` 为
`spark-x2.6`，见 PR #480）。

**渠道隐藏标记**：`hiddenModelIds()` 并集读用户表 `<root>/channels/<cid>/models.json` 与随包快照
（`packages/core/gateway/src/runtime/channel-models.ts:113-124`），随包快照缺失时按空集处理。
本渠道没有随包快照，`catalog.exposedIds()` 只撤下带 `hidden` 标记的条目（含指向它的别名）。
它与统一注册表的 `expose` 是两套标记，对外开放与否以注册表的 `expose` 为准。

### 5.1 拉取

```
GET https://loomyad.xunfei.cn/api/v1/models
Accept: application/json
token: <session>
```

**必须用 `token` 头**（业务端点），不是 Bearer —— 带错会得到 `100002 缺少 token`，
表现为「模型列表永远停在兜底表」。超时 30_000 ms。

HTTP 200 且 `data` 是数组（顶层无 `code`）即有效；`{code:"000000", data:{models:[...]}}`
老格式仍解析（`parseModelsResponse`）。`/models` 不走 `businessCall` 的业务码判定。

### 5.2 响应字段名

| 远端字段 | 用途 |
|---|---|
| `id` | 模型 id |
| `name` | 展示名（三种括号风格混用，需规范化） |
| `type` | 过滤判据，只保留 `'chat'` |
| `context_length` | 上下文窗口 |
| `capabilities.reasoning` | 是否支持思考（`=== true`） |
| `capabilities.input_modalities` | 小写化后判含 `image` |
| `reasoning_efforts` | 档位数组（去重、丢弃非法项） |
| `default_reasoning_effort` | 远端声明的默认档位 |
| `reasoning_catalog_version` | catalog 版本哈希 |
| `max_output_tokens` | 单次输出上限（2026-10-23 实测：`spark-x2.6` 131072、`MiniMax-M3` 512000、`DeepSeek-V4.1-Flash` 384000） |

### 5.3 倍率在 `name` 字符串里

**没有独立字段**（实测搜 `credit`/`multiplier`/`price`/`factor`/`rate` 全部 0 命中），
且三种括号风格混用，必须规范化。实测三种：

```
MiniMax M3 （x4.0）        ← 全角括号 + 空格
Qwen 3.8 Max (x12.0)      ← 半角括号
GLM 5.3 Flash(x0.8)       ← 括号紧贴
```

`splitRate`（`src/catalog.ts`）认**两种**形态：
1. 末尾括号：`^(.*?)\s*[（(]\s*(x\s*[\d.]+)\s*[)）]\s*$`（忽略大小写）
2. 已规范化：`^(.*?)\s*·\s*(x\s*[\d.]+)\s*$`（忽略大小写）

只认**末尾**的倍率（中间的括号属于模型名本身）。
本函数**幂等**（单测锁死）。 主体为空（畸形数据）时原样保留。

展示名由 `displayName` 归一成 `{name} · {rate}`（无倍率时不追加分隔符）；倍率进展示名，不进 `description`。

### 5.4 当前目录（2026-12-18 刷新实测）

上游 `/api/v1/models` 共 **9 条**：`deepseek-v4.1-flash-1214`、`spark-x2.6`、`Hy4-Flash`、
`GLM-5.3-Flash`、`qwen3.8-flash`、`seedance-2-0` / `seedance-2-0-fast` / `seedance-2-5`、`auto`。

- `deepseek-v4.1-flash-1214` 是注册表值 `deepseek-v4.1-flash` 的 Loomy 上游 id（§5 开头）
- `spark-x2.6`、`Hy4-Flash`、`GLM-5.3-Flash`、`qwen3.8-flash` 是 `type === 'chat'` 的型号
- `spark-x`、`mimo-v2.5`、`qwen-3.8-max`、`DeepSeek-V4.1-Flash` 不在这次目录里

上游目录只保留 `type === 'chat'`（`src/catalog.ts` 的 `parseRemoteModels`）；`auto` 这类条目是否属于 chat 分类由上游的 `type` 声明决定。
型号的上下文窗口、输出上限与档位见 §8。

2026-12-18 的目录是当前实测记录；后续刷新以 `GET /api/v1/models` 的响应为准。

### 5.5 缓存与离线兜底

实现见 `packages/core/channels/loomy/src/catalog.ts:266-296`（刷新）与 `:322-333`（触发）。

清单来源是远端目录缓存 `<root>/channels/loomy/cache/models.json`（`fetched_at` 记录拉取时刻）。只缓存真实远端目录（成功结果 5 分钟、失败/空结果 30 秒冷却），兜底条目每次现算；失败/空结果保留上一次快照。

**回退来源**：本渠道包没有随包 `models.json`，构建产物 `dist/models/` 下也没有 `loomy.json`。新装未拉到时 cache 不存在；离线兜底读 `<root>/channels/loomy/models.json`（用户表）；它由 `ensureChannelModels` 从本渠道包根 / bundle 随包快照浇种，两处都不存在时按空表处理。旧安装残留的用户表仍会被读到（本机旧表的 `fetched_at` 是 2026-11-02，`source: seed`）。
统一注册表的 `channels.loomy` 声明是模型池层的候选兜底（[MODEL-CATALOG.md](../../MODEL-CATALOG.md) §5），不是本渠道目录的离线回退。

---

## 6. 额度查询

### 6.1 两个积分池

定义见 `packages/core/channels/loomy/src/billing.ts:15-28`。

- **永久积分**：注册奖励 5000 + 新手任务 10000（`balance`）
- **每日赠送池**：每天 5000，**消耗后不回补**（`dailyBalance`）

实测（2026-09-26）：
```
balance: 15000            ← 永久
dailyBalance: 4992        ← 每日池余额 = dailyQuota(5000) - dailyConsumed(8)
availableBalance: 19992   ← 两者之和
```

### 6.2 查余额（**只读**）

```
GET https://loomyad.xunfei.cn/api/v1/points/records?pageNo=1&pageSize=1&recordType=all
Accept: application/json
token: <session>
→ data: { balance, dailyBalance, availableBalance, dailyQuota?, dailyConsumed?, dailyCycleDate? }
```

**用 `points/records` 而不是 `first-login`**：后者是**写**端点，
在「打开面板」这种高频路径上调用会意外触发签到。

`balance` 是核心字段：没有它就说明响应形状不对，不编造数字，返回 `null`。
`total` 用 `availableBalance`，缺失则 `permanent + daily`。

### 6.3 每日额度重置（写，幂等；本渠道的签到）

```
POST https://loomyad.xunfei.cn/api/v1/points/first-login
Accept: application/json
token: <session>
Content-Type: application/json
body: {}
→ data: { alreadyProcessed, currentBalance, permanentBalance, dailyBalance,
         dailyQuota, dailyConsumed, dailyCycleDate, registerReward, ... }
```

**`dailyQuota` 只在 `first-login` 的响应里**，`points/records` 不返回它（实测后者
`dailyQuota=undefined`）—— 故 `mx bill` 的「每日赠送」总量在日常查询里取
`dailyBalance + dailyConsumed` 兜底，**不要硬编码 5000**。

**幂等判据是响应体的 `alreadyProcessed`**，故已处理映射成 `already-claimed`
而**不是** `completed`。语义是「触发每日额度重置」，**不是「+5000 积分」**：
`dailyBalance = dailyQuota - dailyConsumed`，消耗后不回补。

**2026-10-22 实测**：`dailyQuota=5000`、`dailyConsumed=4022`、`dailyBalance=978`；
连调两次前后 `points/records` 完全一致（**幂等已验**）。

**谁调它（两个入口，都不需要手动命令）**：

| 入口 | 时机 | 失败处理 |
|---|---|---|
| 登录成功 | `cred.login()` 第二步换到 session 后顺手调一次 | 仅 warn，不影响登录结果 |
| **自动签到调度器** | 网关 running 后启动一轮 + 每 30 分钟一轮（`auth/auto-signin.ts`） | 计一次失败，连续 3 次当日熔断 |

签到**没有 CLI 动词**：它是内置能力，`mx start` 起来就自动跑；台账（`state/signin.json`）
保证一天只打一次，结果在 `mx status` 的「签到（本地记录）」一行可见。

**按账号执行**：本渠道声明 `signin.perAccount = true` —— 奖励是**按账号**
独立的（每日赠送、一次性新手任务各自一份），故调度器会**逐个账号**用各自的凭据调用
`claim({ credential })`，门禁用**账号级**台账、熔断也按账号计数。
若只对「当前生效账号」执行、台账按渠道记，一旦某账号领过就会把同渠道其余账号当天
全部跳过（实测：4 个账号里 3 个的新手任务一直没领）。

**`ok` 判据 = 两件事都成**：每日额度重置成功**且**新手任务那步没抛错。
若 `ok` 只看每日重置，新手任务瞬时失败也会被记成「今天已处理」，当天不再重试、
白丢一次性 10000 分（2026-10-28 实测：4 个账号里有 1 个这样漏掉，单独重跑立刻成功）。

### 6.4 新手任务

实现见 `packages/core/channels/loomy/src/billing.ts:30-39`。

```
GET  /api/v1/onboarding/tasks            → { tasks: {8个key: bool}, earned, total }
POST /api/v1/onboarding/tasks/complete   body { key } → { alreadyCompleted, balance }
```

上报 body **只有 `key`** —— 无设备指纹、无版本号、无渠道号。

**服务端不校验前置行为（决定性实测）**：2026-09-26 用本机账号对 8 个任务逐个发
`POST /complete`，全部返回 `{"code":"000000","data":{"alreadyCompleted":false,"balance":N}}`，
余额 0 → 10000，**没有真的发对话、没有真的生成 PPT、没有真的装技能**。
完成条件全部在**客户端本地判定**，服务端只做「幂等置位 + 加分」。
故本实现是**纯 API 直领**，一个模型 token 都不花。

**不采信服务端 `earned`**，按本地表现算。

**任务 key → 积分**（顺序即执行顺序）：

| key | 积分 | 标题 |
|---|---|---|
| `first_message` | 500 | 发送你的第一条消息 |
| `pick_skill` | 1000 | 试试选择一个技能 |
| `generate_ppt` | 1500 | 生成第一份 PPT |
| `set_schedule` | 1000 | 设置定时任务 |
| `install_skill` | 1500 | 在技能广场安装一个技能 |
| `configure_remote` | 1000 | 配置远程控制 |
| `create_soul` | 1500 | 创建你的第一个搭子 |
| `share_soul` | 2000 | 把搭子分享给朋友 |

合计 10000。领取**串行**逐个完成；已完成的**跳过不发请求**；
任一任务收到 `100002` 时**立即抛出**，不再对后续任务发请求。

---

## 7. 特殊机制

- **`refresh()` 语义与其余 provider 根本不同**：Loomy 没有任何 refresh 端点，
  故 `refresh()` / `refreshAccountCredential()` 只做**有效性探测**（调一次轻量只读端点），
  失效时抛 `RefreshTokenExpiredError` 让 UI 显示「凭证过期，请重新登录」，**不假装续期成功**
- **探测端点选 `GET /points/records?pageNo=1&pageSize=1&recordType=all`**：
  它是最便宜的只读端点（不消耗积分、不产生任何副作用）；
  `pageNo` / `pageSize` **必须 camelCase**（上游只认 camelCase）
- **刻意不使用 `RefreshScheduler`**：那个调度器的存在意义是「在凭据过期前提前触发续期」。
  Loomy 无法续期，武装它只会得到「1 小时后触发 → 探测 → 必然抛错 → 调度器停止」这一串无意义动作
- **`refreshAll` 只探测已过期的账号**，但仍做一次有效期对账
  —— 账号池的 `expiresAt` 是 UI 唯一的显示依据，若不更正，明明有效的账号会一直挂着红字「已过期」
- **登录后立即调 `POST /points/first-login`**（唯一登录路登录后即调，失败仅 warn）
  失败**不影响登录**
- 账号端点的鉴权错误码与业务端点不同（实测 `020002` 也是登录态问题），
  对本模块而言都是「这次调用失败」，直接透传 `desc` 即可

## 8. 模型窗口规格

上游 `/api/v1/models` **逐型号下发** `context_length` 与 `max_output_tokens`（[实测] 2026-10-23）——
渠道两个都读上游；上游没给的字段才回落 `<root>/channels/loomy/models.json` 的规格行（无规格行时 `contextWindow` 记 0、不写输出上限）。

| 型号（2026-10-23 目录） | 上游上下文 | 上游最大输出 |
|---|---|---|
| `spark-x2.6` | 1048576 | 131072 |
| `spark-x` | 1048576 | 65536 |
| `deepseek-v4.1-flash` | 1048576 | 384000 |
| `minimax-m3` | 1048576 | 512000 |
| `glm-5.3-flash` / `mimo-v2.5` | 1048576 | 131072 |
| `kimi-k2.6` | 262144 | 65536 |
| `qwen-3.8-max` / `qwen3.8-flash` | 1000000 | 65536 / 131072 |

表中 `deepseek-v4.1-flash`、`spark-x` 等旧名会被后续目录改写：2026-12-18 目录里该型号是 `deepseek-v4.1-flash-1214`（见 §5.4）。

思考强度：上游 `reasoning_efforts` = `[none,low,medium,high,xhigh]`（远端 `default_reasoning_effort=low`，
渠道**刻意不采信**，见 `src/catalog.ts`）。

**已知分歧**：`spark-x` 的**上下文**上游声明 1048576，而讯飞官方规格是 262144 ——
**以上游为准**（这条渠道实际能吃多少以它自己为准）。分歧是 2026-10-23 对 `spark-x` 的观察，该型号不在 §5.4 的当前目录里。

**deepseek-v4.1-flash 缓存命中率**：usage 带 `prompt_tokens_details.cached_tokens`
（形态② OpenAI），14 天全量加权命中率实测 **98.4%**（13224/13674 条带缓存字段）；
窗口与输出上限见表（2026-10-23 上游 `context_length` 1048576 / `max_output_tokens` 384000）。
口径与公式见 [CACHE-HIT-RATE.md](../../CACHE-HIT-RATE.md) §5.1 / §6。

**glm-5.3-flash 供给实测（2026-11-14）**：上游 `GLM-5.3-Flash`——`context_length`
1048576 / `max_output_tokens` 131072 / 倍率 x0.8；缓存形态与 deepseek 同渠道口径
（`prompt_tokens_details.cached_tokens`，见 §5.1 表）。

---

## 9. 使用与实测

### 9.1 登录方式

`mx login loomy` **只有手机验证码一条路**，两步（详见 §2.1）：

```powershell
# 第一步：发码（CLI 会把 msgid 打在输出里）
$env:LOOMY_PHONE = "138xxxxxxxx"
mx login loomy
#   → SMS code sent to 138xxxxxxxx. Re-run with LOOMY_SMS_CODE=<code> LOOMY_SMS_MSGID=<msgid> ...

# 第二步：带验证码 + msgid 重跑（验证码 300 秒内有效）
$env:LOOMY_SMS_CODE = "123456"
$env:LOOMY_SMS_MSGID = "<上一步输出的 msgid>"
mx login loomy
#   → [login] done: 登录成功，账号已入池。
```

> 第一步「失败」是设计的一部分：发码本身成功，只是需要第二步才能换到 session。
> 环境变量只在当前终端有效；开新终端要重新设置。

### 9.2 推荐模型

下表是当时的实测记录（倍率见 §9.5）；当前目录见 §5.4，型号是否开放由注册表 `expose` 决定。

| 模型（池 id） | 结论 | 等级 |
| --- | --- | --- |
| `loomy/spark-x` | **倍率 0（免费）** —— chat 首选；注意它是**思考型**模型，冷启动首字慢（见下） | `[实测]` |
| `loomy/qwen3.8-flash` / `loomy/GLM-5.3-Flash` | 倍率 0.8 | `[实测]` |
| `loomy/qwen-3.8-max` | 倍率 12.0 —— **禁用于自动化测试** | `[实测]` |

### 9.3 spark-x 的延迟构成（2026-10-22 实测）

`spark-x` 是思考型模型，`upstreamMs`（= **上游首字耗时**）差异极大：

| 场景 | 首字耗时 |
|---|---|
| 冷启动（首次带工具集，DSH 的 61 工具 / 38,915 prompt tokens） | **24,921 ms** |
| 同一 payload 走 `catpaw/longcat-2.0` 对照 | 4,788 ms |
| 热（同工具集、前缀缓存命中） | 3,352–4,295 ms |

**结论**：慢在上游 prefill，不在网关（网关侧从首字到流结束约 3.4s）。
工具集或上下文一变缓存即失效，会重新吃 ~25s 冷启动。
**交互式对话建议换在册免费渠道（如 `workbuddy/deepseek-v4.1-flash`，首字 1.3–1.9s）**；
spark-x 适合不在乎延迟的批量任务。

另注：`max_tokens` 太小时（如 64）正文可能为空 —— 思考 token 把预算吃光了，
`finish_reason` 会是 `length`，属正常行为不是缺陷。

当前目录的免费档是 `loomy/spark-x2.6`（缓存命中率口径见 [CACHE-HIT-RATE.md](../../CACHE-HIT-RATE.md) §5.1）；`deepseek-v4.1-flash-1214` 是注册表里 `deepseek-v4.1-flash` 的 Loomy 上游 id。

### 9.4 已知限制

- **池内账号少**：账号被判 `error` 后**没有备选可切** —— 网关日志记
  `all pool candidates failed (loomy/spark-x, tried loomy)`，回 503 `not_authenticated`（当时池内只有一个账号）。
  恢复靠重新 `mx login loomy` 收码入池，或补第二个账号。
- **session 14 天到期**：无 refresh 端点，到期只能重新收码登录。

### 9.5 积分经济性（倍率会烧每日池）

每日池 **5000 分/天**（`dailyQuota=5000`，见 §6.3），**按模型的倍率扣**。
额度周期由 `billing.quotaPeriod()` 声明（Web 账号池卡片直接显示「每天签到送 5000 积分」，
刷新时刻不进文案、只走 `resets_at` 供冷却判定）；
用完 → 账号进**冷却**（`health: "cooldown"`），不再显示「不可用」。

**重置时刻按本机时区的次日 0 点**（`billing.ts` 的 `nextLocalMidnight`）：本机为
UTC+8 时即北京 0 点。改本机时区会改变这个时刻，而上游窗口固定按北京 0 点切分。

| 模型 | 倍率 | 5000 分能跑多久 |
|---|---|---|
| `loomy/spark-x` | **0** | **不扣分**（可无限跑） |
| `loomy/glm-5.3-flash` / `loomy/qwen3.8-flash` | 0.8 | 约 6250 单位 |
| `loomy/deepseek-v4.1-flash` | **2** | 约 2500 单位 |
| `loomy/qwen-3.8-max` | **12** | 约 417 单位（**禁用于测试**） |

倍率是 2026-10-22 实测值；当前目录见 §5.4，模型是否开放由注册表 `expose` 决定（§5 开头）。

**交互式客户端（DSH）默认上下文很大**（带工具时可达 3.9 万 prompt token），
倍率 2 的模型几轮就能烧掉几千分 —— 2026-10-22 实测当天 `dailyConsumed=4022`（就是 DSH
跑 `deepseek-v4.1-flash` 烧的）。**要免费就把交互式会话切到当前免费档（`spark-x2.6`，见 §9.2）。**

### 9.6 环境变量

| 变量 | 作用 |
| --- | --- |
| `LOOMY_ACCOUNT_BASE_URL` | 覆盖**账号域**基址（镜像 / 测试），未设用 `https://account.xfinfr.com`；业务域（`loomyad.xunfei.cn`）无覆盖入口 |
| `LOOMY_MODELS_FILE` | 模型表文件注入：作为候选路径的第一位（缺失再回落 cwd / 包内 / 随包快照，见 §5.5） |

### 9.7 怎么测这个渠道

端到端由 Agent 直连 `http://127.0.0.1:4412/v1` 跑真实会话（验收判据见 [LOGGING.md §10.9](../../LOGGING.md)）：

```bash
mx login loomy           # 登录入池（手机验证码两步，见上）
mx status loomy          # 状态与凭据
mx model loomy --refresh # 目录刷新
mx bill loomy            # 额度与倍率（测试后核对是否扣费）
```

### 9.8 端到端测试覆盖

登录入池 / `mx model loomy --refresh` / 最小对话 / 工具调用往返 / 流式 SSE。

### 9.9 2026-11-25 端到端实测（用途头与图片路由）

同一账号、同一张 64×64 纯红 PNG、`deepseek-v4.1-flash`，**只改 `X-Loomy-Request-Purpose`**
（直连上游，脚本 `.tmp/loomy-vision-ab.mjs`）：

| purpose | HTTP | prompt_tokens | completion | 回答 |
| --- | --- | --- | --- | --- |
| `chat.message` | 200 | **63** | 1479（其中 reasoning 1475） | 「无法确定」 |
| `kb.vision` | 200 | **137** | 56（reasoning 51） | 「红色」 |

结论：图片分片**必须**配 `kb.vision` 才会被编码进上下文；发 `chat.message` 时模型根本看不到图
（两次各消耗 1 积分）。这条同时解释了「目录声明了 vision 却仍读不到图」的现象。

## 10. 参考实现

clone 到 `reference/` 的学习材料（不入库）；结论进本文件。
下表与 `packages/core/channels/loomy/reference/` 下实际 clone 的目录逐条对应。

| 仓库 | 关键文件 | 用途 |
| --- | --- | --- |
| [Patrick130306/loomy2api](https://github.com/Patrick130306/loomy2api) | `loomy2api/account.py`、`loomy2api/signer.py`、`docs/PROTOCOL.md` | 主参照（31★）：额度转 OpenAI 兼容 API；**本渠道手机验证码登录（`/login/phone/*`）的端点与签名依据** |
| [xingluoyuankong/loomy2api](https://github.com/xingluoyuankong/loomy2api) | `loomy2api/account.py`、`loomy2api/wechat.py`、`docs/CLIENT-LOGIN.md` | **历史参照**：多账号池 + Web 面板 + 防风控；其 `docs/CLIENT-LOGIN.md`（客户端 asar 实抓）是微信扫码登录的对照源，现仅作逆向结论存档（本渠道已无微信路） |
| [xxhhlk/loomy2api](https://github.com/xxhhlk/loomy2api) | `README.md` | 接口结构参考：端点、鉴权形状、请求/响应结构 |
| [wangliangdong/loomy2api](https://github.com/wangliangdong/loomy2api) | `auth_browser.py`、`credit.py` | 反面对照样本（13★）：容器内 Chromium + noVNC 走**网页**登录（手机号 + 短信），抓 `loomy_web_session` **Cookie** —— 是**另一族凭据**（Cookie 而非 account API 的 session），本渠道不采纳；其「Loomy 不签发 refresh token、失效只能重登」的结论与本渠道 §2.3 一致 |

## 11. 已知边界

参考实现有、但本渠道**明确不做**的能力（各自原因）：

| 能力 | 原因 |
|---|---|
| 账号密码登录（`/login/account/getPuKey` + `byPwd`） | **本渠道不实现**：要长期保存明文密码，且需先在讯飞账号中心设密码（参考实现注明**没有设 / 改密端点**）；换来的只是「不用收短信」，不值得 |
| 微信扫码登录（授权页 + 长轮询 + `bind/*` 四步） | **本渠道不实现**：无浏览器环境下注定别扭（授权页每次加载新 uuid、回调页线上 404 只能粘回） |
| 导入桌面客户端已登录 session（`auth-session.json`） | 依赖本机客户端安装目录与本地文件，越出「本渠道自持凭据」的边界 |
| 浏览器自动化扫码（驱动 Chromium 拿 code） | 需要本机浏览器；短信路已实测跑通，无此必要 |
| `/embeddings`、`/images/generations`、`/search/tencent` | 上游有，但本渠道定位是 **OpenAI 兼容对话网关**；我们是否可用、返回形状均未验证 |
| 多账号加权调度（按额度加权 / 会话粘性 / 在途租约 / 模型级冷却） | 共享层目前只有简单轮换 + 连续失败 3 次标 error；本渠道不扩共享层 |
| 思考开关 `enable_thinking` / `chat_template_kwargs.enable_thinking` | 已实测（2026-11-19，§2.2.2）连同 `/no_think` 前缀全部关不掉思考；档位表达保留 `reasoning_effort`，思考成本按实测计入 |
| 积分兑换码（`/points/redemption-codes/redeem`）/ 邀请码绑定（`/points/activation`） | 属运营玩法；且需 campus 设备号 `deviceId`（promotions 侧） |
| 积分流水翻页 + 每模型实际单价统计 | 当前额度只取第一页余额字段；翻页聚合是面板级需求 |
| `pet-work` 平台每日任务（`/api/v1/pet-work`） | 与 `onboarding/tasks` 并存的另一套任务体系，未验证 |
| Anthropic 兼容端点（`/v1/messages`） | 网关只做 OpenAI 兼容 |

**待真机复核清单**（由统一验证流程执行）：

- `traceparent` / `loomy-version` 是否真为必需（`[参考]` 说缺失会挂死到超时，本仓未发也跑通）→ A/B 对照；
- `Accept: text/event-stream`（本仓）vs `application/json`（参考）是否影响上游行为；
- `points/records` 的 `recordType`（本仓）vs `record_type`（参考）命名分歧；
- session 自然过期后的真实表现（业务码 `100002` 还是 HTTP 401/403）；
- 发码频率上限（连续发码是否触发上游限流）。
