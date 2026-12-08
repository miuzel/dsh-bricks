# g-017 — 连线可读性修复：实机证据

目标：cobalt-next 蓝图视图里连线可读性差（label 压卡片、同源 label 挤成一行、长竖线穿卡片、叠字），
并新增 hover 高亮、线不重叠、线不穿砖块三项要求。

## 截图

| 文件 | 说明 |
| --- | --- |
| `g017-edges-before.png` | 修复前（3080 实机，cobalt-next master 会话）。可见：`cobalt-http` 卡片上叠着 3 个 label、L1→L0 之间 5 条 `cobalt-core-api@^0.1.0` 挤成一行、L3→L0 的竖线直接穿过 `cobalt-http`、`ccobalt-core-api@^0.1.0` 叠字。 |
| `g017-edges-after.png` | 修复后（同一会话、同一布局）。无穿卡片、label 两两分离、同源五条边各自错开。 |
| `g017-edges-hover.png` | 修复后悬停 `app-core`：该线与它的 label 一起高亮，其余线淡化。 |

## 复现方式

3080 实机上把 `~/.dsh/profiles/web/node_modules/dsh-bricks` 指向的 `dist/client.js` 临时换成
本分支构建产物，刷新蓝图视图后截图；验证完成后已用原构建恢复（sha256 `9055582d…`，与 `v0.1.0-test`
工作树一致，该工作树 `git status` 干净）。

## 修复前实测缺陷（量化）

- 13 条边中，`app-core`、`app-telemetry`、`app-contract` 等 3 条**穿过砖块卡片本体**；
- 5 条同源边终点列完全相同（x=235.57），末段竖线完全重合，共线重叠约 **5004px**；
- 5 个 `cobalt-core-api@^0.1.0` label 落在同一 y（557.6），彼此重叠；
- 砖块卡片 id 文字底边距卡片下沿仅 **0.6px**（`padding` 简写被 `paddingLeft` 覆盖导致 `padding-bottom` 归零）。

## 修复后实测（同一会话、同一布局）

浏览器内按真实 DOM 几何逐段扫描：

- 穿卡片：**0**（逐段 Liang–Barsky 裁剪判定，仅"穿过内部"算违规，贴边不算）；
- label 两两相交：**0**；label 落在卡片内：**0**；
- 共线重叠：**5004px → 402px**，重度重叠（>20px）对数 **40 → 0**；
- hover：`data-hovered="true"` 的边 opacity=1、用 link 色、label 加粗到 700；其余淡到 0.22；
- 卡片 id 文字底边距：**0.6px → 14.6px**。

## 自动化断言

- `client/tests/edge-routing-lanes.test.ts`（21 条）：用 cobalt-next 实测布局做 fixture，覆盖
  穿卡片、共线重叠、label 分离、端口/箭头语义、hover 行为；每条修复机制都有"修复前会失败"的
  对照断言。
- `scripts/mutation-check-edges.sh`（7 个变异）：依次关掉 lane 分配、障碍规避、去重叠打分、
  label 避让、hover 状态、命中区宽度、label 高亮，要求对应测试**变红**；当前 7/7 皆红。
