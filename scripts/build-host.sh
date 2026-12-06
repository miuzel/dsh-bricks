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

# 原子发布：**逐个条目** rename，而不是整树替换 dist/。
#
# 旧实现 `mv "$DIST" dist.prev.$$` 后 `mv 暂存 dist/` 会把整个 dist/ 换掉，于是 dist/client.js
# ——由 build-client.sh 产出、与本次构建无关的另一个半边——被一并丢弃。实测：跑一次
# `bash scripts/build-host.sh`，dist/client.js 立即消失，而脚本退出码是 0、`git status` 也看不见
# （dist/ 被 .gitignore 忽略），下一次 `build-client.sh --check` 才报「不存在」。
# 而 `npm test`（host 套件）里的 build-artifact 用例会调用本脚本，所以**跑测试就会删掉构建产物**。
#
# 逐条目 rename 保留原承诺：每个条目要么是旧的、要么是新的，绝不会是半个文件；宿主读 host.js
# 时只会看到完整产物。dist/ 里不属于本半边的条目（client.js、client 写进 package.json 的导出）
# 原样保留。
# 哪些 dist 顶层条目属于客户端半边、绝不能删：
#   * client.js —— build-client.sh 的产物；
#   * package.json —— 两个半边共用的发布清单（见上面的合并逻辑）。
# 其余一切顶层条目（host.js、prompts/、script-templates/、cordis.patch.yml，以及任何陈旧残留）
# 都归宿主半边负责。这个清单是**宿主侧责任域**的唯一真源：新增宿主产物无需改脚本，而任何不该
# 存在的残留都会在这里被清掉。
CLIENT_OWNED="client.js package.json"
_is_client_owned() {
  local candidate="$1"
  for owned in $CLIENT_OWNED; do
    [ "$candidate" = "$owned" ] && return 0
  done
  return 1
}

