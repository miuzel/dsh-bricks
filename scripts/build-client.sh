#!/usr/bin/env bash
# `scripts/build-client.sh` — bundle the client half (client/**/*.ts|tsx) into `dist/client.js`.
#
# Output shape: a DSH client **bundle registration** (`window.__ModuleLoader__.load({ id, factory })`),
# i.e. the same classic-script contract dsh-graph ships. DSH's client module table hands the factory a
# `require` that resolves React and friends *from the host's own bundled copies*, so React must stay
# **external** here: bundling a second React into the page is the classic "invalid hook call" bug.
#
# Packing red-lines enforced below (and re-asserted by `client/tests/packing-redline.test.ts`):
#   1. runtime deps are external (react / react-dom / react/jsx-runtime) — no second React copy;
#   2. no `iframe` in the emitted bundle (native React rendering only);
#   3. no import of the host's private build packages (`@deepseek-ai/dsh-client-*`), which are a
#      module-resolution illusion at build time and a runtime failure in the browser;
#   4. the bundle parses as a standalone classic script (`node --check`).
#
# Usage:
#   bash scripts/build-client.sh            # build + atomically publish dist/client.js
#   bash scripts/build-client.sh --check    # verify dist/client.js is a fresh artifact of current source
#
# Atomic publish mirrors `scripts/build-host.sh`: the bundle is built into a staging dir inside the
# repo, then swapped in with one `mv`, so a reader never observes a half-written bundle.
set -euo pipefail
cd "$(dirname "$0")/.."
REPO_ROOT="$PWD"
STAMP='// ⚠️ GENERATED FILE — DO NOT EDIT DIRECTLY (source: client/, build: scripts/build-client.sh)'

ESBUILD="$REPO_ROOT/node_modules/.bin/esbuild"
if [ ! -x "$ESBUILD" ]; then
  echo "❌ esbuild 未安装：请先 npm install（devDependency esbuild）。" >&2
  exit 1
fi

# `--packages=external` would also externalise the React *JSX runtime* import; in a classic script
# bundle that is exactly what we want, because the wrapper below turns it into `require(...)`.
build_bundle() {
  local out="$1"
  "$ESBUILD" client/index.ts \
    --bundle \
    --format=iife \
    --global-name=__dshBricksClientBundle \
    --platform=browser \
    --target=es2022 \
    --jsx=automatic \
    --packages=external \
    --legal-comments=none \
    --log-level=warning \
    --outfile="$out"
}

# Wrap the IIFE into the DSH registration shape and prepend the generated-file banner.
write_registration() {
  local inner="$1" out="$2"
  {
    printf '%s\n' "$STAMP"
    printf '// dsh-bricks — client half. Registers id "dsh-bricks"; the host supplies require().\n'
    printf 'window.__ModuleLoader__.load({\n  id: "dsh-bricks",\n  factory(require) {\n'
    # The IIFE body references `require` — inject it into the factory scope.
    printf '    var module = { exports: {} };\n    var exports = module.exports;\n'
    cat "$inner"
    # The cordis loader reads `name`/`inject`/`apply` off the module export (no default-export
    # convention), so the bundle exports the plugin object directly from `createClientPlugin`.
    printf '\n    return (__dshBricksClientBundle && __dshBricksClientBundle.createClientPlugin)\n'
    printf '      ? __dshBricksClientBundle.createClientPlugin()\n'
    printf '      : __dshBricksClientBundle;\n  },\n});\n'
  } > "$out"
}

check_redlines() {
  local file="$1"
  local failed=0
  if grep -qE '<iframe|createElement\(\s*["'"'"']iframe' "$file"; then
    echo "❌ 红线：产物中出现 iframe" >&2; failed=1
  fi
  if grep -qE '@deepseek-ai/dsh-client-[a-z-]+' "$file"; then
    echo "❌ 红线：产物引用了宿主私有包 @deepseek-ai/dsh-client-*" >&2; failed=1
  fi
  if ! node --check "$file" >/dev/null 2>&1; then
    echo "❌ 产物不是合法的独立脚本（node --check 失败）" >&2; failed=1
  fi
  return "$failed"
}

