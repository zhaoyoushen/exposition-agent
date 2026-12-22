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
- 下面 §2 的“语义令牌”列保留为**含义说明**，实现时按右侧“PR #8 令牌名”落地。
- 样稿 `shared.css` 的命名差异（`--booth`、`--radius-s`）只影响样稿，不影响产品，不再修改。

## 2. 颜色

### 2.1 颜色令牌（与 PR #8 逐项对齐）

名称对照：`fg`=`ink`，`fg-secondary`=`ink-2`，`fg-muted`=`muted`，`bg`=`paper`，`primary`=`booth`，`primary-pressed`=`booth-deep`，`primary-tint`=`booth-tint`，`status-local*`=`signal`/`signal-ink`/`signal-tint`，`status-busy*`=`flow`/`flow-ink`/`flow-tint`，`danger*`=`alert`/`alert-ink`/`alert-tint`，`neutral-bg`=`neutral-tint`。PR #8 与本表的逐项结论见 §7.1。

| 语义令牌 | 取值 | 用途 | 实测对比度 | 结论 |
|---|---|---|---|---|
| `--color-bg` | `#EEF2EE` | 页面背景 | — | 确认 |
| `--color-surface` | `#FFFFFF` | 卡片、列表、操作栏、面板 | — | 确认 |
| `--color-fg` | `#15282A` | 正文、标题 | 白底 15.34；页面底 13.57 | 确认 |
| `--color-fg-secondary` | `#3D5150` | 次要正文、未选中筛选 | 白底 8.43；页面底 7.45；灰底 `#E6EAE7` 6.94 | 确认 |
| `--color-fg-muted` | `#5A6B66` | 元信息（时间、录入人）、字段标签 | 白底 5.63；页面底 4.98；**灰胶囊 `#E2E6E3` 上 4.47（不足）** | 确认，**但规定只用在白底和页面底上**，灰底上改用 `fg-secondary` |
| `--color-line` | `#D6DDD6` | 分隔线（装饰） | 白底 1.38（分隔线不要求 3:1） | 确认，**只用于分隔线** |
| `--color-line-strong` | `#7C8C86` | 输入框、搜索框、可点卡片的边界 | 白底 3.53；页面底 3.12 | **新增**（原方案输入框用 `line`，1.38:1，不满足 WCAG 1.4.11，强光下找不到输入框） |
| `--color-primary` | `#1D6B52` | 主按钮底、选中态、品牌 | 白字 6.41；作文字/边框在白底 6.41、页面底 5.67 | 确认 |
| `--color-primary-pressed` | `#0F4A38` | 主按钮按下、次按钮文字 | 白字 10.21；在 `primary-tint` 上 8.64 | 确认（原 `booth-deep`） |
| `--color-primary-tint` | `#E3EFE8` | 选中项底、已确认标签底 | 上面的 `primary` 文字 5.42 | 确认 |
| `--color-status-local` | `#F2B705` | 待处理 / 在手机上：标签边框、横幅色条、角标底 | 白底 1.82（**不能当唯一标识或文字**）；墨色字在其上 8.44 | 确认，限定：只作底色、色条和边框，必须同时有文字 |
| `--color-status-local-fg` | `#6B4E00` | 黄底和白底上的文字 | 在 `#FFF4CC` 7.02；白底 7.74；页面底 6.84 | 确认 |
| `--color-status-local-bg` | `#FFF4CC` | 黄色横幅、“在手机上”标签底、占位符底 | — | 确认 |
| `--color-status-busy` | `#2F6FB0` | 处理中图形（旋转圈）、焦点环 | 白底 5.22；页面底 4.62；在自身浅底 4.45（**不作文字**） | 确认，不作浅蓝底上的文字 |
| `--color-status-busy-fg` | `#1D4874` | 浅蓝底上的文字（“转写中”标签、信息横幅） | 在 `#E4EEF8` 8.01；白底 9.41 | **新增**（样稿已在用，方案漏列） |
| `--color-status-busy-bg` | `#E4EEF8` | 信息横幅、处理中标签底 | — | 确认 |
| `--color-danger` | `#C8372D` | 危险按钮文字和边框、失败图形、停止键 | 白底 5.20；白字在其上 5.20；页面底 4.60；浅红底 4.37（**不作浅红底上的文字**） | 确认 |
| `--color-danger-fg` | `#A3271F` | 浅红底上的文字、红色提示条底 | 在 `#FBE7E4` 6.16；白字在其上 7.32 | 确认 |
| `--color-danger-bg` | `#FBE7E4` | 红色横幅、失败标签底 | — | 确认 |
| （删除）`#7D1F18` | — | 样稿红色横幅文字 | 8.48 | **删除**，统一用 `danger-fg`（6.16，已足够），少一个值 |
| 禁用底 | `#E6EAE7` | 禁用按钮底 | — | **不新增令牌**，直接用 `neutral-tint` |
| 禁用字 | `#5A6B66` | 禁用按钮文字 | 在 `#E6EAE7` 4.64 | **不新增令牌**，直接用 `muted`。禁用文字仍要可读，所以不用更浅的灰，也不用整体半透明（PR #8 现在的 `opacity-50` 实测只有 2.85:1） |
| `--color-neutral-bg` | `#E6EAE7` | “时间已校正”等中性标签、只读说明块、离线胶囊 | `fg-secondary` 在其上 6.94 | **修订**：样稿里 `#E2E6E3`、`#E6EAE7` 两个几乎相同的灰合并成一个 |
| `--color-focus` | `#2F6FB0` | 焦点环（3px，外偏移 3px） | 白底 5.22、页面底 4.62；**深色录音屏上 2.94（不足）** | 确认，**修订**：深色录音屏上的焦点环改用白色（15.34） |
| `--color-on-dark` | `#FFFFFF` | 录音屏主文字 | 墨色底 15.34 | 确认 |
| `--color-on-dark-secondary` | `#B9C6C2` | 录音屏次要文字 | 8.71 | **新增**（样稿已在用） |
| `--color-on-dark-live` | `#FF8A80` | 录音屏“正在录音” | 6.72 | **新增**（样稿已在用） |
| `--color-on-dark-success` | `#9FE0C3` | 录音电平条、深色提示条里的“已存到手机” | 10.17 | **新增**（样稿已在用） |
| `--color-on-dark-warn` | `#FFD27A` | 录音屏“没听到声音”“还剩 10 秒” | 10.78 | **新增**（EA-UX-02 新状态需要） |
| `--color-scrim` | `rgba(21,40,42,.45)` | 底部面板遮罩 | — | 确认 |

