/**
 * `@modelmux/gateway`：各渠道 bridge 共享的 gateway 层。
 *
 * 对外导出各模块，供 bridge 入口与测试按需引入。渠道差异通过 `setChannel()`
 * 注册的 `Channel` 注入 —— 本包不 import 任何渠道模块。
 */

export * as authFlow from "./auth/auth-flow.js";
export * as autoSignin from "./auth/auto-signin.js";
export * as cli from "./app/cli/index.js";
export * as consoleApi from "./http/console/console.js";
export * as daemon from "./app/lifecycle/daemon.js";
export * as gateway from "./http/server.js";
export * as headless from "./app/lifecycle/headless.js";
export * as login from "./auth/login.js";
export * as loginFlow from "./auth/login-flow.js";
// 粘贴兜底的文本识别（授权失败页 / 授权码提取；与渠道无关的字符串启发式）
export * as pasteDetect from "./auth/paste-detect.js";
export type { PastedCallback } from "./auth/paste-detect.js";
// 通用 OpenAI 请求体归一化（与上游无关的形状修复；渠道判据由渠道传入）
export * as openaiNormalize from "./http/wire/openai-normalize.js";
// 文本 token 估算（启发式，±20%）：渠道在上游不返 usage 时用它补 completion_tokens，
// 必须标 `estimated: true`，统计侧据此区分真实值与估算值。
export { estimateTextTokens } from "./http/protocol/count-tokens.js";
export * as paths from "./runtime/paths.js";
export * as portfree from "./http/portfree.js";
export * as report from "./app/cli/report.js";
export * as sseStream from "./http/wire/sse-stream.js";

// 渠道注册表
export {
  setChannel,
  getChannel,
  hasChannel,
  channels,
  channelFor,
  channelCount,
  clearChannels,
  channelCapabilities,
  type ChannelCapabilities,
  type ChannelConfig,
  type Channel,
  type Credential,
  type CredModule,
  type UpstreamModule,
  type CatalogModule,
  type BillingModule,
  type UpstreamConfig,
  type CreditsResult,
  type CreditPackage,
  type LoginUi,
  type LoginInputRequest,
  type StreamTranslator,
  type SigninModule,
  type SigninStatus,
  type SigninOutcome,
  type QuotaPeriod,
  type QuotaSignal,
} from "./runtime/channel.js";

// 原子写盘（含密文件与上游连接配置共用）
export { writeSecretFile, writeJsonSecret, writeJsonFile } from "./runtime/secret-file.js";

// 「本渠道承载不了这类输入」信号（渠道在 buildChatBody / prepareChat 里抛，网关据此换候选）
export { UnsupportedInputError, isUnsupportedInputError } from "./http/chat/errors.js";

// 签到台账（本地记"我们最后一次领到是什么时候"）
export * as signinLedger from "./auth/signin-ledger.js";
export type { SigninLedger, ClaimRecord } from "./auth/signin-ledger.js";

// 账号池（一个渠道下多个账号）
export * as accounts from "./runtime/account-pool.js";
export type { PoolAccount, PoolIndex, AccountHealth } from "./runtime/account-pool.js";

// 远端目录的磁盘缓存（渠道层内 cache/models.json）
export {
  CATALOG_CACHE_FILE,
  catalogCachePath,
  readCatalogCache,
  writeCatalogCache,
  catalogCacheFetchedAt,
} from "./runtime/catalog-cache.js";
export type { CachedModel } from "./runtime/catalog-cache.js";

// 渠道模型表（用户目录的 models.json：首启由随包种子浇种，之后以用户文件为准）
export {
  CHANNEL_MODELS_FILE,
  channelModelsPath,
  channelModelsMeta,
  ensureChannelModels,
  hiddenModelIds,
  readChannelModels,
  readSeedFrom,
  seedChannelModels,
  writeChannelModels,
} from "./runtime/channel-models.js";
export type { ChannelModelEntry, ChannelModelsSource } from "./runtime/channel-models.js";

// 渠道目录里的名字 → 上游 slug
export { resolvePoolModel } from "./pool/model-pool.js";

// 统一模型注册表的按渠道查询（渠道 catalog 用它算「本渠道供哪些池模型」）
export { exposedIdsForChannel, upstreamIdOf } from "./pool/model-registry.js";

// 公共模型池：注册表裸模型名（`expose` 开放）+ 跨渠道候选（按账号池剩余额度排序）
export {
  POOL_MODELS,
  canonicalModelId,
  poolCandidates,
  getChannelModelMeta,
  type PoolModel,
  type PoolCandidate,
} from "./pool/pool-targets.js";

// 对外模型家族（产品面：当前开放哪些模型 + 别名归并 + owned_by）；
// 在册全集与 `expose` 开关的数据源是 `pool/model-registry.ts`
export {
  canonicalOf,
  isClientModelId,
  isPoolModel,
  ownerOf,
  poolExposedIds,
  prefsCanonicals,
  unexposedModelIds,
} from "./pool/model-family.js";
export { poolModelIds, registryModelIds, setExposedModel } from "./pool/model-registry.js";

// 公共模型池的账本（账单已用量 + 失败冷却；落 <root>/pool-usage.json）
export * as poolUsage from "./pool/pool-usage.js";
export type { PoolLedger, ChannelLedger, RefreshResult } from "./pool/pool-usage.js";

// 渠道上下文（调用渠道模块前包一层，让渠道内部的 paths.* 解析到自己的落点）
export { runInChannel, activeCid } from "./runtime/channel-context.js";
// 上游 JSON 的形状守卫与取值助手：7 个渠道包共用，只做类型收窄不解释语义
export { isRecord, asString, asNumber, redactSecrets } from "./runtime/json-shape.js";

// 版本更新检测（只读、每天一次；结果进控制台顶栏的版本胶囊）
export {
  checkForUpdate,
  isNewer,
  startUpdateChecks,
  updateNotice,
  type UpdateNotice,
} from "./runtime/update-check.js";

// 默认值（随注册的渠道而变）
export {
  version,
  defaultAddr,
  defaultUiPort,
  REPO_DEFAULT_ADDR,
  REPO_UI_PREFIX,
} from "./runtime/cli-consts.js";

// 仓库版本常量（全仓唯一版本号，渠道与本层都引用它）
export { VERSION } from "./version.js";

// 服务身份（池路由入口在 pool-targets.ts）
export { serviceName, knownServiceNames, IMPLEMENTATION } from "./http/server.js";

// 落点与凭据路径（渠道模块常用）
export {
  ROOT_DIR_NAME,
  ROOT_ENV,
  FILES,
  SUBDIRS,
  rootDir,
  channelDir,
  rootDirFor,
  channelDirFor,
  channelFile,
  rootFile,
  rootPidPath,
  rootLogPath,
  poolUsagePath,
  cacheDir,
  stateDir,
  debugDir,
  ensureCacheDir,
  ensureStateDir,
  ensureDir,
  rootPrefsPath,
  logPath,
  pidPath,
  prefsPath,
  credentialsPath,
  accountCredentialsPath,
  upstreamPath,
} from "./runtime/paths.js";

// 存储端口：fs 是唯一实现（服务形态已移除），测试可注入替代实现
export type { PoolStore } from "./runtime/pool-store.js";
export { poolStore } from "./runtime/pool-store.js";

// API key 校验端口：组合根注入，未装配 = 放行（每进程告警一次，见 api-key.ts）
export type { ApiKeyGuard, ApiKeyRecord } from "./runtime/api-key.js";
export { setApiKeyGuard, apiKeyGuard } from "./runtime/api-key.js";

// CLI 入口
export { main, usage } from "./app/cli/index.js";
