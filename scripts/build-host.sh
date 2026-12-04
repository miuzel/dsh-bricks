#!/usr/bin/env bash
# 单包双半构建脚本（Phase 2 只产出 host 半边）：core/*.ts + host/*.ts → dist/host.js
#
# 用法：bash scripts/build-host.sh            # 构建（原子发布到 dist/）
#       bash scripts/build-host.sh --check    # 只校验 dist/host.js 是否为当前源码的新鲜产物
#
# 产物：dist/host.js（ESM，可被 cordis loader 以 dsh-bricks/host.js 直接加载）
#
# 为什么用 esbuild 打包而不是 tsc：宿主运行时**不加载 TypeScript**，而 core/ 与 host/ 之间是
# 跨文件的 .ts 相对导入（`../core/index.ts`）。逐文件编译会产出带 `.ts` 后缀的 import 说明符，
# 在 Node ESM 下无法解析；打包成单文件则把这一切收敛为一个入口，并顺带消除「漏拷某个模块」这一类
# 打包事故。`--packages=external` 只把 node 内置与第三方留在外部，插件自身零运行时依赖。
#
# 原子发布（借鉴 dsh-graph g-348 的实测事故）：旧实现先 `rm -rf dist` 再逐步写回，而运行中的宿主
# 每次调用都从 dist/ 现读资产 —— `rm -rf` 到写回之间的窗口里，任何在途轮次都会撞上 ENOENT。
# 现流程：全部产物先落在仓库根内的暂存目录（与 dist/ 同一文件系统），任一步失败则旧 dist/ 一字未动；
# 全部成功后才用一次 rename 切换。因此「构建中」永远不会被读者观察到半个 dist/。
set -euo pipefail
cd "$(dirname "$0")/.."
REPO_ROOT="$PWD"
DIST="$REPO_ROOT/dist"
HOST_BUNDLE="$DIST/host.js"
PROMPTS_DIST="$DIST/prompts"
PROMPTS_SRC="$REPO_ROOT/prompts"
# standalone scripts/ 生成器的模板源码。`core/scripts.ts` 用 `new URL('./script-templates/', import.meta.url)`
# 定位它们，打包后 `import.meta.url` = dist/host.js ⇒ 运行时读 `dist/script-templates/`。
# 漏拷这一目录时 brick_init 必然 ENOENT（缺陷 E 的实测复现），所以它是构建产物的一部分。
SCRIPT_TEMPLATES_SRC="$REPO_ROOT/core/script-templates"
SCRIPT_TEMPLATES_DIST="$DIST/script-templates"

CHECK_ONLY=0
if [ "${1:-}" = "--check" ]; then CHECK_ONLY=1; fi

ESBUILD="$REPO_ROOT/node_modules/.bin/esbuild"
if [ ! -x "$ESBUILD" ]; then
  echo "❌ esbuild 未安装：请先 npm install（devDependency esbuild）。" >&2
  exit 1
fi

# ── --check：只读校验，不构建、不改文件 ────────────────────────────────────────────────
# 用同一份 esbuild 配置把源码打进内存并与 dist/host.js 逐字节比较：源码改过而没重建 ⇒ 判红。
# 这对「提交了源码但忘了重建产物」这类事故是唯一可靠的守卫（比较 mtime 会被 checkout 打乱）。
if [ "$CHECK_ONLY" = "1" ]; then
  if [ ! -f "$HOST_BUNDLE" ]; then
    echo "❌ dist/host.js 不存在；请运行 bash scripts/build-host.sh" >&2
    exit 1
  fi
  TMP_OUT="$(mktemp "$REPO_ROOT/.host-check.XXXXXX.js")"
  trap 'rm -f "$TMP_OUT"' EXIT
  "$ESBUILD" host/index.ts --bundle --platform=node --format=esm --target=node22 \
    --packages=external --legal-comments=none --log-level=warning --outfile="$TMP_OUT" >/dev/null
  if ! cmp -s "$TMP_OUT" "$HOST_BUNDLE"; then
    echo "❌ dist/host.js 与当前源码不一致（陈旧产物）；请运行 bash scripts/build-host.sh 重建。" >&2
    exit 1
  fi
  # prompts/ 资产同样要新鲜：宿主运行时从 dist/prompts 现读。
  if ! diff -rq "$PROMPTS_SRC" "$PROMPTS_DIST" >/dev/null 2>&1; then
    echo "❌ dist/prompts/ 与 prompts/ 不一致（陈旧资产）；请运行 bash scripts/build-host.sh 重建。" >&2
    exit 1
  fi
  # script-templates/ 同理：它是 brick_init 的运行时依赖，缺一个模板就是一次 ENOENT。
  # 用**集合相等**（而非计数）对账：新增模板无需改脚本，缺任何一个都判红。
  if ! diff -rq "$SCRIPT_TEMPLATES_SRC" "$SCRIPT_TEMPLATES_DIST" >/dev/null 2>&1; then
    echo "❌ dist/script-templates/ 与 core/script-templates/ 不一致（陈旧或缺失）；请运行 bash scripts/build-host.sh 重建。" >&2
    diff -rq "$SCRIPT_TEMPLATES_SRC" "$SCRIPT_TEMPLATES_DIST" 2>&1 | sed 's/^/   /' >&2
    exit 1
  fi
  echo "✅ dist/ 新鲜（host.js、prompts/ 与 script-templates/ 均与源码一致）"
  exit 0
