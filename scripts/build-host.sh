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

# ── 发布互斥锁（g-015 att-007）────────────────────────────────────────────────────────
#
# build-host.sh 与 build-client.sh 写的是**同一个** dist/（各自负责一部分条目），而两者的发布段都是
# 读-改-写：读 dist/ 现状 → 交换产物 → 陈旧清理 → 对账。两个进程交错执行时，一方的中间态会被另一方
# 当成真实现状（评审实测 `mv: cannot stat '.../dist/cordis.patch.yml'`，采样器抓到
# `missing:["dist/client.js"]` 真空窗）。
#
# 锁是 `flock` 在仓库根的**同一个锁文件**上，两个脚本共用，因此「交换产物 → 清理 → 对账」这一整段
# 对两个半边都是原子的。选 flock 而不是「普通锁文件是否存在」：flock 的锁附着在打开的 fd 上，进程
# 退出（含 SIGKILL）内核即释放，不会出现「上次被 KILL 留下锁文件，之后所有构建永久卡死」。锁文件本身
# 常驻、只当 inode 用，不表示持锁状态；`.dist.lock` 已在 .gitignore。
#
# 加锁只解决「两个写者交错」；读者仍可能撞见单个写者的中间态，那由 publish-dist.mjs 的整树原子
# 交换解决（读者至多看到 dist/ 瞬时不在，绝不会看到「少几个条目」）。
#
# 只串行化发布段，不串行化构建段：esbuild 打包最慢，放锁外面，两个进程可以并行编译。
DIST_LOCK="$REPO_ROOT/.dist.lock"
_nonce="$$.$RANDOM"
acquire_dist_lock() {
  # 锁附着在 9 号 fd 上，脚本退出时内核释放它（含 SIGKILL）。本脚本不再显式解锁：发布段跑到
  # 脚本结束，让 EXIT 来处理反而少一条「忘了解锁」的路径。
  exec 9>>"$DIST_LOCK"
  if ! flock 9; then
    echo "❌ 无法获取 dist 发布锁（$DIST_LOCK）。" >&2
    exit 1
  fi
  # 记录持有者，纯诊断用（绝不据此判断是否持锁）。
  printf '%s %s\n' "$$" "$(date +%s)" > "$REPO_ROOT/.dist.lock.owner.$_nonce" 2>/dev/null || true
}
STAGE_ROOT=""
ROOT_LEVEL_SCRATCH=""
cleanup_all() {
  [ -n "$STAGE_ROOT" ] && rm -rf "$STAGE_ROOT"
  [ -n "$ROOT_LEVEL_SCRATCH" ] && rm -rf "$ROOT_LEVEL_SCRATCH"
  rm -f "$REPO_ROOT/.dist.lock.owner.$_nonce"
}
trap cleanup_all EXIT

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
  # --check 也在锁内读：否则并发发布会让它读到「rename 到一半」的 dist/ 并误报陈旧（g-015 att-007）。
  acquire_dist_lock
  if [ ! -f "$HOST_BUNDLE" ]; then
    echo "❌ dist/host.js 不存在；请运行 bash scripts/build-host.sh" >&2
    exit 1
  fi
  TMP_OUT="$(mktemp "$REPO_ROOT/.host-check.XXXXXX.js")"
  trap 'rm -f "$TMP_OUT"; cleanup_all' EXIT
  ROOT_LEVEL_SCRATCH="$TMP_OUT"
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

