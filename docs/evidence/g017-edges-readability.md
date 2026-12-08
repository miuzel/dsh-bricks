# g-017 — 连线可读性修复：实机证据（att-002 重做）

目标：cobalt-next 蓝图视图里连线可读性差（label 压卡片、同源 label 挤成一行、长竖线穿卡片、叠字），
并新增 hover 高亮、线不重叠、线不穿砖块三项要求。

> **att-001 的证据已作废并全部替换。** att-001 的证据 doc 声称的「修复后」数字是在**基线代码**上量出来的
> （评审实测 live DOM 无 `data-hovered`/`data-lane`、每条边只有 1 个 path），且其中一张截图里
> `cobalt-core-api@^0.1.0` 正压在 `cobalt-http` 卡片上，与它自己「label 落在卡片内：0」矛盾。
> 本文档所有数字都在**确认含候选代码**的构建上重新采集，并附「怎么证明跑的是候选」的判据。
>
> **att-003 收口（只动 doc 与注释，不动任何评分或候选族）**：①「跑的是候选」的指纹**换掉了**——旧指纹
> `data-hovered`/`data-lane`/`edge-hit` 在 `308ee13` 就已存在，无法区分两版，已换成能在两侧给出不同结果的
> 路由输出指纹并附 `308ee13` 上的自证；②删除 `edge-router.ts` 里描述未实现「Fan-in trunk」的孤儿注释；
> ③修正 605+178+71、断言计数、gap=0 实测串，补口径映射并收窄「数学下界」措辞。详见文末「att-003 的改动」。

## 截图

| 文件 | 说明 |
| --- | --- |
| `g017-edges-before.png` | **基线**渲染：`d` 与 label 矩形逐个取自 3080 live 页实测 DOM，在**同一套 harness、同一份主题令牌**下重放。可见负责人报的全部四类缺陷：L3→L0 竖线穿过 `cobalt-http`、3 个 label 压在卡片上、`ccobalt-core-api@^0.1.0` 叠字、5 个 `cobalt-core-api` 标签挤成一行。 |
| `g017-edges-after.png` | **候选**构建（hover 机制在位：`data-hovered`/`data-lane`/`edge-hit` 齐备——注意这三者不能当「跑的是候选」的判据，见下节）。无穿卡、无 label 相交、无 label 压卡、同源五条边入口各不相同。 |
| `g017-edges-hover.png` | **候选**构建，真实鼠标（CDP `Input.dispatchMouseEvent`，`isTrusted: true`）停在 `http-core` 上：该线变蓝加粗、其 label 加粗提亮，其余 12 条淡到 0.22。 |

## 怎么证明跑的是候选代码（att-003 重做：换掉选错的指纹）

**旧指纹为什么作废**：att-002 的 doc 曾用 `data-hovered` / `data-lane` / `edge-hit` 的存在性当「跑的是候选」
的指纹。这三个属性是 **att-001（`308ee13`）就已加入**的（`308ee13:client/components/EdgeLayer.tsx:231,232,243`），
而 att-002 **没有改动 `EdgeLayer.tsx` 一个字节**（`git diff --name-only 308ee13 c45c1b3 -- client/components/`
为空）。也就是说它们对 `308ee13` 与 `c45c1b3` **同时成立**，无法区分——而这一对恰恰是阻断二要区分的。

**新指纹**：只用两侧真正不同的量，全部取自 `client/edge-router.ts` 的路由输出（att-002 唯一改动的模块）。
下表三列分别在同一份 13 边 / 9 卡 fixture 上跑同一个探针，路由器分别 import 自
`308ee13:client/edge-router.ts`、候选 `c45c1b3`、以及候选的变异 E12（关掉错开台阶族）：

