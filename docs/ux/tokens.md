# EA-15 视觉令牌与基础组件定稿表（EA-UX-02）

- 日期：2026-12-22
- 角色：UI/UX 设计。PO 已于 2026-12-22 接受评审结论；计时字号取值由 UI/UX Designer 定稿并已告知开发
- 依据：[visual-direction.md](visual-direction.md) §2、§4；样稿 [`tools/mockup-src/shared.css`](tools/mockup-src/shared.css)；`apps/web/src/app/globals.css`（main `e51a80b`）
- 对比度：全部按 WCAG 2.x 相对亮度公式实算（脚本口径见 [`tools/audit-mockups.mjs`](tools/audit-mockups.mjs) 中的 `lum`）。正文门槛 4.5:1，大字（≥24px，或 ≥18.66px 粗体）3:1，非文字界面元素（输入框边界、焦点环、图形状态）3:1。

结论标记：**确认** = 按原值实现；**修订** = 改为表中新值；**新增** = 原方案没有、实现需要；**删除** = 不进入产品。

## 1. 令牌分层与 EA-15 实现的核对

### 1.1 现状（2026-12-22 重新核对）

| 位置 | 实际内容 |
|---|---|
| EA-15 草稿 PR #8（分支 `zhaoyoushen/ea-15-ui-tokens`，提交 `3398d76`；分支已并入 main `19c4944`，PR 截至 2026-12-22 仍是草稿、未合并） | `globals.css` 用一层 `@theme`：先 `--color-*: initial`、`--radius-*: initial`，再定义 22 个颜色令牌（`booth`、`signal`、`flow`、`alert` 各带 `-deep/-tint/-ink`，加 `flow-ink`、`alert-line`、`neutral-tint`、`white`、`ink/ink-2/muted/paper/surface/line`）、三级圆角 `sm/md/lg`、6 个字号令牌。字体在 `@theme inline` 里接 `next/font/local` 变量。旧样式整体进 `@layer components`，旧的 5 个 `:root` 变量保持原值。 |
| visual-direction.md §4.1 | 一层 `@theme`，命名与 PR #8 一致（`--color-booth`、`--radius-sm`）。 |
| 样稿 `shared.css` | 一层，命名是 `--booth`、`--radius-s/m/l`，另有 8 个硬编码色值。 |

### 1.2 结论

- **接受 PR #8 的一层命名**（`booth`/`signal`/`flow`/`alert` + `-deep/-tint/-ink`），不再要求本文初稿提出的“`--ref-*` 基础值 → 语义 → 组件”三层写法。理由：开发已把令牌名定为结构定稿；方案里每个令牌本来就只对应一种状态含义（“颜色只表达状态”），一层名字在 V1 规模下足够；再加一层会让 Tailwind 工具类名变长，学习成本更高。代价：将来如果换品牌色，要在 `@theme` 里改值，而不是改一层映射，影响可控。
- 第 2、6 节的令牌名一律用 PR #8 的最终名；初稿的语义名只作为“用途”说明，不再当令牌名。
- 样稿 `shared.css` 的命名差异（`--booth`、`--radius-s`）只影响样稿，不影响产品，不再修改。

## 2. 颜色

### 2.1 颜色令牌（最终名以 PR #8 `globals.css` 的 `@theme` 为准，核对于头提交 `3cb08bf`）

令牌名一律用 PR #8 的最终名（Tailwind 工具类为 `bg-<名>`、`text-<名>`、`border-<名>`）。本文初稿用过的语义名（`fg`、`primary`、`status-local` 等）不再当令牌名用，含义写在“用途”一栏。

| 令牌（最终名） | 取值 | 用途（语义） | 实测对比度 | 结论 |
|---|---|---|---|---|
| `paper` | `#EEF2EE` | 页面背景 | — | 确认 |
| `surface` | `#FFFFFF` | 卡片、列表、操作栏、面板的底 | — | 确认 |
| `white` | `#FFFFFF` | 深色或彩色底上的文字（主按钮、实心危险按钮）；深色录音屏上的主文字和焦点环 | 在 `booth` 6.41、`alert` 5.20、`booth-deep` 10.21、`ink` 15.34 | 确认（与 `surface` 同值、含义不同，保留两个名字） |
| `ink` | `#15282A` | 正文、标题；深色录音屏的底 | 白底 15.34；页面底 13.57 | 确认 |
| `ink-2` | `#3D5150` | 次要正文、未选中筛选；灰底上的文字 | 白底 8.43；页面底 7.45；`neutral-tint` 上 6.94 | 确认 |
| `muted` | `#5A6B66` | 元信息（时间、录入人）、字段名；禁用按钮文字 | 白底 5.63；页面底 4.98；`neutral-tint` 上 4.64；`#E2E6E3` 上 4.47（不足） | 确认，只用于白底、页面底和 `neutral-tint` 上 |
| `line` | `#D6DDD6` | 分隔线（装饰） | 白底 1.38 | 确认，**只用于分隔线** |
| `line-strong` | `#7C8C86` | 输入框、搜索框、可点卡片的边界 | 白底 3.53；页面底 3.12 | 确认（PR #8 已加；原方案输入框用 `line`，1.38:1，不满足 WCAG 1.4.11） |
| `booth` | `#1D6B52` | 主操作底、选中态、品牌 | 白字 6.41；作文字或边框在白底 6.41、页面底 5.67 | 确认 |
| `booth-deep` | `#0F4A38` | 主按钮按下、次按钮文字、“你改过” | 白字 10.21；在 `booth-tint` 上 8.64 | 确认 |
| `booth-tint` | `#E3EFE8` | 选中项底、“已确认”标签底、次按钮按下 | `booth` 字 5.42 | 确认 |
| `signal` | `#F2B705` | 待处理 / 在手机上：标签边框、横幅色条、角标底 | 白底 1.82（不能当文字或唯一标识，见 §2.3 豁免）；`ink` 字在其上 8.44 | 确认，只作底色、色条、边框，必须同时有文字 |
| `signal-ink` | `#6B4E00` | 黄底和白底上的文字 | 在 `signal-tint` 7.02；白底 7.74；页面底 6.84 | 确认 |
| `signal-tint` | `#FFF4CC` | 黄色横幅、“在手机上”标签底、占位符底 | — | 确认 |
| `flow` | `#2F6FB0` | 处理中图形（旋转圈）；**焦点环**（不另设 focus 令牌，直接用 `flow`） | 白底 5.22；页面底 4.62；在 `flow-tint` 上 4.45（不作浅蓝底文字）；在 `ink` 上 2.94 | 确认；深色录音屏上的焦点环用 `white`（15.34），EA-17 做 |
| `flow-ink` | `#1D4874` | 浅蓝底上的文字（“转写中”标签、信息横幅） | 在 `flow-tint` 8.01；白底 9.41 | 确认 |
| `flow-tint` | `#E4EEF8` | 信息横幅、处理中标签底 | — | 确认 |
| `alert` | `#C8372D` | 危险按钮文字和边框、失败图形、停止键 | 白底 5.20；白字在其上 5.20；页面底 4.60；在 `alert-tint` 上 4.37（不作浅红底文字） | 确认 |
| `alert-ink` | `#A3271F` | 浅红底上的文字、红色提示条底 | 在 `alert-tint` 6.16；白字在其上 7.32 | 确认 |
| `alert-tint` | `#FBE7E4` | 红色横幅、失败标签底、危险按钮按下 | — | 确认 |
| `neutral-tint` | `#E6EAE7` | “时间已校正”等中性标签、只读说明块、离线胶囊；**禁用按钮底** | `ink-2` 在其上 6.94；`muted` 在其上 4.64 | 确认（样稿里 `#E2E6E3`、`#E6EAE7` 两个灰合并成这一个） |
| （已删除）`alert-line` | `#E4A59F` | 原危险按钮边框 | 白底 2.06 | 已在 PR #8 删除，改用 `alert` |
| （已删除）`#7D1F18` | — | 样稿红色横幅文字 | 8.48 | 不进令牌，统一用 `alert-ink` |

