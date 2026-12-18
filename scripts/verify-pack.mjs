#!/usr/bin/env node
/**
 * 发布包完整性门禁：tarball 必须带齐运行时需要的每个构建产物（见 docs/CONTRACT-TS.md §5.4）。
 *
 * 为什么需要它：`packages/cli/package.json` 的 `files` 白名单是唯一决定发什么的地方，
 * 漏项不会让打包失败。0.1.7 的 tarball 就漏了 `dist/models.json`，运行时 `/v1/models`
 * 恒为空 —— 白名单漏项只能由机械门禁拦。
 *
 * 只在 `npm run build` 之后有意义（`npm test` 里本脚本排在 build 之后）。
 *
 * 怎么跑：`npm run verify:pack`
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliRoot = join(repo, "packages", "cli");
const rel = (p) => `packages/cli/${p}`;

/** `files` 白名单必须包含的条目：bin 入口、模型注册表、按 cid 的模型快照目录、Web 控制台。 */
const REQUIRED_FILES = ["dist/cli.bundle.js", "dist/models.json", "dist/models", "dist/ui"];

let pkg;
try {
  pkg = JSON.parse(readFileSync(join(cliRoot, "package.json"), "utf8"));
} catch (err) {
  console.error(`[verify-pack] 读不了 packages/cli/package.json：${err.message}`);
  process.exit(1);
}

const files = Array.isArray(pkg.files) ? pkg.files : [];
const failures = [];
const check = (ok, message) => {
  if (!ok) failures.push(message);
};

// ── 白名单：漏一项 = 该构建产物不被 npm 收录 ─────────────────────────────────────
for (const entry of REQUIRED_FILES) {
  check(
    files.includes(entry),
    `packages/cli/package.json 的 files 缺少 "${entry}" —— 白名单漏项时该构建产物不会进 tarball`,
  );
}

// ── 模型注册表：必须真的在磁盘上，且能被运行时解析出非空模型表 ──────────────────
const registryPath = join(cliRoot, "dist", "models.json");
if (!existsSync(registryPath)) {
  failures.push(
    `${rel("dist/models.json")} 不存在 —— 先跑 npm run build（bundle 步骤从 packages/core/gateway/models.json 复制）`,
  );
} else {
  let registry;
  try {
    registry = JSON.parse(readFileSync(registryPath, "utf8"));
  } catch (err) {
    failures.push(`${rel("dist/models.json")} 不是合法 JSON：${err.message}`);
  }
  if (registry !== undefined) {
    const models = registry?.models;
    check(
      typeof models === "object" &&
        models !== null &&
        !Array.isArray(models) &&
        Object.keys(models).length > 0,
      `${rel("dist/models.json")} 的 models 必须是非空对象 —— 缺表或空表都会让 /v1/models 恒为空`,
    );
  }
}

// ── 其余运行时构建产物：esbuild bundle、随包渠道快照目录与 Web 控制台静态资源 ──────────
for (const artifact of ["dist/cli.bundle.js", "dist/models", "dist/ui"]) {
  check(
    existsSync(join(cliRoot, artifact)),
    `${rel(artifact)} 不存在 —— 先跑 npm run build（缺失的产物不会随包发布）`,
  );
}

if (failures.length > 0) {
  console.error(`✗ verify-pack：发布包完整性未通过（${failures.length} 项）：`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exitCode = 1;
} else {
  console.log(`✓ verify-pack: files 白名单 ${REQUIRED_FILES.length} 项齐全，运行时构建产物均已就位`);
}