fi

STAGE_ROOT="$(mktemp -d "$REPO_ROOT/.dist-stage.XXXXXX")"
cleanup() { rm -rf "$STAGE_ROOT"; }
trap cleanup EXIT

echo "=== dsh-bricks host 构建 ==="
echo "暂存目录：${STAGE_ROOT#"$REPO_ROOT"/}（发布前 dist/ 保持不变）"

echo "--- 步骤 1/4：打包 host 半边 → host.js ---"
"$ESBUILD" host/index.ts \
  --bundle \
  --platform=node \
  --format=esm \
  --target=node22 \
  --packages=external \
  --legal-comments=none \
  --log-level=warning \
  --outfile="$STAGE_ROOT/host.js"

echo "--- 步骤 2/4：复制 prompts/ 资产 ---"
mkdir -p "$STAGE_ROOT/prompts"
cp "$PROMPTS_SRC"/*.md "$STAGE_ROOT/prompts/"

# 资产完整性对账：产物必须与来源**集合相等**（不多不少）。用集合对账而非硬编码计数，
# 后续新增合法资产无需改脚本，而任何来源/产物不一致仍然判红。
_src_list="$(mktemp)"
_dist_list="$(mktemp)"
ls "$PROMPTS_SRC"/*.md 2>/dev/null | while IFS= read -r p; do basename "$p"; done | LC_ALL=C sort > "$_src_list"
ls "$STAGE_ROOT/prompts"/*.md 2>/dev/null | while IFS= read -r p; do basename "$p"; done | LC_ALL=C sort > "$_dist_list"
if [ ! -s "$_src_list" ]; then
  echo "❌ prompts/ 下没有任何 .md 资产（来源集合为空）。" >&2
  rm -f "$_src_list" "$_dist_list"
  exit 1
fi
if ! diff -u "$_src_list" "$_dist_list" > /dev/null; then
  echo "❌ 提示词资产完整性对账失败：产物与来源集合不一致。" >&2
  diff -u "$_src_list" "$_dist_list" | sed 's/^/   /' >&2
  rm -f "$_src_list" "$_dist_list"
  exit 1
fi
rm -f "$_src_list" "$_dist_list"

echo "--- 步骤 3/4：复制 script-templates/（brick_init 的运行时依赖）---"
# 与 prompts/ 同款**集合相等**对账：用 diff -r（内容 + 路径）而非文件名计数，
# 这样「源码新增模板但产物没跟」与「产物多了个陈旧模板」都判红，且不依赖硬编码数量。
mkdir -p "$STAGE_ROOT/script-templates"
for template in "$SCRIPT_TEMPLATES_SRC"/*.js; do
  cp "$template" "$STAGE_ROOT/script-templates/"
done
if ! diff -rq "$SCRIPT_TEMPLATES_SRC" "$STAGE_ROOT/script-templates" >/dev/null 2>&1; then
  echo "❌ script-templates 资产完整性对账失败：产物与来源集合不一致。" >&2
  diff -rq "$SCRIPT_TEMPLATES_SRC" "$STAGE_ROOT/script-templates" 2>&1 | sed 's/^/   /' >&2
  exit 1
fi

echo "--- 步骤 4/4：生成 dist/package.json 并原子发布 ---"
# 发布形态的 package.json：scripts/devDependencies 不进包；main 指向打包产物。
node -e '
  const fs = require("fs");
  const src = JSON.parse(fs.readFileSync("package.json", "utf8"));
  delete src.scripts;
  delete src.devDependencies;
  src.main = "host.js";
  src.exports = {
    ".": "./host.js",
    "./host.js": "./host.js",
    "./cordis.patch.yml": "./cordis.patch.yml",
    "./package.json": "./package.json"
  };
  // script-templates 必须进发布清单：它是 brick_init 在 dist 形态下的运行时资产（缺陷 E）。
  src.files = ["host.js", "prompts", "script-templates", "cordis.patch.yml"];
  fs.writeFileSync(process.argv[1], JSON.stringify(src, null, 2) + "\n");
' "$STAGE_ROOT/package.json"
cp "$REPO_ROOT/cordis.patch.yml" "$STAGE_ROOT/cordis.patch.yml"

# 原子切换：一次 rename 完成，读者要么看到完整旧树，要么看到完整新树。
if [ -e "$DIST" ]; then
  OLD="$REPO_ROOT/dist.prev.$$"
  mv "$DIST" "$OLD"
  if ! mv "$STAGE_ROOT" "$DIST"; then
    # 第二次 rename 失败 ⇒ 回滚，恢复逐字节完好的旧树，绝不留下「dist 不存在」。
    mv "$OLD" "$DIST"
    echo "❌ 发布失败：已回滚为旧 dist/。" >&2
    exit 1
  fi
  rm -rf "$OLD"
else
  mv "$STAGE_ROOT" "$DIST"
fi

echo ""
echo "=== 构建完成 ==="
echo "  dist/host.js       $(wc -c < "$HOST_BUNDLE") bytes"
echo "  dist/prompts/      $(ls "$PROMPTS_DIST"/*.md | wc -l) 个资产"
echo "  dist/script-templates/ $(ls "$SCRIPT_TEMPLATES_DIST"/*.js | wc -l) 个模板"
echo "  dist/cordis.patch.yml"
