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

# ── dist/ 发布互斥锁（与 scripts/build-host.sh 共用同一个锁文件）────────────────────────
#
# Both halves write the same `dist/`: this script swaps `client.js` and rewrites `dist/package.json`,
# while `build-host.sh` renames every host-side entry and deletes anything that is not in its staged
# set. Run concurrently they corrupt each other: review observed `mv: cannot stat 'dist/cordis.patch.yml'`
# (a rename source taken by the other process) and `dist/client.js` disappearing from the live tree
# (host-side cleanup deleting what the client half had just published).
#
# `flock` on one shared lock file makes "build → publish → manifest merge" atomic per process. The
# lock lives on an open fd, so the kernel releases it when this process exits — including SIGKILL —
# and a leftover lock file can never wedge the next build. `.dist.lock` is gitignored.
DIST_LOCK="$REPO_ROOT/.dist.lock"
acquire_dist_lock() {
  exec 9>>"$DIST_LOCK"
  if ! flock 9; then
    echo "❌ 无法获取 dist 发布锁（$DIST_LOCK）。" >&2
    exit 1
  fi
}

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
  # Locked for the same reason as in build-host.sh: a concurrent publish would otherwise let this see
  # a half-swapped `dist/client.js` and report a false staleness.
  acquire_dist_lock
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
# Publish section. `dist/` is shared with the host half, so this goes through the same atomic
# directory swap as `build-host.sh` (see scripts/publish-dist.mjs) under the same exclusive `flock`:
#   * the host-side entries are carried over via hard links (`--keep`), never rebuilt or dropped;
#   * `dist/package.json` is merged *first* and travels in the same swap, so a reader never sees the
#     new client.js paired with the manifest that does not export it;
#   * the post-publish set check covers the client-owned entries too, so a publish that lost
#     `client.js` or the manifest fails loudly instead of leaving a broken profile.
mkdir -p "$REPO_ROOT/dist"
# `inner.js` is the esbuild intermediate; only the wrapped registration ships.
rm -f "$STAGE/inner.js"

# dist/package.json is the **release manifest** `plugin_manager install_bundle` reads: the client half's
# export and the `dsh.client` declaration must appear there, or the profile cannot see dist/client.js
# (the host half keeps working). `exports` is a **closed set** (any subpath not listed is unresolvable),
# and cordis inserts this bundle's patch layer at whatever `bundle.patch` points at, so `cordis.patch.yml`
# is exported explicitly as well.
CLIENT_MANIFEST_NOTE=""
if [ -f "$REPO_ROOT/dist/package.json" ]; then
  cp "$REPO_ROOT/dist/package.json" "$STAGE/package.json"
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
  ' "$STAGE/package.json"
  CLIENT_MANIFEST_NOTE="dist/package.json  已纳入 client 导出"
else
  # No manifest yet (build-host.sh has not run): publish the bundle alone; the host build will create
  # the manifest, and the client build re-adds its exports on its next run.
  echo "⚠️  dist/package.json 不存在（先运行 bash scripts/build-host.sh 生成发布形态清单）" >&2
fi

# Which dist top-level entries must survive untouched (the host half's product) and which this publish
# must have produced. Everything else on the host side is *not* carried into the new tree — that is the
# set-replacement half of the contract: a bundle this publish did not emit must not stay live.
# `client.js` is always this publish's product; the manifest only travels when one exists.
CLIENT_OWNED="client.js"
if [ -f "$STAGE/package.json" ]; then CLIENT_OWNED="client.js package.json"; fi

# Comma lists for the publisher. `--keep`: entries that must survive untouched (this half's own
# product plus the host half's live entries). `--expect`: the complete host-side set afterwards —
# anything else on the host side is *not* carried into the new tree, which is the set-replacement half
# of the contract (a bundle this publish did not emit must not stay live).
ACKEEP=""
ACEXPECT=""
for name in $CLIENT_OWNED; do
  ACKEEP="${ACKEEP:+$ACKEEP,}$name"
  ACEXPECT="${ACEXPECT:+$ACEXPECT,}$name"
done
for name in host.js prompts script-templates cordis.patch.yml; do
  if [ -e "$REPO_ROOT/dist/$name" ]; then
    ACKEEP="${ACKEEP:+$ACKEEP,}$name"
    ACEXPECT="${ACEXPECT:+$ACEXPECT,}$name"
  fi
done

if ! node "$REPO_ROOT/scripts/publish-dist.mjs" \
  --dist="$REPO_ROOT/dist" --stage="$STAGE" --lock=-x \
  --keep="$ACKEEP" --expect="$ACEXPECT"; then
  echo "❌ 发布失败：dist/ 保持为发布前的完整状态。" >&2
  exit 1
fi
if [ -n "$CLIENT_MANIFEST_NOTE" ]; then echo "  $CLIENT_MANIFEST_NOTE"; fi

echo ""
echo "=== 构建完成 ==="
echo "  dist/client.js  $(wc -c < "$REPO_ROOT/dist/client.js") bytes"