| 指纹 | `308ee13`（att-001） | `c45c1b3`（候选） | 变异 E12（候选+改坏） |
| --- | --- | --- | --- |
| `http-core` 末端是否横滑进端口（末段为 `M 236 381 L 114 381 L 114 602 L 236 602`） | **否**，末段 `L 236 581 L 236 602` 为竖直到达（`portEdgeRun = 0`） | **是**，`portEdgeRun = 122` | 是（不变） |
| `app-telemetry` 是否甩到 `x = 1324` | **否**，`M 236 224 L 236 256.5 L 114 256.5 L 114 263.5 L 726 263.5 L 726 417 L 712 417 L 712 445` | **否**，`M 236 224 L 236 238 L 243 238 L 712 238 L 712 445` | **是**，`M 236 224 L 236 238 L 1324 238 L 1324 256.5 L 712 256.5 L 712 445` |
| `gap = 0` 场景是否穿卡 | **穿**：`crossSegs = 1`，`M 236 224 L 236 360`（竖直线段直穿正下方卡） | **不穿**：`crossSegs = 0`，`M 236 224 L 114 224 L 114 353 L 236 353 L 236 360` | 不穿（不变） |

三个指纹各自都能分开 `308ee13` 与 `c45c1b3`；前两个还能把「候选」与「候选被改坏」分开，正好构成负向对照。
第一行的 `http-core` 最适合当「跑的是候选还是上一版」的判据：它是 att-002 **最显眼的一处行为差异**
（从竖直到达改成横滑进端口，代价是 122px 贴边，即下文已知取舍），并且能直接对上候选自身的评分取舍。
两条 `http-core` 路由在候选自身的评分下逐项对账：
`308ee13` 形态 `penalty=0 len=465 bends=6 shared=42 portEdge=0`，候选形态 `penalty=0 len=465 bends=2 shared=0 portEdge=122`；
候选之所以弃前者，正是 `shared`（42px × 200 = 8400）远大于 `portEdge`（122 × 40 = 4880）。

未使用任何「临时替换 `v0.1.0-test/dist` 再还原」的手法：候选代码由本 worktree 构建成独立页面
（`tmp/g017-att2/page/`，esbuild bundle），经本地 http 服务在**真实 WebView2**（Chromium 158）中打开。
页面里的 live DOM 判据（`data-hovered`、`edge-hit-*` 等）**保留作行为描述**（它们说明 hover 机制在位），
但**不再承担「跑的是 308ee13 还是 c45c1b3」的举证责任**——那是上表的职责。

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

同一 `gapScene`（`client/tests/edge-routing-lanes.test.ts:227-246`，源卡 `y=132`、target `y=360`）在 `308ee13`
与候选上的实测逐位对照（`docs/evidence/g017-measure.ts` 可独立复跑）：

| gap | `308ee13` | 候选 |
| --- | --- | --- |
| 0 | `penalty=8649`，`M 236 224 L 236 360` **直线穿卡** | `penalty=0`，`M 236 224 L 114 224 L 114 353 L 236 353 L 236 360` |
| 10 | `penalty=0` | `penalty=0`，`M 236 224 L 114 224 L 114 363 L 236 363 L 236 370` |
| 44 | `penalty=0` | `penalty=0`，与 `308ee13` 同形 |

根因（与评审判定一致）：`candidateRoutes` 中除横向先走族以外的候选都 `{x1,y1}` 起步并**先竖直向下**，源端口正下方贴卡时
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

**口径映射（「每对 ≤ LANE_STEP」⇔ 主管字面的「1 条边」）**：主管要求的「最多 1 条边」=「fan-in 里至多一条边
能独占竖直到达」，剩下 n−1 条必须另有去处。断言写成的是**每对**的像素上界 `≤ LANE_STEP`（7px）。二者关系是
**后者更强**，不是等价：若某对共享超过一个 lane step，那至少两条边的竖直接近拉开了 > 7px，也就是有第二条边
同样「独占」了一段端口列——正是「1 条边」口径要禁的状态。反向不成立：每对 ≤ 7px 并不声称「恰好 1 条边」
（例如 5 条边按 0 / 3.5 / 7px 阶梯转入，每对都合规，但没有一条独占）。所以像素上界是可断言、可变的定量替身，
而计数式「1 条边」在真实布局里既不可达（0px 间距要求）也不好定义；本断言**比字面口径更严**。

