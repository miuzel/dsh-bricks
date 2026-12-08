# g-017 — 连线可读性修复：实机证据（att-002 重做）

目标：cobalt-next 蓝图视图里连线可读性差（label 压卡片、同源 label 挤成一行、长竖线穿卡片、叠字），
并新增 hover 高亮、线不重叠、线不穿砖块三项要求。

> **att-001 的证据已作废并全部替换。** att-001 的证据 doc 声称的「修复后」数字是在**基线代码**上量出来的
> （评审实测 live DOM 无 `data-hovered`/`data-lane`、每条边只有 1 个 path），且其中一张截图里
> `cobalt-core-api@^0.1.0` 正压在 `cobalt-http` 卡片上，与它自己「label 落在卡片内：0」矛盾。
> 本文档所有数字都在**确认含候选代码**的构建上重新采集，并附「怎么证明跑的是候选」的判据。

## 截图

| 文件 | 说明 |
| --- | --- |
| `g017-edges-before.png` | **基线**渲染：`d` 与 label 矩形逐个取自 3080 live 页实测 DOM，在**同一套 harness、同一份主题令牌**下重放。可见负责人报的全部四类缺陷：L3→L0 竖线穿过 `cobalt-http`、3 个 label 压在卡片上、`ccobalt-core-api@^0.1.0` 叠字、5 个 `cobalt-core-api` 标签挤成一行。 |
| `g017-edges-after.png` | **候选**构建（`data-lane`/`data-hovered`/`edge-hit` 齐备）。无穿卡、无 label 相交、无 label 压卡、同源五条边入口各不相同。 |
| `g017-edges-hover.png` | **候选**构建，真实鼠标（CDP `Input.dispatchMouseEvent`，`isTrusted: true`）停在 `http-core` 上：该线变蓝加粗、其 label 加粗提亮，其余 12 条淡到 0.22。 |

## 怎么证明截图跑的是候选代码（评审阻断一的正解）

在候选页里直接读 live DOM：

| 判据 | 基线（3080 live 页） | 候选（本次取证页） |
| --- | --- | --- |
| `<g data-testid="edge-…">` 的属性集 | `data-testid, data-edge-kind, data-dimmed, style` | `data-testid, data-edge-kind, data-dimmed, **data-hovered**, **data-lane**, style` |
| 每条边的 `<path>` 数量 | 1 | **2**（`edge-hit-*` 命中路径 + `edge-path-*` 可见路径） |
| `[data-testid^="edge-hit-"]` 数量 | **0** | **13**（13 条边各一条 14px 命中路径） |
| `data-hovered` 存在性 | 不存在 | 13/13 存在（初始 `"false"`） |

未使用任何「临时替换 `v0.1.0-test/dist` 再还原」的手法：候选代码由本 worktree 构建成独立页面
（`tmp/g017-att2/page/`，esbuild bundle），经本地 http 服务在**真实 WebView2**（Chromium 158）中打开；
`app-telemetry` 的路由标记可直接区分两版（基线远端 `x=1324` 不在候选里，见下文回归项）。

## 修复前后（真实浏览器实测，同一份 9/13 边 fixture）

在候选页里按真实 DOM 几何逐段扫描（Liang–Barsky 裁剪判「穿过内部」，贴边不算）。基线一列的重放页
（`before.html`，同样 13 条边 / 8 张卡）复现出与 3080 live 页**完全一致**的三个数字——label 压卡 3 个
（`http-core→cobalt-contract`、`app-contract→cobalt-http`、`app-config→cobalt-http`）、label 相交 1 对——
说明重放可信。穿卡的边用同一采样法（沿每段取 200 个点判严格内部）在两页上各测一次：基线 5 条，
候选 0 条。

| 指标 | 基线（3080 live DOM） | 候选（8799 取证页 live DOM） |
| --- | --- | --- |
| label 两两相交 | **1** | **0** |
| label 落在卡片内 | **3** | **0** |
| 共线重叠合计 | ~691px（节点侧同布局测算） | **115.5px** |
| **穿卡的边** | `http-core`→`cobalt-contract`；`app-core`→`cobalt-http`+`cobalt-contract`；`app-contract`→`cobalt-http`；`app-config`→`cobalt-http`；`app-telemetry`→`cobalt-http` | 无 |
| 同源五条边入口 | 5 条共列 65–200px | 各不相同（见下） |

同源五条边的最终路由（候选，`d` 原样取自 live DOM）：