mkdir -p "$DIST"
# 本次产物的**条目名**快照，必须在下面的逐条目 rename 之前拍下来：mv 是搬移，发布循环跑完后
# 暂存目录就被搬空了，事后再看 "$STAGE_ROOT" 只会得到空集（于是每个 dist 条目都被误判为陈旧）。
STAGED_ENTRIES="$(for staged in $(ls -A "$STAGE_ROOT"); do _is_client_owned "$staged" || echo "$staged"; done | LC_ALL=C sort)"
for entry in "$STAGE_ROOT"/* "$STAGE_ROOT"/.[!.]*; do
  [ -e "$entry" ] || continue
  name="$(basename "$entry")"
  if [ "$name" = "package.json" ] && [ -f "$DIST/package.json" ]; then
    # package.json 是**两个半边共用**的发布清单：build-client.sh 已经把 client 导出写了进去。
    # 整份覆盖会悄悄抹掉那部分，所以这里做**黑名单式**合并：宿主占有的键以本次为准，其余键
    # （含将来 build-client.sh 新写进来的第三类共享键）一律保留 prev 的值。
    #
    # 旧写法是白名单（只保留 exports/dsh 两键），后果是 build-client 以后再写任何别的共享键都
    # 会被**静默丢弃**——而这份清单是 plugin_manager 读的发布形态清单，丢键等于装出来的包少东西。
    node -e '
      const fs = require("fs");
      const [staged, live] = process.argv.slice(1);
      const next = JSON.parse(fs.readFileSync(staged, "utf8"));
      const prev = JSON.parse(fs.readFileSync(live, "utf8"));
      // 宿主半边负责的键。exports/dsh 这两个对象键额外做浅合并（两边各写一部分子键）。
      const HOST_OWNED = ["main", "files", "scripts", "devDependencies"];
      const merged = { ...prev, ...next };
      for (const key of ["exports", "dsh"]) {
        if (prev[key] !== undefined) merged[key] = { ...(next[key] ?? {}), ...prev[key] };
      }
      for (const key of HOST_OWNED) {
        if (next[key] !== undefined) merged[key] = next[key];
      }
      fs.writeFileSync(live, JSON.stringify(merged, null, 2) + "\n");
    ' "$entry" "$DIST/package.json"
    continue
  fi
  OLD_ENTRY="$REPO_ROOT/.dist-entry.$$.$name"
  if [ -e "$DIST/$name" ]; then
    mv "$DIST/$name" "$OLD_ENTRY"
    if ! mv "$entry" "$DIST/$name"; then
      mv "$OLD_ENTRY" "$DIST/$name"
      echo "❌ 发布失败：$name 已回滚。" >&2
      exit 1
    fi
    rm -rf "$OLD_ENTRY"
  else
    mv "$entry" "$DIST/$name"
  fi
done

# ── 陈旧条目对账（集合相等）──────────────────────────────────────────────────────────
#
# 逐条目发布解决了「覆盖 dist/ 会丢掉 client.js」，但把**删除**这一半弄丢了：旧整树替换会顺手清掉
# dist/ 里不属于本次产物的文件，逐条目 rename 则只增不减。评审实测：往 dist/ 放一个 host-legacy.js
# 后跑本脚本，退出码 0 且文件仍然在。
#
# 后果是持续的：宿主侧产物一旦改名或删除，旧文件会永远留在用户的 profile 里被加载。dist/package.json
# 的 files 白名单拦不住——DSH 是直接读 dist/ 文件系统的。
#
# 所以发布后必须对账：dist/ 中「宿主侧」的条目集合，必须与本次暂存集合**相等**。多出来的删掉。
#
# 客户端半边（CLIENT_OWNED，定义在发布循环之前）永不触碰。
STALE_ENTRIES=""
for live_entry in "$DIST"/* "$DIST"/.[!.]*; do
  [ -e "$live_entry" ] || continue
  live_name="$(basename "$live_entry")"
  # 客户端半边（以及构建中途可能出现的临时条目）永不触碰。
  _is_client_owned "$live_name" && continue
  case "$live_name" in
    .dist-entry.*|.client.prev.*) continue ;;
  esac
  # 本次产物的条目名快照（见上面 STAGED_ENTRIES 的说明）。
  if ! printf '%s\n' "$STAGED_ENTRIES" | grep -qxF "$live_name"; then
    STALE_ENTRIES="$STALE_ENTRIES $live_name"
  fi
done

if [ -n "$STALE_ENTRIES" ]; then
  echo "--- 清理 dist/ 中的陈旧宿主侧条目：$STALE_ENTRIES"
  for stale in $STALE_ENTRIES; do
    rm -rf "${DIST:?}/$stale"
  done
fi

# 对账必须能自证：清理后再比一次集合。任何残留都说明上面的判定有洞，直接判红而不是祝它好运。
_live_list="$(mktemp)"
_staged_list="$(mktemp)"
for live_entry in "$DIST"/*; do
  [ -e "$live_entry" ] || continue
  live_name="$(basename "$live_entry")"
  _is_client_owned "$live_name" && continue
  echo "$live_name"
done | LC_ALL=C sort > "$_live_list"
printf '%s\n' "$STAGED_ENTRIES" > "$_staged_list"
if ! diff -u "$_staged_list" "$_live_list" > /dev/null; then
  echo "❌ 发布后对账失败：dist/ 的宿主侧条目与本次产物集合不相等。" >&2
  diff -u "$_staged_list" "$_live_list" | sed 's/^/   /' >&2
  rm -f "$_live_list" "$_staged_list"
  exit 1
fi
rm -f "$_live_list" "$_staged_list"

echo ""
echo "=== 构建完成 ==="
echo "  dist/host.js       $(wc -c < "$HOST_BUNDLE") bytes"
echo "  dist/prompts/      $(ls "$PROMPTS_DIST"/*.md | wc -l) 个资产"
echo "  dist/script-templates/ $(ls "$SCRIPT_TEMPLATES_DIST"/*.js | wc -l) 个模板"
echo "  dist/cordis.patch.yml"