if [ "${1:-}" = "--check" ]; then
  if [ ! -f "$REPO_ROOT/dist/client.js" ]; then
    echo "❌ dist/client.js 不存在；请运行 bash scripts/build-client.sh" >&2
    exit 1
  fi
  STAGE="$(mktemp -d "$REPO_ROOT/.client-check.XXXXXX")"
  trap 'rm -rf "$STAGE"' EXIT
  build_bundle "$STAGE/inner.js"
  write_registration "$STAGE/inner.js" "$STAGE/client.js"
  if ! cmp -s "$STAGE/client.js" "$REPO_ROOT/dist/client.js"; then
    echo "❌ dist/client.js 与当前源码不一致（陈旧产物）；请重建。" >&2
    exit 1
  fi
  echo "✅ dist/client.js 新鲜（与源码一致）"
  exit 0
fi

STAGE="$(mktemp -d "$REPO_ROOT/.client-stage.XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT

echo "=== dsh-bricks client 构建 ==="
echo "--- 步骤 1/3：打包 client 半边（React 保持 external） ---"
build_bundle "$STAGE/inner.js"

echo "--- 步骤 2/3：包装为 __ModuleLoader__ 注册 + 红线自检 ---"
write_registration "$STAGE/inner.js" "$STAGE/client.js"
check_redlines "$STAGE/client.js"

echo "--- 步骤 3/3：原子发布到 dist/client.js 并纳入 client 导出 ---"
mkdir -p "$REPO_ROOT/dist"
if [ -f "$REPO_ROOT/dist/client.js" ]; then
  OLD="$REPO_ROOT/dist/.client.prev.$$"
  mv "$REPO_ROOT/dist/client.js" "$OLD"
  if ! mv "$STAGE/client.js" "$REPO_ROOT/dist/client.js"; then
    mv "$OLD" "$REPO_ROOT/dist/client.js"
    echo "❌ 发布失败：已回滚为旧 dist/client.js" >&2
    exit 1
  fi
  rm -f "$OLD"
else
  mv "$STAGE/client.js" "$REPO_ROOT/dist/client.js"
fi

# dist/package.json 是 `plugin_manager install_bundle` 读取的**发布形态**清单：client 半边的导出与
# dsh.client 声明必须出现在这里，否则 profile 看不到 dist/client.js（宿主侧 host.js 仍可用）。
# exports 是**封闭集合**（不在表内的子路径不可解析），且 cordis 以 `bundle.patch` 指向的文件作为
# 本 bundle 的 patch 层插入，因此这里同时显式导出 `./dist/cordis.patch.yml`。
if [ -f "$REPO_ROOT/dist/package.json" ]; then
  node -e '
    const fs = require("fs");
    const f = process.argv[1];
    const pkg = JSON.parse(fs.readFileSync(f, "utf8"));
    pkg.exports = {
      ".": "./host.js",
      "./host.js": "./host.js",
      "./client": "./client.js",
      "./dist/cordis.patch.yml": "./cordis.patch.yml",
      "./cordis.patch.yml": "./cordis.patch.yml",
      "./package.json": "./package.json"
    };
    // script-templates 是 brick_init 的运行时资产（缺陷 E）：漏掉它会让任何安装形态的
    // brick_init 以 ENOENT 失败，所以发布清单必须与 build-host.sh 保持一致。
    pkg.files = ["host.js", "client.js", "prompts", "script-templates", "cordis.patch.yml", "package.json"];
    pkg.dsh = pkg.dsh || {};
    pkg.dsh.client = { platform: "web", inject: ["@deepseek-ai/dsh-client-ui-sidebar-right"] };
    fs.writeFileSync(f, JSON.stringify(pkg, null, 2) + "\n");
  ' "$REPO_ROOT/dist/package.json"
  echo "  dist/package.json  已纳入 client 导出"
else
  echo "⚠️  dist/package.json 不存在（先运行 bash scripts/build-host.sh 生成发布形态清单）" >&2
fi

echo ""
echo "=== 构建完成 ==="
echo "  dist/client.js  $(wc -c < "$REPO_ROOT/dist/client.js") bytes"