**不另设令牌、按约定落地的几项**：

| 初稿里的名字 | 最终做法 |
|---|---|
| `--color-line-strong` | 就是 `line-strong`（PR #8 已有） |
| `--color-focus` | 不另设令牌，直接用 `flow`（`focus-visible:outline-flow`）；深色录音屏上用 `white`，EA-17 做 |
| `--color-scrim` | 不另设令牌，写成约定 `ink/45`（Tailwind 透明度写法，如 `backdrop:bg-ink/45`） |
| `--color-on-dark`（录音屏主文字） | 用 `white` |
| `--color-on-dark-secondary`（`#B9C6C2`）、`-live`（`#FF8A80`）、`-success`（`#9FE0C3`）、`-warn`（`#FFD27A`） | PR #8 的 `@theme` 里没有对应颜色，不发明新名字。录音屏次要文字、“正在录音”、电平条、深色提示条里的强调、“没听到声音”提示的颜色用 `white`、`booth-tint` 等现有令牌或其透明度写法，**在 EA-17 落地**；如 EA-17 确认需要专用色，再在该故事里新增令牌并附对比度 |
| 禁用底、禁用字 | 用 `neutral-tint`、`muted`，不另设 disabled 令牌，不用整体半透明（半透明实测 2.85:1） |

### 2.2 颜色规则（补充原方案 §2.1）

- 原方案“颜色只表达状态”“颜色 + 图形 + 文字”两条**确认**。
- **新增**：页面上不要用整体降低不透明度表示“锁住/保存中”。实测样稿 10 的初版把内容区设为 60% 不透明，文字对比度降到 2.5–4.19，低于 4.5。保存中改为锁住输入、按钮显示“正在…”，内容保持原对比度。
- **新增**：浅色状态底（`signal-tint`、`flow-tint`、`alert-tint`、`booth-tint`）上的文字一律用对应的 `signal-ink`、`flow-ink`、`alert-ink`、`booth-deep`，不用状态主色本身（浅蓝底上的 `flow` 4.45、浅红底上的 `alert` 4.37 都不过）。

### 2.3 非文字对比度的豁免（UI/UX Designer 决定，2026-12-22）

- **规则**：3:1 的非文字对比度（WCAG 1.4.11）只要求“识别组件或状态所必需的图形”。同时有文字和图形表达同一个意思、去掉它也不丢信息的装饰性颜色，不要求 3:1。
- **豁免的 4 处**：
  1. 状态标签的浅色底对白色卡片（1.10 到 1.21）；
  2. “待确认”标签的黄色边框（`signal` 对白底 1.82）；
  3. 警告横幅左侧的黄色条（对横幅底 1.65）；
  4. 面板抓手（`line` 对白底 1.38）：面板不支持拖动关闭，抓手只是装饰。
- **豁免的条件**：
  - 标签和横幅必须始终带文字和图形，文字对比度不低于 4.5；
  - 任何状态都不能只靠这些颜色区分；
  - 面板必须有“关闭”按钮、Esc 和点遮罩三种关闭方式。如果以后面板支持拖动关闭，抓手要改到 3:1 以上。
- **不豁免、仍要 3:1 的**：输入框边框（`line-strong`）、按钮边框、焦点环（`flow`）、图标。

## 3. 字体与字号

| 令牌（PR #8 最终名） | 原值 | 结论 | 理由 |
|---|---|---|---|
| `font-sans` | Barlow + 系统中文栈 | 确认 | 实测离线（拦掉 Google Fonts）时回退系统字体，360 宽下没有溢出 |
| `font-num` | Barlow Semi Condensed 700 | **确认保留**（PR #8 已实现），**修订**：所有 `font-num` 用处同时加 `tabular-nums` | 实测 72px：Semi Condensed 不等宽时 `00:27` 165px、`11:11` 115px，计时每秒宽度跳动；加等宽数字后都是 173px。Barlow 700 等宽为 183px，也放得下，所以半窄体不是必需，但已经做完，删掉也省不了工期 |
| 邮件正文字体 | `"Barlow", Georgia` | **修订**为 `font-sans` | 样稿离线渲染时回退到 Georgia 衬线体（截图 `screenshots/states/07-email-draft-01-360x640.png`），和全产品不一致 |
| 字重 | 400 / 600 / 700 | 确认；500、650 删除（原方案已写） | |
| `text-body` | 16px / 1.55 | 确认 | 输入框必须 ≥16px，否则 iOS Safari 聚焦时会自动放大页面 |
| 中文段落行高（不设令牌） | 1.6–1.7 | **修订为单值 1.65**，约定写 `leading-[1.65]` | 区间无法实现成一个令牌 |
| `text-meta` | 14px | 确认 | |
| `text-label` | 13px（最小） | 确认，限：标签、字段名、标签胶囊；不用于句子 | Backlog 通用验收“最小 13 px” |
| `text-title` | 18px | 确认 | |
| 分组标题（不设令牌，用 `text-body font-semibold`） | 17px（列表分组）/ 15px 常规（字段分组 `group-h`） | **修订**：统一 16px / 600 | 样稿 04 的“客户是谁”15px 常规体在截图里像正文，分组不明显 |
| `text-name` | 24px / 700 / 1.25 | 确认；**新增**规则：允许任意位置折行（`overflow-wrap:anywhere`），不截断 | 长公司名、长邮箱（样稿 10 第 2 屏） |
| `text-timer` | 72px / 1 | **修订为 `clamp(48px, 9dvh, 72px)`**，行高 1 确认（UI/UX Designer 定稿） | 用 `dvh` 是因为手机浏览器地址栏会占高度；初稿的 `clamp(52px, 11vh, 72px)` 在 640 高的屏上仍有 70px，几乎没有缩小。360×640 下 72px 加口述标签会把停止键挤出首屏（评审 P0-1） |
| 中文字距 | 0 | 确认 | |