### 2.2 颜色规则（补充原方案 §2.1）

- 原方案“颜色只表达状态”“颜色 + 图形 + 文字”两条**确认**。
- **新增**：页面上不要用整体降低不透明度表示“锁住/保存中”。实测样稿 10 的初版把内容区设为 60% 不透明，文字对比度降到 2.5–4.19，低于 4.5。保存中改为锁住输入、按钮显示“正在…”，内容保持原对比度。
- **新增**：浅色状态底（黄、蓝、红、绿 tint）上的文字一律用对应的 `*-fg`，不用状态主色本身（浅蓝底上的蓝 4.45、浅红底上的红 4.37 都不过）。

## 3. 字体与字号

| 令牌 | 原值 | 结论 | 理由 |
|---|---|---|---|
| `--font-sans` | Barlow + 系统中文栈 | 确认 | 实测离线（拦掉 Google Fonts）时回退系统字体，360 宽下没有溢出 |
| `--font-num` | Barlow Semi Condensed 700 | **确认保留**（PR #8 已实现），**修订**：所有 `font-num` 用处同时加 `tabular-nums` | 实测 72px：Semi Condensed 不等宽时 `00:27` 165px、`11:11` 115px，计时每秒宽度跳动；加等宽数字后都是 173px。Barlow 700 等宽为 183px，也放得下，所以半窄体不是必需，但已经做完，删掉也省不了工期 |
| 邮件正文字体 | `"Barlow", Georgia` | **修订**为 `--font-sans` | 样稿离线渲染时回退到 Georgia 衬线体（截图 `screenshots/states/07-email-draft-01-360x640.png`），和全产品不一致 |
| 字重 | 400 / 600 / 700 | 确认；500、650 删除（原方案已写） | |
| `--text-body` | 16px / 1.55 | 确认 | 输入框必须 ≥16px，否则 iOS Safari 聚焦时会自动放大页面 |
| `--text-body-zh-para` | 1.6–1.7 | **修订为单值 1.65** | 区间无法实现成一个令牌 |
| `--text-secondary` | 14px | 确认 | |
| `--text-label` | 13px（最小） | 确认，限：标签、字段名、标签胶囊；不用于句子 | Backlog 通用验收“最小 13 px” |
| `--text-title` | 18px | 确认 | |
| `--text-section` | 17px（列表分组）/ 15px 常规（字段分组 `group-h`） | **修订**：统一 16px / 600 | 样稿 04 的“客户是谁”15px 常规体在截图里像正文，分组不明显 |
| `--text-lead-name` | 24px / 700 / 1.25 | 确认；**新增**规则：允许任意位置折行（`overflow-wrap:anywhere`），不截断 | 长公司名、长邮箱（样稿 10 第 2 屏） |
| `--text-timer` | 72px / 1 | **修订为 `clamp(48px, 9dvh, 72px)`**，行高 1 确认（UI/UX Designer 定稿） | 用 `dvh` 是因为手机浏览器地址栏会占高度；初稿的 `clamp(52px, 11vh, 72px)` 在 640 高的屏上仍有 70px，几乎没有缩小。360×640 下 72px 加口述标签会把停止键挤出首屏（评审 P0-1） |
| 中文字距 | 0 | 确认 | |