# ── 发布：整树原子交换（scripts/publish-dist.mjs）────────────────────────────────────────
#
# 历史教训（缺陷 E 与 g-015 att-006 两轮）：旧实现 `mv "$DIST" dist.prev.$$` 后 `mv 暂存 dist/` 会把
# 整个 dist/ 换掉，dist/client.js ——由 build-client.sh 产出、与本次构建无关的另一个半边——被一并
# 丢弃，而脚本退出码是 0、`git status` 也看不见（dist/ 被 .gitignore 忽略），下一次
# `build-client.sh --check` 才报「不存在」；因为 host 套件会调用本脚本，**跑测试就删掉构建产物**。
# 于是改成逐条目 rename。逐条目 rename 保住了 client.js，却又让读者能看见「半个 dist/」：2ms 采样器
# 抓到 `missing:["host.js"]`、`missing:["cordis.patch.yml"]`（g-015 att-007 实测）。
#
# 现在：先完整物化下一棵树（本半边的产物 + 以硬链接保留的另一半条目），再用两次连续 rename 换树。
# POSIX rename 原子，因此读者至多看到「整个 dist/ 瞬时不在」（两次 syscall 之间），绝不会看到
# 「少几个条目」。持共享锁的读者连那一下都看不到。实现与不变量见 scripts/publish-dist.mjs。
#
# 哪些 dist 顶层条目属于客户端半边、绝不能丢：
#   * client.js —— build-client.sh 的产物；
#   * package.json —— 两个半边共用的发布清单（宿主占有的键以本次为准，其余键保留，见下）。
# 其余一切顶层条目（host.js、prompts/、script-templates/、cordis.patch.yml，以及任何陈旧残留）
# 都归宿主半边负责：不在本次产物集合里的一律不进新树（= 被清掉）。
CLIENT_OWNED="client.js package.json"

# package.json 是**两个半边共用**的发布清单：build-client.sh 已经把 client 导出写了进去。
# 整份覆盖会悄悄抹掉那部分，所以这里做**黑名单式**合并：宿主占有的键以本次为准，其余键
# （含将来 build-client.sh 新写进来的第三类共享键）一律保留 prev 的值。
# 旧写法是白名单（只保留 exports/dsh 两键），后果是 build-client 以后再写任何别的共享键都会
# 被**静默丢弃**——而这份清单是 plugin_manager 读的发布形态清单，丢键等于装出来的包少东西。
if [ -f "$DIST/package.json" ]; then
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
    fs.writeFileSync(staged, JSON.stringify(merged, null, 2) + "\n");
  ' "$STAGE_ROOT/package.json" "$DIST/package.json"
fi

# 本次产物的**条目名集合**：发布后 dist/ 的宿主侧条目必须与它**相等**（不多不少）。
# 这是「集合替换」承诺的唯一真源：新增宿主产物无需改脚本；任何不属于本次产物的旧条目都进不了新树。
# 逗号分隔（条目名里不含逗号/换行：它们都是本脚本自己生成的名字），直接作为 --expect 的形参。
STAGED_ENTRIES="$(ls -A "$STAGE_ROOT" | LC_ALL=C sort | paste -sd, -)"

# 故障注入钩子（仅测试用；评审注记 N4）：后置对账的「少文件」方向正常路径不可达，用一个只在调用方
# 显式指定时才生效的删除点，让测试能在交换前制造「产物缺失」并证明对账会独立判红。
_LOSS_ARGS=()
if [ -n "${DSH_BRICKS_INJECT_PUBLISH_LOSS:-}" ]; then
  _LOSS_ARGS=(--inject-loss="$DSH_BRICKS_INJECT_PUBLISH_LOSS")
fi

# 发布段：构建（esbuild + 资产拷贝 + 暂存对账）已在上面全部完成，不占锁；只有「换掉 dist/」这一段
# 需要独占。锁由 publish-dist.mjs 用 flock 自己取（--lock=-x），进程退出内核即释放。
# `--keep` 是逗号列表（条目名里不含逗号）；`CLIENT_OWNED` 是空格列表，这里转换。
_KEEP_LIST=""
for owned in $CLIENT_OWNED; do _KEEP_LIST="${_KEEP_LIST:+$_KEEP_LIST,}$owned"; done

if ! node "$REPO_ROOT/scripts/publish-dist.mjs" \
  --dist="$DIST" --stage="$STAGE_ROOT" --lock=-x \
  --keep="$_KEEP_LIST" --expect="$STAGED_ENTRIES" "${_LOSS_ARGS[@]}"; then
  echo "❌ 发布失败：dist/ 保持为发布前的完整状态。" >&2
  exit 1
fi

echo ""
echo "=== 构建完成 ==="
echo "  dist/host.js       $(wc -c < "$HOST_BUNDLE") bytes"
echo "  dist/prompts/      $(ls "$PROMPTS_DIST"/*.md | wc -l) 个资产"
echo "  dist/script-templates/ $(ls "$SCRIPT_TEMPLATES_DIST"/*.js | wc -l) 个模板"
echo "  dist/cordis.patch.yml"