## 4. 间距、圆角、触控

只有颜色、圆角、字号、阴影、字体是 `@theme` 变量；其余按下表“落地方式”用 Tailwind 自带工具类或约定写法，不另加令牌。

| 项 | 值 | 结论 | 落地方式 |
|---|---|---|---|
| 间距 | 4 / 8 / 12 / 16 / 24 / 32px | 确认（4px 基准） | Tailwind 自带的 `p-1`…`p-8`、`gap-*`、`m-*`（1 = 4px），不另加令牌 |
| 页面左右边距 | 16px | 确认 | 约定 `px-4` |
| 圆角 `sm` / `md` / `lg` | 8 / 14 / 22px | 确认 | `@theme` 变量 `--radius-sm/md/lg`（PR #8 已有），工具类 `rounded-sm/md/lg` |
| 胶囊、圆形 | 999px | 确认，以 §7.1 为准 | 用 Tailwind 的 `rounded-full`，不设 `--radius-full` |
| 最小触控 | 44px | **新增**：一切可点区域的下限，含文字按钮、横幅动作、链接 | 约定 `min-h-11`（宽度不足时加 `min-w-11`） |
| 标准触控 | 48px | 确认：普通按钮、输入框、筛选、次操作 | 约定 `min-h-12` |
| 主操作 | 56px | **新增/修订**：底部操作栏和面板里的主操作从 48px 提到 56px，单手拇指盲按更稳 | 约定 `min-h-14`（建议做成 Button 的 `size="lg"`） |
| 大录音按钮高 | 220px | **修订为 200px**（360×640 下给“打字 / 拍名片”留出首屏位置）；**同一屏有横幅时 160px**（2026-12-22，EA-08：横幅出现时保证“打字记录 / 拍名片”仍在首屏内；字号、麦克风圆不变，只减留白，见 states.md §1“有横幅时的录音大按钮”） | 组件内写 `h-50`，有横幅时 `h-40`，不设令牌（EA-17） |
| 停止键直径 | 112px | **修订为 96px**，停止区固定在底部（样稿 02、08） | 组件内写 `size-24`，不设令牌（EA-17） |

## 5. 阴影、动效、层级

| 项 | 值 | 结论 | 落地方式 |
|---|---|---|---|
| 浮层阴影 | `0 10px 30px rgba(21,40,42,.30)` | 确认，**只用于**提示条和底部面板 | `@theme` 变量 `--shadow-overlay`（PR #8 尚无，由第一个用到 Toast 或 Sheet 阴影的故事加入） |
| 大录音按钮“厚度” | `inset 0 -6px 0` + `booth-deep` | 确认（唯一装饰） | `@theme` 变量 `--shadow-capture`（EA-17 加入） |
| 卡片阴影 | 无 | 确认（原方案 §2.5） | — |
| 旋转圈 | 0.9s linear 循环 | 确认 | Tailwind 自带 `animate-spin`，配 `motion-safe:` |
| 录音脉冲 | 1.6s ease-out 循环 | 确认，只用于录音中 | 如需工具类，用 `@theme` 的 `--animate-pulse-ring`（EA-17 加入），配 `motion-safe:` |
| 骨架呼吸 | 1.4s 明暗 | **新增**（加载占位） | 如需工具类，用 `--animate-skeleton`；也可直接用 Tailwind 自带 `animate-pulse` |
| 面板上滑 | 200ms ease-out | 确认不做自定义动画，原生 `<dialog>` 直接出现（见 §7.2） | — |
| 提示条时长 | 成功 4s 自动消失；失败不自动消失 | **新增** | 代码常量（例如 `TOAST_SUCCESS_MS = 4000`），不进 CSS |
| 减少动态 | 全部动画关闭，旋转圈换成静态“…”文字 | 确认 | `motion-safe:` / `motion-reduce:` 变体 |
| 层级 · 贴边条 | 底部导航、操作栏、顶部条 | **新增** | 约定 `z-10` |
| 层级 · 提示条 | — | **新增** | 约定 `z-30` |
| 层级 · 面板 | 遮罩和面板 | **新增** | 约定 `z-40`；用原生 modal `<dialog>` 时由浏览器顶层处理，通常不需要 |

## 6. 基础组件外观清单

原方案 EA-15 组件：`Button`、`StatusChip`、`Card`、`ActionBar`、`Banner`、`EmptyState`、`Sheet`；EA-16 `SyncPill`；EA-18 `FieldGroup`。评审结论：

- **确认**以上 9 个。
- **合并**：`EmptyState` 同时承担“出错整块”（样稿 09 第 2 屏、11 第 4 屏、12 第 5 屏），加一个 `tone`（`neutral` / `error` / `success`）即可，不另做 `ErrorState`。
- **新增 2 个**：`Toast`（成功和失败两种，原方案只在录音后用过一次，实际导出、确认、复制都要用）、`Skeleton`（一个通用占位行）。
- `SyncPill` 用 `StatusChip` 加大尺寸实现，不单独设计样式。

令牌名用 PR #8 的最终名（见 §2.1）。