## 4. 间距、圆角、触控

| 令牌 | 值 | 结论 |
|---|---|---|
| `--space-1…6` | 4 / 8 / 12 / 16 / 24 / 32 | **新增**命名（原方案只写了“4 px 基准，常用 8、12、16、24”） |
| 页面左右边距 | 16px | 确认 |
| `--radius-sm` / `md` / `lg` | 8 / 14 / 22px | 确认；**统一命名**为 `sm/md/lg`（样稿 `s/m/l` 改掉） |
| `--radius-full` | 999px | **新增**（胶囊、标签、圆形按钮在用） |
| `--tap-min` | 44px | **新增**：一切可点区域的下限，含文字按钮、横幅动作、链接 |
| `--tap-std` | 48px | 确认：普通按钮、输入框、筛选 |
| `--tap-primary` | 56px | **新增/修订**：底部操作栏和面板里的主操作从 48px 提到 56px（任务要求主操作 ≥56px，单手拇指盲按更稳）；次操作保持 48px |
| 大录音按钮高 | 220px | **修订为 200px**（360×640 下给“打字 / 拍名片”留出首屏位置），组件层令牌 `--capture-h` |
| 停止键直径 | 112px | **修订为 96px**，停止区固定在底部（样稿 08） |

## 5. 阴影、动效、层级

| 令牌 | 值 | 结论 |
|---|---|---|
| `--shadow-overlay` | `0 10px 30px rgba(21,40,42,.30)` | 确认，**只用于**提示条和底部面板 |
| `--shadow-capture` | `inset 0 -6px 0 var(--color-primary-pressed)` | 确认（大录音按钮的“厚度”，唯一装饰） |
| 卡片阴影 | 无 | 确认（原方案 §2.5） |
| `--motion-spin` | 0.9s linear 循环 | 确认 |
| `--motion-pulse` | 1.6s ease-out 循环 | 确认，只用于录音中 |
| `--motion-skeleton` | 1.4s 明暗呼吸 | **新增**（加载占位） |
| `--motion-sheet` | 200ms ease-out 上滑 | 确认；可直接用原生 `<dialog>` 不做自定义动画（见工期意见） |
| `--toast-duration` | 成功 4s 自动消失；失败不自动消失 | **新增** |
| `prefers-reduced-motion` | 全部动画关闭，旋转圈换成静态“…”文字 | 确认 |
| `--z-sticky` | 10（底部导航、操作栏、顶部条） | **新增** |
| `--z-toast` | 30 | **新增** |
| `--z-sheet` | 40（遮罩和面板；用原生 `<dialog>` 时由浏览器顶层处理） | **新增** |

## 6. 基础组件外观清单

原方案 EA-15 组件：`Button`、`StatusChip`、`Card`、`ActionBar`、`Banner`、`EmptyState`、`Sheet`；EA-16 `SyncPill`；EA-18 `FieldGroup`。评审结论：

- **确认**以上 9 个。
- **合并**：`EmptyState` 同时承担“出错整块”（样稿 09 第 2 屏、11 第 4 屏、12 第 5 屏），加一个 `tone`（`neutral` / `error` / `success`）即可，不另做 `ErrorState`。
- **新增 2 个**：`Toast`（成功和失败两种，原方案只在录音后用过一次，实际导出、确认、复制都要用）、`Skeleton`（一个通用占位行）。
- `SyncPill` 用 `StatusChip` 加大尺寸实现，不单独设计样式。