```
contract-core  M 236 537 L 243 537 L 243 602 L 236 602
config-core    M 474 537 L 467 537 L 467 595 L 236 595 L 236 602
telemetry-core M 712 537 L 712 573 L 236 573 L 236 602
db-core        M 950 537 L 950 576.5 L 250 576.5 L 250 598.5 L 236 598.5 L 236 602
authz-core     M 1188 537 L 1188 580 L 257 580 L 257 598.5 L 236 598.5 L 236 602
```

## hover（真实鼠标，非注入事件）

CDP `Input.dispatchMouseEvent{type:"mouseMoved"}` 打在 `edge-hit-http-core` 的命中路径上，随后读 live DOM：

- `[data-hovered="true"]`：**恰好 1 个**（`edge-http-core`）；
- 该组 `opacity: 1`、`color: var(--dsw-alias-link)`、可见路径 `stroke-width: 1.8`（1.5 × 1.2）；
- 其 label：`font-weight 700`、`fill: rgb(232,237,245)`（`label-primary`）；
- 其余 12 条：`opacity: 0.22`。

## 阻断二：gap = 0（评审复现 + 修复）

评审给的三组数字与修复后实测逐位对照（`docs/evidence/g017-measure.ts` 可独立复跑）：

| gap | 基线 | 候选 |
| --- | --- | --- |
| 0 | `penalty=8649`，`M 236 224 L 236 360` **直线穿卡** | `penalty=0`，`M 236 224 L 114 224 L 114 360 L 236 360` |
| 10 | `penalty=0` | `penalty=0` |
| 44 | `penalty=0` | `penalty=0` |

根因（与评审判定一致）：`candidateRoutes` 的全部候选都 `{x1,y1}` 起步并**先竖直向下**，源端口正下方贴卡时
`turnHeights` 找不到可用高度，回落分数点仍在卡内；而同一正交空间里横向先走的路线
`{236,192}→{400,192}→{400,320}→{236,320}→{236,284}` 实测 `penalty=0` 却从未被生成。
**修的是候选集，不是权重**（1000/200/30 未动，评审已确认权重无问题）。

## 已知取舍：一条边仍贴着目标卡顶边走（相对基线的视觉退化）

`http-core` 的末段是 `L 114 602 L 236 602`，最后一段沿 `cobalt-core` 顶边横走 **122px**（基线此处为 0）。

**为什么接受**：一条边到达端口 `(x2,y2)` 的正交末段只有两种——在 `x2` 上竖直下探（好），或沿 `y2` 横滑
（即骑在卡片顶边上）。端子本身是单点，**fan-in 里最多一条边能完全不碰顶边**，其余必然各留一段竖直接近，
而竖直接近彼此必然在端口列上重叠 `y2 − max(转入高度ᵢ, 转入高度ⱼ)`。因此可达到的正确不变量不是「0 条贴边」
或「0px 重合」，而是：**每条边的转入高度都必须落在端口上方一个 lane step 以内**，从而任意两条边在端口附近
的重合 ≤ `LANE_STEP`。已按此写成断言（`PORT_SHARE_CAP`），并用内建 legacy 对照证明它会红。

被否方案：给 `http-core` 单独造绕行候选把它也拉离顶边——实测收益是超集，且会把 `app-telemetry` 甩到
`x=1324`（612px excursion），等于拿一个缺陷换另一个（见 `docs` 与 mutation E12）。

## 自动化断言

- `client/tests/edge-routing-lanes.test.ts`（26 条）：新增
  - 「入口互不相同 **或** 各有独立纵向段」的真实本体版（旧的量「端口竖直段」只是**代理指标**，新算法让两条边
    横着进端口时该量为 0，代理失效——与 g-016 的 SSR 盲 `useEffect` 断言同类，已改成直接测「端口附近不重逢」）；
  - 该断言**仍能杀掉 legacy 算法**（内建对照断言）；
  - `gap = 0 / 4 / 10 / 24 / 44` 全净 + 一条非空断言（直线穿卡必须被检出、横向先走确实可用）；
  - 「不得为去重叠把路线甩到画布另一端」（`app-telemetry` x=1324 回归）。
- `scripts/mutation-check-edges.sh`（**12** 个变异，全部变红）：原 7 个 + 新增
  `E8 无横向先走候选`、`E9 出口坍缩到端口列`、`E10 无贴边惩罚`、`E11 转入高度离端口太远`、`E12 无错列台阶候选`。

## 复核命令

```
npm run test:everything     # 605 + 177 + 71 全绿
npm run build:check         # dist 与源码一致
npx tsc --noEmit && npx tsc --noEmit -p tsconfig.client.json
bash scripts/mutation-check-edges.sh   # 12/12 红
npx esbuild docs/evidence/g017-measure.ts --bundle --format=esm --platform=node --outfile=/tmp/m.mjs && node /tmp/m.mjs probe
```