| 组件 | 默认 | 按下 | 聚焦 | 禁用 | 加载 | 出错 |
|---|---|---|---|---|---|---|
| Button · primary | `booth` 底、`white` 字、`min-h-12`（主操作 `min-h-14`）、`rounded-md` | `active:bg-booth-deep` | 3px `flow` 焦点环、外偏移 3px | `neutral-tint` 底、`muted` 字（4.64:1），不降不透明度 | 旋转圈 + “正在…”文字，`aria-busy`，宽度不变 | 不在按钮上显示；错误放就近横幅或字段下 |
| Button · secondary | `surface` 底、1.5px `booth` 边框、`booth-deep` 字 | `active:bg-booth-tint` | 同上 | 同上（边框同底色） | 同上 | — |
| Button · ghost / text | 透明底、`ink-2` 或 `booth-deep` 字；最小 `min-h-11 min-w-11` | `active:bg-neutral-tint` | 同上 | `muted` 字 | — | — |
| Button · danger | `surface` 底、1.5px `alert` 实线边框、`alert` 字 | `active:bg-alert-tint` | 同上 | 同 secondary | 同上 | — |
| Button · danger-solid | `alert` 底、`white` 字 5.20:1 | `active:bg-alert-ink` | 同上 | 同上 | 同上 | 只用于**二次确认里不能自己撤销的最终动作**。现有六处：仍然移除（14-06）、放弃并加入（15-13）、作废链接（14-11）、把自己降为成员（14-13）、放弃这 N 条并退出（或并换账号，16-03、16-04）、被移除成员的删除这 N 条并退出 / 放弃这 N 条（16-05、states.md §8）。可以随时改回来的动作（例如给别人改角色）和不是危险的确认（例如生成新链接 14-12，用实心主按钮）不用（EA-03b 补充，PO 2026-12-22） |
| StatusChip | `text-label` 600、`rounded-full`、颜色 + 图形 + 文字（见 ia-and-flows §4），统一高 24px | 不可点 | — | — | “处理中”类带旋转圈 | 失败类：`alert-tint` 底、`alert-ink` 字 |
| Card / List | `surface` 底、`rounded-lg`、无阴影；行高 ≥56，行间 `line` 分隔 | 可点行：`active:bg-neutral-tint` | 整行焦点环（内偏移） | 文字 `muted`，并写明原因 | 用 Skeleton 行代替 | — |
| ActionBar | `surface` 底、上边线 `line`、内边距 10/16、底部加 `env(safe-area-inset-bottom)`；两按钮用 `grid-cols-[8rem_1fr]`：次按钮固定 8rem（128px），主按钮占其余。/join 确认页的“不加入”和“加入”等高，都是 56px（states.md §8.1，UI/UX Designer 2026-12-22） | — | — | 整栏禁用：两按钮都禁用 | 主按钮加载时次按钮禁用（见下方“加载规则”） | 错误放内容区顶部横幅，操作栏不变 |
| Banner | 左 4px 色条 + 浅底（`signal-tint` / `alert-tint` / `flow-tint`）+ 对应 `*-ink` 文字；标题 `text-body` 加粗 + 一句说明；右侧动作的可点区域不小于 44×44（宽和高都算；实现：EA-20，现在外壳级错误横幅的“刷新”宽只有 40px）；**同一屏最多一条**（评审 P0-2） | 动作按下：下划线加粗 | 动作焦点环 | — | — | 本身就是出错的载体（`alert` 语气） |
| EmptyState（含出错块） | 居中或白块；图标 44px 圆（可选）+ `text-title` 700 标题 + 一句说明 + 一个按钮；不放插画 | — | — | — | — | 出错时：`alert-tint` 底 `alert-ink` 感叹号圆 + “重新读取 / 再试一次” |
| Sheet | 原生 modal `<dialog>`（`showModal()`），`surface` 底、顶部 `rounded-lg`、抓手条（装饰，见 §2.3）、标题 `text-title` 700、右上“关闭”；遮罩 `ink/45`；按钮纵向排列，主操作在上，危险动作在中间，取消在最下 | — | 见下方“Sheet 的焦点” | — | 见下方“加载规则” | 阻断型出错（写入本地失败、版本冲突）用 `role="alertdialog"` |
| Toast | `ink` 底、`white` 字，左侧图形，最多两行，可带一个文字动作；距底部导航 12px；`z-30` | — | 动作可聚焦 | — | — | 失败版：`alert-ink` 底、`white` 字（7.32:1），不自动消失 |
| Skeleton | `#DFE5E0` 圆角 6px 条（样稿取值，实现时可用 `neutral-tint`），高 14/20px，宽 40/60/80% | — | — | — | 呼吸动画，减少动态时静止 | 超过 10 秒转为出错块 |
| SyncPill | StatusChip 大号版，高 44；四种状态 | 打开同步面板 | 焦点环 | — | “上传中”带旋转圈 | “N 条无法上传”红色 |
| FieldGroup | 分组标题 `text-body` 600；字段行 ≥56px，**整行可点**（`label` 包住输入）；字段名 `text-label` 600 `muted`；值 `text-body`；只标“你改过”（`booth-deep` 600），**不逐个标“AI 填写”**（评审 P1-3） | 点行进入编辑 | 输入框 `line-strong` 边框 + 焦点环 | 只读：去掉输入框，纯文本 | — | 行底 `alert-tint`，输入框 2px `alert` 边框，下方 `alert-ink` 说明（上限和超出字数以接口契约为准） |
| Input / Textarea | `surface` 底、1.5px `line-strong` 边框、`rounded-md`、`min-h-12`、`text-body`（16px） | — | 2px `booth` 边框 + 焦点环 | `neutral-tint` 底、`ink-2` 字 | 保存中锁住输入，内容保持原对比度（§2.2） | 2px `alert` 边框 + 下方一行出错说明：前面一个 `alert` 色圆形“!”图标（18×18px，白色 12px 700 的“!”，和文字间距 6px），后面是 `alert-ink` 14px 文字（`text-meta`）；图标是装饰，`aria-hidden`；`aria-invalid` + `aria-describedby`（指向说明文字）。规则见下方“表单校验” |
| BackBar（返回条） | 二级页面顶部，`paper` 底（和页面底色相同，不用 `surface` 白底；UI/UX Designer 2026-12-22 决定）、下边线 `line`，sticky；高 56px 左右（实测 EA-16 为 57px，含 1px 分隔线）；左侧一个返回链接“‹ 某某”（`booth-deep` 字，600），只有返回链接，不放页面标题（标题是正文里的 h1，避免重复） | `active:bg-neutral-tint` | 3px `flow` 焦点环、外偏移 3px，完整不被切 | — | — | 返回链接可点区域不小于 44×44（实测 58×44）；读屏名称写成“返回某某”（例如 `aria-label="返回我的"`；返回条文字本身已经是“回到首页”时，读屏名称就是“回到首页”）。滚动容器的 `scroll-padding-top` = 返回条高 + 8px。横屏（矮视口）下面板里最后一个按钮的焦点环不能被切掉：面板滚动区底部留 8px（实现：EA-20）。用在 /team（“‹ 我的”）、展会设置、已登录用户的 /join（“‹ 回到首页”，EA-03b） |
| BottomNav（底部导航） | 四个固定入口，`surface` 底、上边线 `line`；当前项 `booth-deep` 字 700 + 顶部 3px `booth` 指示条；“待处理”角标 `signal` 底 `ink` 字，高 20 | — | 整项焦点环 | — | — | **角标不能和当前项的指示条重叠**：角标顶边在指示条下沿之下至少 2px（样稿：指示条在项顶 −7 到 −4px，角标顶边在 0，间隔 4px）。EA-16 验收 L6（实现：EA-07 接入待处理数字时）。**“记录”红点**（EA-08，states.md §1.1）：有内容距离删除不到 24 小时、当前不在记录页时，“记录”图标右上一个 10px `alert` 圆点，外圈 2px `surface`，不带数字；顶边离项顶 3px，和当前项指示条（−7 到 −4px）隔开，同样不能重叠；读屏在标签名后读“有内容 24 小时内删除”（实现：EA-08 / EA-17，样稿 17-04） |

**表单校验（Input 出错，EA-16 验收 L1、D4，UI/UX Designer 2026-12-22 决定）**（实现：EA-20，或 EA-21 复用这个表单时；保存中锁住输入随 EA-18 的 ActionBar `busy` 属性）：