| 组件 | 默认 | 按下 | 聚焦 | 禁用 | 加载 | 出错 |
|---|---|---|---|---|---|---|
| Button · primary | `primary` 底、白字、高 48（主操作 56）、圆角 md | 底色 `primary-pressed` | 3px `focus` 环、外偏移 3px | `neutral-tint` 底、`muted` 字（4.64:1），不降不透明度 | 旋转圈 + “正在…”文字，`aria-busy`，宽度不变，同组其他按钮一起禁用 | 不在按钮上显示；错误放就近横幅或字段下 |
| Button · secondary | 白底、1.5px `primary` 边框、`primary-pressed` 字 | 底色 `primary-tint` | 同上 | 同上（边框同底色） | 同上 | — |
| Button · ghost / text | 透明底、`fg-secondary` 或 `primary-pressed` 字；最小 44×44 | 底色 `neutral-bg` | 同上 | `muted` 字 | — | — |
| Button · danger | 白底、1.5px **`danger` 实线边框**（原 `#E4A59F` 只有 2.06:1，**修订**）、`danger` 字 | 底色 `danger-bg` | 同上 | 同 secondary | 同上 | — |
| Button · danger-solid | `danger` 底、白字 5.20:1 | 底色 `danger-fg` | 同上 | 同上 | 同上 | 只用于“仍然移除”这类二次确认里的最终动作 |
| StatusChip | 13px/600、圆角 full、颜色 + 图形 + 文字（见 ia-and-flows §4） | 不可点 | — | — | “处理中”类带旋转圈 | 失败类：`danger-bg` 底 `danger-fg` 字 |
| Card / List | 白底、圆角 lg、无阴影；行高 ≥56，行间 `line` 分隔 | 可点行：底色 `neutral-bg` | 整行焦点环（内偏移） | 文字 `muted`，并写明原因 | 用 Skeleton 行代替 | — |
| ActionBar | 白底、上边线 `line`、内边距 10/16、底部加 `env(safe-area-inset-bottom)`；1:2 两按钮，等宽两按钮用于“同级”操作 | — | — | 整栏禁用：两按钮都禁用 | 主按钮加载，次按钮禁用 | 错误放内容区顶部横幅，操作栏不变 |
| Banner | 左 5px 色条 + 浅底 + `*-fg` 文字；标题一行加粗 + 一句说明；右侧动作最小 44×44；**同一屏最多一条**（修订，见评审 P0-2） | 动作按下：下划线加粗 | 动作焦点环 | — | — | 本身就是出错的载体（`danger`） |
| EmptyState（含出错块） | 居中或白块；图标 44px 圆（可选）+ 18px 标题 + 一句说明 + 一个按钮；不放插画 | — | — | — | — | `tone=error`：红色感叹号圆 + “重新读取/再试一次” |
| Sheet | 原生 `<dialog>`，白底、顶部圆角 lg、抓手条、标题 20px；按钮纵向排列，主操作在上；危险动作在中间、取消在最下 | — | 打开时焦点到标题，Esc 关闭 | — | 主按钮加载时其他按钮禁用，不可关闭 | 阻断型出错（写入本地失败、版本冲突）用 `role=alertdialog` |
| Toast（新增） | 墨色底白字，左侧图形，最多两行，可带一个文字动作；距底部导航 12px | — | 动作可聚焦 | — | — | 失败版：`danger-fg` 底白字（7.32:1），不自动消失 |
| Skeleton（新增） | `#DFE5E0` 圆角 6px 条，高 14/20px，宽 40/60/80% | — | — | — | 呼吸动画，减少动态时静止 | 超过 10 秒转为出错块 |
| SyncPill | StatusChip 大号版，高 44；四种状态 | 打开同步面板 | 焦点环 | — | “上传中”带旋转圈 | “N 条无法上传”红色 |
| FieldGroup | 分组标题 16/600；字段行 ≥56px，**整行可点**（`label` 包住输入）；字段名 13/600 `fg-muted`；值 16px；只标“你改过”（`primary-pressed` 600），**不再逐个标“AI 填写”**（修订，见评审 P1-3） | 点行进入编辑 | 输入框 `line-strong` 边框 + 焦点环 | 只读：去掉输入框，纯文本 | — | 行底 `danger-bg`，输入框 2px `danger` 边框，下方 `danger-fg` 说明（含上限和超出字数） |
| Input / Textarea | 白底、1.5px `line-strong` 边框、圆角 md、高 48、字号 16 | — | 2px `primary` 边框 + 焦点环 | `neutral-bg` 底、`fg-secondary` 字 | — | 2px `danger` 边框 + 下方说明 |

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
| ActionBar | 默认 | 白底、上边线、`pt-2.5`、底部 `安全区 + 12px`；两按钮 1:2 | 确认；里面的主按钮改 `size="lg"` | — |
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

### 7.7 没能验证的事项

- 只在 Windows 的 Edge 移动模拟下渲染；iOS 苹方、安卓思源黑体下的中英混排没有实看。
- 按下态只在模拟触摸下验证了“没有颜色变化”；真机触摸反馈没有看。
- 键盘弹出、安全区、地址栏伸缩都没有验证，要点列在 §7.6，归 EA-04。
- 没有运行 PR #8 的单元测试和 e2e（不在设计评审范围内），只看了渲染结果和源码。
- 截图里左下角的“N”圆标是 Next.js 开发模式指示器，生产没有。
