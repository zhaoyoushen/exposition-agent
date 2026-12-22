# EA-15 视觉令牌与基础组件定稿表（EA-UX-02）

- 日期：2026-12-22
- 角色：UI/UX 设计（评审稿，待 UI/UX Designer 转 PO 确认后交开发定稿）
- 依据：[visual-direction.md](visual-direction.md) §2、§4；样稿 [`tools/mockup-src/shared.css`](tools/mockup-src/shared.css)；`apps/web/src/app/globals.css`（main `e51a80b`）
- 对比度：全部按 WCAG 2.x 相对亮度公式实算（脚本口径见 [`tools/audit-mockups.mjs`](tools/audit-mockups.mjs) 中的 `lum`）。正文门槛 4.5:1，大字（≥24px，或 ≥18.66px 粗体）3:1，非文字界面元素（输入框边界、焦点环、图形状态）3:1。

结论标记：**确认** = 按原值实现；**修订** = 改为表中新值；**新增** = 原方案没有、实现需要；**删除** = 不进入产品。

## 1. 令牌分层与 EA-15 分支的核对

### 1.1 现状

| 位置 | 实际内容 |
|---|---|
| `zhaoyoushen/ea-15-ui-tokens` 分支 | 截至 2026-12-22 与 main（`e51a80b`）**完全相同，没有任何提交**。远端没有这个分支。开发的改动如果存在，只在别人的 worktree 里，按任务约束没有进入查看。**因此“与 EA-15 分支现有结构是否一致”无法核对**，下面按 main 现状和方案文本核对。 |
| main 的 `globals.css` | 只有 `:root` 里 5 个平铺变量：`--background #f6f7f3`、`--foreground #203c35`、`--muted #64756e`、`--accent #246650`、`--line #dfe5dd`；没有 `@theme`，没有分层；字体是 `"Segoe UI", "Microsoft YaHei"`。 |
| visual-direction.md §4.1 | 只有**一层**：在 `@theme` 里直接定义 `--color-booth`、`--color-signal` 等。这些名字既是色值名，又被当成语义用（“booth = 主操作 = 已确认”），基础值和语义混在一起。 |
| 样稿 `shared.css` | 也是一层，而且命名和方案不一致：`--booth`（方案 `--color-booth`）、`--radius-s/m/l`（方案 `--radius-sm/md/lg`）；另有 8 个散落的硬编码色值没有进令牌：`#1d4874`、`#7d1f18`、`#9fe0c3`、`#b9c6c2`、`#d6e0dd`、`#ff8a80`、`#e2e6e3`、`#e6eae7`。 |

### 1.2 不一致之处

1. **没有“基础值 → 语义 → 组件”三层**。任务要求的三层结构在方案和样稿里都不存在；EA-15 分支也还没有可对照的内容。
2. **命名两套**：方案 `--color-*` / `--radius-sm`，样稿 `--*` / `--radius-s`。开发如果照样稿抄，会和方案对不上。
3. **散落色值**：上面 8 个值在样稿里实际承担了语义（浅蓝底文字、深色录音屏文字、禁用底色等），方案的色板表里没有。
4. **状态色直接用基础名**：`bg-signal-tint text-signal-ink` 这种写法让组件知道“黄色”，换色时要改所有组件。

### 1.3 建议的三层写法（修订 visual-direction §4.1 第 2 条，方向不变）

```css
/* 第 1 层 基础值：只放色值，不生成工具类，组件不直接用 */
:root {
  --ref-green-700: #1D6B52; --ref-green-900: #0F4A38; --ref-green-100: #E3EFE8;
  --ref-yellow-500: #F2B705; --ref-yellow-900: #6B4E00; --ref-yellow-100: #FFF4CC;
  --ref-blue-600: #2F6FB0; --ref-blue-900: #1D4874; --ref-blue-100: #E4EEF8;
  --ref-red-600: #C8372D; --ref-red-800: #A3271F; --ref-red-100: #FBE7E4;
  --ref-ink-900: #15282A; --ref-ink-700: #3D5150; --ref-ink-500: #5A6B66; --ref-ink-400: #7C8C86;
  --ref-paper: #EEF2EE; --ref-white: #FFFFFF; --ref-line: #D6DDD6; --ref-gray-150: #E6EAE7;
}
/* 第 2 层 语义：进 @theme，生成工具类（bg-surface、text-fg-muted、bg-status-local-bg…） */
@theme inline {
  --color-*: initial;
  --color-bg: var(--ref-paper);
  --color-surface: var(--ref-white);
  --color-fg: var(--ref-ink-900);
  /* …见下表“语义令牌”列 */
}
/* 第 3 层 组件：只在确有多处复用的尺寸上设，写在 @layer components 的组件选择器里 */
```