**「数学下界」措辞收窄**：完整 polyline 上残余共线重叠合计 115.5px / 18 对，最差对
`db-core × authz-core = 17.5px`。它不是单一的「端口竖列下界」，而是**两段不同机制叠加**：同一 turn-in 高度
`y=598.5` 上的横段重合 **14px**（`(250,598.5)→(236,598.5)` 与 `(257,598.5)→(236,598.5)`）+ 端口列
`x=236` 上 `y 598.5→602` 的竖向重合 **3.5px**。前者属「同 turn-in 高度横段重合」，不在端口竖列的论证范围内；
后者才是端口竖列下界（3.5px）。其余 17 对里最大值 7.0px（`config-core × telemetry-core`），全部 ≤ 一个 lane step。
量级仍可接受（单个 lane step 量级），但**不能**用单一「端口竖列下界」去解释 17.5px 那一对。

被否方案：给 `http-core` 单独造绕行候选把它也拉离顶边——实测收益是超集，且会把 `app-telemetry` 甩到
`x=1324`（612px excursion），等于拿一个缺陷换另一个（见 `docs` 与 mutation E12）。

## 自动化断言

- `client/tests/edge-routing-lanes.test.ts`（**26** 条，att-003 实测 `node --test` 报 `tests 26 / pass 26`）。
  att-002 的 doc 曾写「新增 26 条」，那是把总数当成了新增数：`308ee13` 是 **21** 条，att-002 增 **5** 条
  （gap=0、gap 全档、gap 非空对照、去掉悬空 legacy 断言后的端口本体断言、x=1324 回归），21 + 5 = 26。
  本文件内要点：
  - 「端口附近不重逢」的真实本体版（旧的量「端口竖直段」只是**代理指标**，新算法让两条边横着进端口时该量为 0，
    代理失效——与 g-016 的 SSR 盲 `useEffect` 断言同类，已改成直接测「端口附近不重逢」）；
  - 该断言**仍能杀掉 legacy 算法**（内建对照断言）；
  - `gap = 0 / 4 / 10 / 24 / 44` 全净 + 一条非空断言（直线穿卡必须被检出、横向先走确实可用）；
  - 「不得为去重叠把路线甩到画布另一端」（`app-telemetry` x=1324 回归）。
- `scripts/mutation-check-edges.sh`（**12** 个变异，全部变红）：原 7 个 + 新增
  `E8 无横向先走候选`、`E9 出口坍缩到端口列`、`E10 无贴边惩罚`、`E11 转入高度离端口太远`、`E12 无错列台阶候选`。

### att-003 的改动（只收口 doc/注释，不动任何评分或候选族）

- 删除 `client/edge-router.ts` `candidateRoutes()` 末尾的「Fan-in trunk」孤儿注释（原 :694-701，8 行，含 20 行说明里的
  7 行正文 + 空行）：它描述了一个**从未实现**的候选族及其定价（「Trunk candidates score as if they cost an extra bend」），
  在该注释之后直接 `return candidates;`。危害不是排版——注释推论「所以诚实的形状是共用的 trunk」与代码实际走的
  「横向先走 + 每边错开台阶」相反，留着会让人误以为 trunk 被评估过并被否决。**选择删除而非补实现**：补实现要新增候选族
  与定价，属于改行为、改评分口径，与本轮「只收口 doc/注释」的边界冲突，且当前 115.5px / 255 段的残余已被判可接受。
  删除后逐行核对：`horizontalExits` 调用、`entryY`、两个 `push([...])` 横向先走候选全部原样保留（`git diff` 仅 8 行
  纯删除，无 `+` 行）。`candidateRoutes` 的调用点（:798、:842）与返回值形态不变。
- 本 doc 的指纹、gap 表、数字、口径映射与下界措辞如上重写。

## 复核命令

```
npm run test:everything     # 605 + 178 + 71 全绿
npm run build:check         # dist 与源码一致
npx tsc --noEmit && npx tsc --noEmit -p tsconfig.client.json
bash scripts/mutation-check-edges.sh   # 12/12 红
npx esbuild docs/evidence/g017-measure.ts --bundle --format=esm --platform=node --outfile=/tmp/m.mjs && node /tmp/m.mjs probe
```