- **不用浏览器原生的校验气泡**：表单加 `noValidate`，由前端校验。原生气泡的样式和语言跟随浏览器（验收时这台机器显示英文），不受控。
- **统一用字段级出错样式**：输入框 2px `alert` 边框；输入框下方一行 `alert-ink` 说明；输入框加 `aria-invalid="true"`，`aria-describedby` 指向这行说明。
- **出错说明前面有“!”图标**（UI/UX Designer 2026-12-23 决定；样稿从 EA-UX-02 起就这样画，之前 tokens.md 没写）：出错说明是一行，前面一个 `alert` 色实心圆形图标，直径 18px，里面是白色 12px 700 的“!”；图标和文字间距 6px，图标顶边比文字行顶低 2px（和第一行文字对齐）；后面是 `alert-ink` 14px 文字（`text-meta`），说明长时文字在图标右侧折行，图标不跟着折。说明整体离输入框 6px（样稿 `.err-text`：`display:flex; gap:6px; margin-top:6px`；`::before` 18×18、`margin-top:2px`）。
  - 图标是装饰，加 `aria-hidden="true"`（或像样稿一样用 CSS 伪元素画），读屏只读说明文字；`aria-describedby` 指向文字。
  - 理由：出错说明和普通的辅助说明（例如公司英文名下面的说明文字）都在字段下面，不能只靠颜色区分（WCAG 1.4.1），色弱用户也要能看出这是出错。
  - 实现：随 EA-20 的表单校验统一做（同一个出错说明组件）。PR #31（EA-03b）的粘贴框这次不带图标，可以接受，EA-20 时一并换上。
- **时机**（UI/UX Designer 2026-12-23 修订，EA-03b 第二轮验收 N1；原来写的是“之后在字段失去焦点（blur）时重新校验那个字段”，作废）：
  - 第一次提交时校验全部字段，焦点落到第一个出错的字段。
  - 某个字段的出错说明出现之后，在**输入时**（`input` 事件）重新校验这个字段：内容已经有效，马上去掉出错样式和说明；仍然无效，说明的文字跟着当前内容走（例如超出字数时“现在多了 M 个”的 M 随输入更新，空着和不是邀请链接两种说明随内容切换）。
  - 失去焦点（blur）时不去掉、也不更换出错说明。
  - 第一次提交之前，用户还在输入时不报错。唯一的例外是字数超限，见下方“字数超限”。
  - 原因：出错说明在失去焦点时消失，下面的按钮会在用户点下去的那一瞬间上移一行（实测 29px），这一下点不中，要点第二次（EA-03b 验收，14-04 和 15-17 的粘贴框）。输入时更新，布局变化发生在打字的时候，不在点按钮的时候。
  - 原则：加上或去掉出错说明，不能发生在用户点按钮的那一下。
- **字数超限**（UI/UX Designer 2026-12-23 决定；一条规则管三处：打字记录 02-03、核对资料 10-03、公司背景与术语页 14-16）：
  - **输入时就显示**，不等提交。这是“第一次提交之前不报错”的唯一例外：用户是在打字或粘贴长内容时超出的，等点了保存才说就太晚了。说明里的超出字数随输入更新，删到上限以内马上去掉。这和“时机”的原则不冲突：变化发生在打字的时候，不在点按钮的时候。
  - 计数按各界面的规定（公司背景与术语页先去掉首尾的空格和换行再按字符数计，states.md §0）；内容不清空、不自动截断。
  - **主按钮禁不禁用，看原因是不是一定看得见**：
    - 只有一个输入框、计数一直在屏幕上的界面（02-03 打字记录）：超限时主按钮（“存下来”）禁用，删到上限内恢复。原因就在按钮上方，看得见。
    - 有多个字段、会滚动的页面（10-03 核对资料、14-16 公司背景与术语）：主按钮**不禁用**。超限时点主按钮不发请求，焦点和滚动位置落到第一个超限的字段。理由：超限的字段可能滚出了屏幕，按钮灰着却看不到原因。
  - 已有的画法不动：02-03 的计数变红、10-03 的红底行。
- **文案**：说清要填什么，例如必填项写“请填写展会名称”“请选择开始日期”，不写“必填项不能为空”这类笼统说法。
- **跨字段校验**（UI/UX Designer 2026-12-23 改写，按样稿 13-02 的画法）：出错样式加在后一个字段上，`aria-invalid` 和 `aria-describedby` 也在后一个字段上；说明放在后一个字段下面。两个字段并排在同一行时（例如开始和结束日期），说明放在这一行下面、占整行宽度，不挤在半宽的那一栏里。例如结束日期早于开始日期时，结束日期红边，这一行下面写“结束日期不能早于开始日期”（13-02）。
- **服务器返回的校验错误**（架构师 2026-12-22 补充）：指出了具体字段的，显示在那个字段下面，和前端校验同样的样式，并把焦点放到第一个出错的字段；没有指出字段的，用页面顶部的一条红色横幅（同一屏只一条）。
- **保存中**：锁住输入框（例如 `fieldset disabled`），内容保持原来的对比度，见 §2.2，不降低不透明度。

**Sheet 的焦点（以 PR #8 的实现为准，UI/UX Designer 2026-12-22 决定）**：

- 面板用原生 modal dialog。打开时，焦点落在第一个可聚焦元素，也就是右上的“关闭”按钮。
- 面板用标题做名称（`aria-labelledby`），用说明文字做描述（`aria-describedby`）。读屏打开面板时会读出标题和说明。
- 约束：
  - 危险动作不能是面板里第一个可聚焦元素；
  - 没有“关闭”按钮的面板，焦点落在标题上（标题加 `tabindex="-1"`）。
- 按原生 modal dialog 的行为：背景不可聚焦、不可点击；不另做焦点循环。
- 关闭方式三种都要有：“关闭”按钮、Esc、点遮罩（§2.3 抓手豁免的前提）。

**加载规则（主按钮加载时其他按钮禁用、面板不可关闭）**：

- 规则保留：ActionBar 或 Sheet 里的主按钮在加载时，同组其他按钮禁用；Sheet 在加载期间不能用“关闭”、Esc 或点遮罩关闭。
- **EA-15 不实现**。由第一个在 ActionBar 或 Sheet 里有加载动作的故事实现，并纳入那个故事的视觉验收。
- 建议做成 ActionBar 和 Sheet 的一个属性（例如 `busy`），不要每个页面各写一遍。

样稿 [08–14](mockups/index.html) 已按本表画出这些状态；共用写法在 [`tools/mockup-src/shared.css`](tools/mockup-src/shared.css) 末尾“EA-UX-02 新增”一节，只作取值参考，不复制进产品代码（同 visual-direction §4.1 第 4 条）。

## 7. EA-15 草稿 PR #8 核对：给开发的回复

