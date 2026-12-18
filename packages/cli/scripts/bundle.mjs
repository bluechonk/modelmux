/**
 * 单文件发布构建：把 cli + gateway + 全部渠道打成自包含的 ESM bundle。
 *
 * 为什么需要它：`packages/cli` 的运行时依赖是 workspace 软链，全局安装 / 发 registry 时
 * 软链断裂、包名在 registry 上不存在。esbuild 从唯一聚合点 `src/cli.ts` 沿静态 import
 * 收编整条依赖图，产物里不再有任何外部包引用 —— tarball 自包含，`npm i -g` 直接可用。
 *
 * 随包模型注册表：`<root>/models.json`（规格 + 供给范围 + 上游 id 映射）是**数据**，
 * 运行时 `readFileSync` 读盘 —— esbuild 的 `onResolve` 只拦静态 import 的 `.json`，
 * 对运行时读盘没有命中点（实测内联计数为 0）。所以由本步骤复制到 `dist/models.json`，
 * 共享层按 `import.meta.url` 推导找到它。详见 docs/CONTRACT-TS.md §5.4。
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url)); // packages/cli/scripts
const cliRoot = resolve(here, "..");                  // packages/cli
const repoRoot = resolve(cliRoot, "../..");            // 仓库根
const gatewayRoot = join(repoRoot, "packages", "core", "gateway");
const channelsRoot = join(repoRoot, "packages", "core", "channels");

await build({
  entryPoints: [join(cliRoot, "src/cli.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outfile: join(cliRoot, "dist/cli.bundle.js"),
  banner: { js: "#!/usr/bin/env node" },
  // node: 内置模块自动豁免；external 留空 = 全量内联（零第三方运行依赖）
});

/**
 * 把共享层的模型注册表复制到 `dist/models.json`。
 *
 * 缺表 = 构建失败：源表不存在时运行时模型面为空（`/v1/models` 恒空），
 * 静默通过在 tarball 里发出残缺包，所以这里必须让构建以非零码终止。
 */
function copyRegistry() {
  const src = join(gatewayRoot, "models.json");
  if (!existsSync(src)) {
    console.error(`[bundle] 缺模型注册表：${relative(repoRoot, src)}（模型面会为空，构建失败）`);
    process.exit(1);
  }
  const dest = join(cliRoot, "dist", "models.json");
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
  console.log(`[bundle] 模型注册表已复制 → ${relative(repoRoot, dest)}`);
}

copyRegistry();

/**
 * 把各渠道包根的随包快照复制到 `dist/models/<cid>.json`。
 *
 * 只复制 `models` 非空的快照：bundle 里渠道包根不存在，缺了它 `bundledSnapshotPath()` 会落空。
 */
function copySnapshots() {
  const outDir = join(cliRoot, "dist", "models");
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  let copied = 0;
  for (const entry of readdirSync(channelsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const src = join(channelsRoot, entry.name, "models.json");
    if (!existsSync(src)) continue;
    let models;
    try {
      models = JSON.parse(readFileSync(src, "utf8"))?.models;
    } catch {
      console.warn(`[bundle] 跳过快照（不是合法 JSON）：${relative(repoRoot, src)}`);
      continue;
    }
    if (!Array.isArray(models) || models.length === 0) continue;
    copyFileSync(src, join(outDir, `${entry.name}.json`));
    copied += 1;
  }
  console.log(`[bundle] 随包快照已复制：${copied} 个 → dist/models/`);
}

copySnapshots();
console.log("[bundle] dist/cli.bundle.js built");