- 用 `@theme inline` 是因为语义令牌引用了 `var(--ref-*)`，要在使用处展开（和 §4.2 字体变量同理）。
- 组件层令牌只给尺寸类（按钮高、操作栏内边距、大录音按钮高），不为每个组件复制颜色。
- 这是写法调整，不改任何已批准的色值和视觉方向，不需要 owner 重新选方向。

## 2. 颜色

### 2.1 语义令牌（第 2 层）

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
| `--color-disabled-bg` | `#E6EAE7` | 禁用按钮底 | — | **新增** |
| `--color-disabled-fg` | `#5A6B66` | 禁用按钮文字 | 在 `#E6EAE7` 4.64 | **新增**。禁用文字仍要可读（用户要知道是什么被禁用了），所以不用更浅的灰 |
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
| `--font-num` | Barlow Semi Condensed 700 | **修订为删除**，数字用 Barlow 700 + `font-variant-numeric: tabular-nums` | 少一个字体文件（约 22 KB）和一个令牌。72px 下 `00:27` 用 Barlow 700 宽约 190px，360 宽屏放得下；其他计数字号 ≤26px，半窄体的收益很小。代价：数字略宽，视觉上少一点“导视牌”味道 |
| 邮件正文字体 | `"Barlow", Georgia` | **修订**为 `--font-sans` | 样稿离线渲染时回退到 Georgia 衬线体（截图 `screenshots/states/07-email-draft-01-360x640.png`），和全产品不一致 |
| 字重 | 400 / 600 / 700 | 确认；500、650 删除（原方案已写） | |
| `--text-body` | 16px / 1.55 | 确认 | 输入框必须 ≥16px，否则 iOS Safari 聚焦时会自动放大页面 |
| `--text-body-zh-para` | 1.6–1.7 | **修订为单值 1.65** | 区间无法实现成一个令牌 |
| `--text-secondary` | 14px | 确认 | |
| `--text-label` | 13px（最小） | 确认，限：标签、字段名、标签胶囊；不用于句子 | Backlog 通用验收“最小 13 px” |
| `--text-title` | 18px | 确认 | |
| `--text-section` | 17px（列表分组）/ 15px 常规（字段分组 `group-h`） | **修订**：统一 16px / 600 | 样稿 04 的“客户是谁”15px 常规体在截图里像正文，分组不明显 |
| `--text-lead-name` | 24px / 700 / 1.25 | 确认；**新增**规则：允许任意位置折行（`overflow-wrap:anywhere`），不截断 | 长公司名、长邮箱（样稿 10 第 2 屏） |
| `--text-timer` | 72px | **修订为 `clamp(52px, 11vh, 72px)`** | 360×640 下 72px 加口述标签把停止键挤出首屏（评审 P0-1） |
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
| Button · primary | `primary` 底、白字、高 48（主操作 56）、圆角 md | 底色 `primary-pressed` | 3px `focus` 环、外偏移 3px | `disabled-bg` 底、`disabled-fg` 字（4.64:1），不降不透明度 | 旋转圈 + “正在…”文字，`aria-busy`，宽度不变，同组其他按钮一起禁用 | 不在按钮上显示；错误放就近横幅或字段下 |
| Button · secondary | 白底、1.5px `primary` 边框、`primary-pressed` 字 | 底色 `primary-tint` | 同上 | 同上（边框同底色） | 同上 | — |
| Button · ghost / text | 透明底、`fg-secondary` 或 `primary-pressed` 字；最小 44×44 | 底色 `neutral-bg` | 同上 | `disabled-fg` 字 | — | — |
| Button · danger | 白底、1.5px **`danger` 实线边框**（原 `#E4A59F` 只有 2.06:1，**修订**）、`danger` 字 | 底色 `danger-bg` | 同上 | 同 secondary | 同上 | — |
| Button · danger-solid | `danger` 底、白字 5.20:1 | 底色 `danger-fg` | 同上 | 同上 | 同上 | 只用于“仍然移除”这类二次确认里的最终动作 |
| StatusChip | 13px/600、圆角 full、颜色 + 图形 + 文字（见 ia-and-flows §4） | 不可点 | — | — | “处理中”类带旋转圈 | 失败类：`danger-bg` 底 `danger-fg` 字 |
| Card / List | 白底、圆角 lg、无阴影；行高 ≥56，行间 `line` 分隔 | 可点行：底色 `neutral-bg` | 整行焦点环（内偏移） | 文字 `disabled-fg`，并写明原因 | 用 Skeleton 行代替 | — |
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