- 核对对象：PR #8，分支 `zhaoyoushen/ea-15-ui-tokens` 提交 `1ace51e`（含 `3398d76`）。
- 怎么看的：`git archive` 把分支的 `apps/web` 导出到仓库外临时目录，`npm ci` 后用假 Supabase 地址 `next dev --port 3322` 启动，用 Playwright 驱动 Edge 渲染 `/dev/ui`，360×640 和 390×844、2 倍像素、移动模式；同时在页面里实测按钮尺寸、文字对比度、字体加载、ActionBar 位置和计时数字宽度。看完已停掉服务器。没有进入开发的工作区，也没有在本 worktree 切分支。
- 截图（已复制进本仓库）：`screenshots/ea-15-review/`
  - `ui-360x640-viewport.png`、`ui-390x844-viewport.png`：首屏
  - `ui-360x640-full.png`、`ui-390x844-full.png`：整页
  - `ui-360x640-sheet.png`、`ui-390x844-sheet.png`：Sheet 打开
  - `ui-360x640-focus.png`、`ui-390x844-focus.png`：键盘 Tab 后
  - `ui-360x640-pressed.png`、`ui-390x844-pressed.png`：在“存下来”上按住（同时带键盘焦点环）
  - `ui-360x640-short-content.png`、`ui-390x844-short-content.png`：删掉大部分内容后 ActionBar 的位置
  - `ui-mixed-weights-390.png`：中英混排 400/600/700、13/16/24px，以及 72px 计时
- 测量脚本：[`tools/capture-ea15-preview.mjs`](tools/capture-ea15-preview.mjs)。
- **跟进（2026-12-22）**：PR #8 头提交 `3cb08bf` 已按本节修改。只读核对 `globals.css` 和组件源码确认：删除了 `alert-line`，新增 `line-strong`；`text-timer` 改为 `clamp(48px, 9dvh, 72px)`；`font-num` 带等宽数字，字体栈加了 `"Noto Sans CJK SC"`；Button 有 `active:` 按下态、禁用态用 `neutral-tint` 底加 `muted` 字、新增 `size="lg"`（`min-h-14`）和加载态；StatusChip 各语气带透明边框统一高度；Sheet 带 `aria-describedby` 说明。下面各表保留核对时的原始记录。最终令牌名见 §2.1。

### 7.1 第 1 条：颜色、圆角、字号的临时取值

颜色（对比度实算；“文字”按 4.5:1，“非文字”按 3:1）：

| PR #8 令牌 | 当前值 | 关键对比度 | 结论 | 与本文 §2 是否一致 |
|---|---|---|---|---|
| `booth` | `#1D6B52` | 白字 6.41；白底作文字 6.41；页面底 5.67 | 确认 | 一致 |
| `booth-deep` | `#0F4A38` | 白字 10.21；在 `booth-tint` 8.64 | 确认 | 一致 |
| `booth-tint` | `#E3EFE8` | `booth` 字 5.42 | 确认 | 一致 |
| `signal` | `#F2B705` | 白底 1.82（只作底、色条、边框）；`ink` 字在其上 8.44 | 确认，限定不作文字、不作唯一标识 | 一致 |
| `signal-ink` | `#6B4E00` | 在 `signal-tint` 7.02；白底 7.74；页面底 6.84 | 确认 | 一致 |
| `signal-tint` | `#FFF4CC` | — | 确认 | 一致 |
| `flow` | `#2F6FB0` | 白底 5.22；页面底 4.62；在 `flow-tint` 4.45（不作浅蓝底文字）；在 `ink` 2.94 | 确认；焦点环在深色录音屏上改白色（EA-17 时做） | 一致 |
| `flow-ink`（新增） | `#1D4874` | 在 `flow-tint` 8.01；白底 9.41 | **确认** | 一致（§2.1 已列为新增） |
| `flow-tint` | `#E4EEF8` | — | 确认 | 一致 |
| `alert` | `#C8372D` | 白底 5.20；白字 5.20；页面底 4.60；在 `alert-tint` 4.37（不作浅红底文字） | 确认 | 一致 |
| `alert-ink` | `#A3271F` | 在 `alert-tint` 6.16；白字在其上 7.32 | 确认 | 一致 |
| `alert-tint` | `#FBE7E4` | — | 确认 | 一致 |
| `alert-line`（新增） | `#E4A59F` | 白底 **2.06**，危险按钮边框在强光下看不出是按钮 | **删除这个令牌**，危险按钮边框改用 `alert`（5.20） | 一致（§6 已要求改为 `alert`） |
| `neutral-tint`（新增） | `#E6EAE7` | `ink-2` 在其上 6.94；`muted` 在其上 4.64 | **确认**；兼作禁用底色，不另设 disabled 令牌 | 一致（§2.1 合并了 `#E2E6E3`） |
| `white`（新增） | `#FFFFFF` | 在 `booth` 6.41、`alert` 5.20、`booth-deep` 10.21 | **确认**（主按钮、危险实心按钮的文字色；与 `surface` 同值但含义不同，保留两个名字） | §2.1 未单列，以 PR #8 为准 |
| `ink` | `#15282A` | 白底 15.34；页面底 13.57 | 确认 | 一致 |
| `ink-2` | `#3D5150` | 白底 8.43；页面底 7.45 | 确认 | 一致 |
| `muted` | `#5A6B66` | 白底 5.63；页面底 4.98；`neutral-tint` 4.64；`#E2E6E3` 上 4.47（不足） | 确认，只用于白底、页面底和 `neutral-tint` | 一致 |
| `paper` | `#EEF2EE` | — | 确认 | 一致 |
| `surface` | `#FFFFFF` | — | 确认 | 一致 |
| `line` | `#D6DDD6` | 白底 1.38 | 确认，**只用于分隔线** | 一致 |
| （缺）`line-strong` | — | 目标 `#7C8C86`：白底 3.53、页面底 3.12 | **新增**：输入框、搜索框的边框。EA-15 现在没有输入组件，可以随第一个用到输入框的故事（EA-18 或 EA-21）加，但令牌名先定 | 以本文为准 |

圆角：`sm 8px`、`md 14px`、`lg 22px` **确认**。胶囊用 Tailwind 的 `rounded-full`，不需要令牌。

字号：

| PR #8 令牌 | 当前值 | 结论 |
|---|---|---|
| `text-label` | 13px / 1.4 | 确认（只用于标签、字段名、状态标签） |
| `text-meta` | 14px / 1.5 | 确认 |
| `text-body` | 16px / 1.55 | 确认（输入框也必须 16px，防止 iOS 聚焦放大） |
| `text-title` | 18px / 1.4 | 确认 |
| `text-name` | 24px / 1.3 | 确认；客户名允许任意位置折行 |
| `text-timer` | 72px / 1 | **改为** `clamp(48px, 9dvh, 72px)` / 1（UI/UX Designer 定稿，已告知开发）。用 `dvh` 是因为手机浏览器地址栏会占高度；初稿写的 `clamp(52px, 11vh, 72px)` 在 640 高的屏上仍是 70px，作废。理由：360×640 下 72px 计时会把停止键挤出首屏（评审 P0-1）。EA-17 用到时改即可 |

### 7.2 第 2 条：7 个组件的外观

实测（两个视口相同）：所有按钮高 48px；状态标签高 22–24px；ActionBar 高 71px；正文文字对比度全部 ≥4.98；禁用按钮文字 **2.85**。

| 组件 | 状态 | 当前 | 改为 | 理由 |
|---|---|---|---|---|
| Button | 按下 | 只有 `hover:bg-booth-deep` 等 hover 样式。Tailwind v4 的 `hover:` 包在 `@media (hover: hover)` 里，**手机上没有任何按下反馈**（`pressed` 截图里按住时颜色不变） | 每个变体加 `active:`：primary `active:bg-booth-deep`；secondary `active:bg-booth-tint`；ghost `active:bg-neutral-tint`；danger `active:bg-alert-tint`。hover 可以保留给电脑 | 展位上单手快速点，用户要确认“点到了” |
| Button | 禁用 | `disabled:opacity-50`，实测文字 2.85:1 | 去掉 opacity；`disabled:bg-neutral-tint disabled:text-muted disabled:border-neutral-tint`（4.64:1） | 强光下禁用按钮也要读得出是什么、为什么不能点 |
| Button | 加载 | 没有加载态；预览页用“禁用 + 文字‘整理中…’”表示 | 加 `loading` 属性：显示 `SpinnerIcon`（16px）+ 调用方给的“正在…”文字，`aria-busy="true"`，同时禁用；加载时用 primary 原底色（不变灰），宽度不变 | 区分“暂时不能点”和“正在处理”；防重复提交 |
| Button | 尺寸 | 只有 48px（`min-h-12`） | 加 `size="lg"`：`min-h-14`（56px）。ActionBar 和 Sheet 里的主操作用 lg，其余保持 48 | 主操作 ≥56px（任务要求），单手盲按更稳 |
| Button | danger | `border-alert-line`（2.06:1） | `border-alert`（5.20:1）；另加 `danger-solid` 变体：`bg-alert text-white active:bg-alert-ink`，只用于二次确认里的最终动作 | 非文字对比度 3:1；样稿 14-06 需要实心危险按钮 |
| Button | 聚焦 | `outline-3 outline-offset-3 outline-flow`，截图中清楚 | 确认 | 白底 5.22、页面底 4.62 |
| Button | ghost 在横幅里 | `text-ink-2`，看起来像普通文字 | 横幅动作用 `text-current font-bold underline underline-offset-2`，保持 48px 高 | 和样稿一致，让用户认得出是可点的 |
| StatusChip | 默认 | 13px/600，各语气文字对比度 6.16–8.64，全部达标；但 `review` 有 1.5px 边框，高 24px，其他语气高 22px | 所有语气加 `border-[1.5px] border-transparent`（`review` 用 `border-signal`），统一高 24px | 同一行里的标签高度一致 |
| StatusChip | 图形 | 点、圈、旋转圈、对勾、感叹号；`note` 无图形 | 确认 | “颜色 + 图形 + 文字”规则满足；`note` 是中性提示，可以没有图形 |
| Card | 默认 | 白底、`rounded-lg`、`p-4`、无阴影 | 确认 | 与样稿一致 |
| Card | 可点 | 无按下态 | 用作可点行时加 `active:bg-neutral-tint` 和焦点环（EA-19 列表用到时做） | 同 Button 按下 |
| ActionBar | 默认 | 白底、上边线、`pt-2.5`、底部 `安全区 + 12px`；两按钮现为 `grid-cols-[8rem_1fr]`：次按钮固定 8rem（128px），主按钮占其余 | 确认；里面的主按钮用 `size="lg"`（56px） | 次按钮固定宽度，主按钮在 360 宽下也足够长 |
| ActionBar | 位置 | `sticky bottom-0` | 见 §7.3 第 2 点 | — |
| Banner | 默认 | 左 4px 色条、14px 文字、标题 14px 粗体、三种语气文字 6.16–8.01 | 标题改 `text-body`（16px）粗体，正文保持 14px | 标题是用户要一眼看到的“发生了什么”，14px 在强光下偏小 |
| Banner | 动作 | ghost 按钮，48px | 见上“ghost 在横幅里” | — |
| Banner | 用法 | — | 同一屏最多一条（评审 P0-2），写进组件注释 | 防止小屏首屏被横幅占满 |
| EmptyState | 默认 | 标题 `text-body` 600；说明 `text-meta text-muted`（白底 5.63） | 标题改 `text-title`（18px）700 | 空状态标题是页面的主信息，应比正文大一级（样稿 09-03、11-02） |
| EmptyState | 出错 | 没有 | 加可选 `icon`（44px 圆形，`alert-tint` 底 `alert-ink` 感叹号）；出错时 `action` 放“重新读取 / 再试一次” | 用同一个组件承载“读取失败”，不另做 ErrorState（样稿 09-02、11-04、12-05） |
| Sheet | 默认 | 顶部圆角 lg、抓手条、标题 18px 700、右上 ghost“关闭”、最高 85dvh、底部安全区 + 24px | 确认 | — |
| Sheet | 间距 | 说明文字和第一个按钮之间没有间距（`sheet` 截图里“要拆成两条…”紧贴“拆成两条”） | 内容区里说明段落下方留 16px（`mb-4`），或组件提供 `description` 槽位自带间距 | 视觉分组 |
| Sheet | 按钮 | 主操作 48px | 主操作 `size="lg"` 56px；次操作 48px；危险动作在主操作下方、取消在最下 | 同 Button 尺寸 |
| Sheet | 遮罩 | `backdrop:bg-ink/45` | 确认 | 与样稿一致 |
| Sheet | 动画 | 无滑入动画 | 确认不做 | 省工期；原生 dialog 已足够 |

### 7.3 第 3 条：两处和设计文档不同的地方

**1. `--accent`、`--line` 不指向新令牌 —— 接受。**

- 取值差别：旧 `--accent #246650` 对新 `booth #1D6B52`；旧 `--line #DFE5DD` 对新 `line #D6DDD6`。两者在同一屏并存时肉眼几乎看不出差别，过渡期可以接受。
- 切换时机：旧页面在“重做该页面的故事”里直接改用新令牌（不做别名过渡）：
  - 外壳、首页、我的展会：EA-16（同时删 `site-header`、`site-footer` 在已登录页上的使用）；
  - 核对确认页（`lead-detail.tsx`）：EA-18；
  - 客户列表（`lead-list.tsx`）：EA-19；
  - 登录、注册、找回密码和剩下的小页面：EA-20；
  - EA-20 合并时删掉 `:root` 里的 `--accent`、`--line`、`--background`、`--foreground`、`--muted` 五个旧变量，以“全仓库不再引用”为完成条件。

**2. ActionBar 用 `sticky` 而不是 `fixed` —— 有条件接受。**

- 实测问题：内容不满一屏时，`sticky` 的底部栏紧跟在内容后面，悬在屏幕中间。`short-content` 截图里 390×844 下栏在 500–571px，下面还露出旧页脚和 270px 空白。
- 接受的条件（EA-16 外壳实现时满足即可）：
  1. 已登录页的页面容器是 `flex min-h-dvh flex-col`，内容区 `flex-1`，ActionBar 是这个容器的最后一个子元素。这样内容少时栏在视口底部，内容多时贴底滚动。
  2. 有 ActionBar 的页面（核对、邮件、引导）不显示底部导航和旧页脚，避免两条底栏叠在一起。
  3. ActionBar 不放在 Card 或其他有 `overflow-hidden` 的容器里（`sticky` 会失效）。
  4. 外壳给滚动容器设置 `scroll-padding`：顶部等于顶部条的高度加 `env(safe-area-inset-top)` **再加 8px**，底部等于底部导航或 ActionBar 的高度加 `env(safe-area-inset-bottom)` **再加 8px**（例如 `calc(var(--shell-bottom-bar-height) + 8px)`）。目的是用键盘 Tab 聚焦到视口下沿（或上沿）的控件时，浏览器滚动后控件不被 sticky 的底栏或顶部条挡住（WCAG 2.2 的 2.4.11“焦点不被遮挡”）。为什么多 8px：焦点环是 3px 线加 3px 外偏移，向外凸出约 6px；正好等于栏高时控件贴着栏沿，焦点环的外沿被栏盖住，看起来缺一条边。（EA-16 验收 M3、D5，2026-12-22 补；“加 8px”为 EA-16 第二次验收 N1 补，EA-16 已实现）浏览器只把多行文本框的光标行滚进可视区，所以外壳在键盘聚焦时把整个控件滚到两条栏之间（各留 8px）；控件比可用高度还高时，让它的上沿贴着顶部条下方。手指点按时不做这一步。用程序把焦点放到顶部条或底栏里的控件时要阻止滚动（`focus({ preventScroll: true })`），否则页面会跳（EA-16 第三次验收 N8）。
- 为什么不要求 `fixed`：`fixed` 要给内容加和栏等高的底部留白，栏高度随安全区和按钮行数变化，容易算错而盖住最后一项；`sticky` 没有这个问题。

### 7.4 第 4 条：字重、中英混排和数字

- **字重够用**：Barlow 400 / 600 / 700 覆盖正文、按钮和标签、标题和客户名；Semi Condensed 700 用于计时和计数。不需要增减文件。
- **中英混排**（`ui-mixed-weights-390.png`，Windows 上中文回退到微软雅黑）：16px 下拉丁字母和中文的视觉大小、基线协调，没有明显上下错位；600 下中文显示为粗体（微软雅黑只有常规和粗体两档，600 会落到粗体），比拉丁 600 略重，可以接受。iOS 的苹方有 Semibold，会更接近。没有在 iOS、安卓上实看。
- **中文字体栈**：`"PingFang SC", "HarmonyOS Sans SC", "MiSans", "Noto Sans SC", "Microsoft YaHei", system-ui, sans-serif` **确认**，建议在 `"Noto Sans SC"` 前加 `"Noto Sans CJK SC"`（多数安卓系统里的思源黑体用这个名字）。
- **数字必须等宽**：实测 72px Semi Condensed 700 不等宽时 `00:27` 宽 165px、`11:11` 宽 115px，录音计时每秒宽度跳动。**改为**：`--font-num` 的使用处一律同时加 `tabular-nums`（加后两者都是 173px）。Tailwind 的字体令牌不能附带 `font-variant-numeric`，所以在用到 `font-num` 的地方固定写成 `font-num tabular-nums`；列表时间（`03-12 10:14`）也一样。

### 7.5 结构方面（单独列，不混在取值里）

1. `EmptyState` 建议加可选 `icon` 槽位，用来兼做出错块（见 §7.2）。这是加一个可选属性，不改现有结构。
2. `Button` 建议加 `loading` 和 `size` 两个属性（见 §7.2）。
3. `StatusChip` 的语气名（`local/processing/review/confirmed/failed/note`）与 ia-and-flows §4 的状态表对得上，确认。

### 7.6 EA-04 真机验收要点（iOS 安全区、键盘）

在 iOS Safari 和 Android Chrome 各一台真机上，用核对确认页（有 ActionBar 和输入框）和底部面板检查：

1. **安全区**：有 Home 指示条的 iPhone 上，ActionBar 和底部导航的按钮下沿离屏幕底边至少 `safe-area-inset-bottom`，按钮不被指示条压住；Sheet 最后一个按钮同样。
2. **键盘弹出**：点“需求”等靠下的输入框，键盘弹出后，正在输入的框完整可见，不被键盘或 ActionBar 盖住；ActionBar 要么跟在键盘上方，要么被键盘挡住，但**不能停在输入框上面挡字**。
3. **键盘收起**：收起后 ActionBar 回到屏幕底部，没有留下空白条或跑到屏幕中间。
4. **地址栏伸缩**：页面滚动时浏览器地址栏收起、展开，ActionBar 一直贴底，不跳动、不出现缝隙。
5. **内容不满一屏**：ActionBar 在视口最底部，不悬在中间（§7.3 条件 1）。
6. **Sheet 与键盘**：Sheet 里有输入框时（如粘贴邀请链接），键盘弹出后 Sheet 的主按钮仍能点到（最高 85dvh 内可滚动）。
7. **横屏**：转成横屏时 ActionBar 不占超过屏幕高度的三分之一。
8. **焦点不被遮挡**：接外接键盘（或用读屏的下一项）逐个 Tab 到页面最下面和最上面的控件，聚焦的控件**连同焦点环**完整露出，焦点环和栏之间留有间隙，不被底部导航、ActionBar 或顶部条挡住（§7.3 条件 4 的 `scroll-padding`，栏高再加 8px）。

### 7.7 没能验证的事项

- 只在 Windows 的 Edge 移动模拟下渲染；iOS 苹方、安卓思源黑体下的中英混排没有实看。
- 按下态只在模拟触摸下验证了“没有颜色变化”；真机触摸反馈没有看。
- 键盘弹出、安全区、地址栏伸缩都没有验证，要点列在 §7.6，归 EA-04。
- 没有运行 PR #8 的单元测试和 e2e（不在设计评审范围内），只看了渲染结果和源码。
- 截图里左下角的“N”圆标是 Next.js 开发模式指示器，生产没有。
