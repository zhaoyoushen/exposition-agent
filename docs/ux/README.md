# 界面与体验设计（EA-UX-01、EA-UX-02）

> **EA-UX-02 更新（2026-12-22）**：复核了 EA-UX-01 的样稿并补齐缺失状态，结论是方向 A 沿用、样稿修订。PO 于 2026-12-22 接受结论、决定了 8 个问题，并同意修订原样稿；01–07 已按修订重画，与 08–14 一致。见 [review-ea-ux-02.md](review-ea-ux-02.md)（评审结论、修订点、工期意见、给 PO 的问题）、[tokens.md](tokens.md)（EA-15 令牌与组件定稿表，含对开发 PR #8 的逐条回复）、[states.md](states.md)（逐界面状态清单）和样稿 08–14。下面是 EA-UX-01 的原始说明。

- 日期：2026-12-21
- 角色：UI/UX 设计
- 代码基线：`main` 的 `d99459b`
- 性质：只做评审和设计，没有修改产品代码
- 数据：截图和样稿全部使用虚构数据，没有调用任何付费服务

## 审批状态

owner 于 2026-12-21 批准了 PO 推荐的方案，视觉方向采用 A「展位信号」。R1–R22 已批准，并在 PO backlog 中对应 EA-15 至 EA-21；R23（电脑宽屏双栏）延后到验证之后。14 个问题的 PO 决定见 [questions-for-po.md](questions-for-po.md)，故事对应关系见 [recommendations.md](recommendations.md)。

## 一句话结论

现有界面功能齐全，但仍是开发联调时的“工作台”布局：按功能模块堆在一页里，没有按现场任务组织。新设计围绕展位的真实节奏重排：

> 一键说一位客户 → 马上存到手机 → 空闲时在“待处理”核对 → 展后导出和写邮件

同时让当前展会和“手机上还有没有没上传的内容”始终可见。

## 最重要的 5 个发现

1. **记录入口太深，还要同步等待 AI**：记一位新客户约 5 次点击，整理最长等 90 秒（R1）。
2. **核对确认页太长**：17 个同样大小的字段排成一列，确认按钮在页面约 3300 px 处（R2）。
3. **手机上看不到客户状态**：“状态”列被隐藏，有草稿的客户显示“公司未填写”（R3）。
4. **录音和转写文字可能丢失**：转写失败要重录，刷新会丢掉未保存的文字（R4，EA-07/08 覆盖）。
5. **错误提示技术化且自相矛盾**：“请确认 Python 服务已启动”和“正在加载工作区…”同时出现（R5）。

## 推荐视觉方向：A「展位信号」

- **配色**：沿用品牌深绿作主色。另加三种状态色：信号黄表示“待处理 / 在手机上”，流程蓝表示“处理中”，警示红表示“失败 / 即将删除”。颜色只表达状态，不做装饰。
- **字体**：中文用系统黑体，弱网下不加载大字库。数字和拉丁字母用参照公路导视牌设计的 Barlow，户外远看也清楚。
- **主操作**：全部固定在拇指区，触控目标至少 48 px。
- **唯一的装饰**：首页那个“展位通行证”形状的大录音按钮。

方案在现有的 Tailwind v4 和 globals.css 上用 `@theme` 令牌和少量自写组件实现，不引入组件库。

## 文件

| 文件 | 内容 |
|---|---|
| [audit.md](audit.md) | 现状审查：五秒测试、Nielsen 十条、单手和现场条件、中英文案 |
| [ia-and-flows.md](ia-and-flows.md) | 信息架构、屏幕地图，以及 5 个 Mermaid 流程：上手、展位记录、核对确认、邀请、导出和邮件 |
| [visual-direction.md](visual-direction.md) | 方向 A（推荐）和方向 B（备选）：色板、字体、间距、组件和状态，以及如何落到现有代码 |
| [recommendations.md](recommendations.md) | P0/P1/P2 共 23 条，带证据、工作量，并标明已有故事覆盖和新范围 |
| [questions-for-po.md](questions-for-po.md) | 14 个需要 PO 决定的问题 |
| [review-ea-ux-02.md](review-ea-ux-02.md) | EA-UX-02 评审：结论、P0/P1/P2 修订点、工期意见、PO 的 8 项决定（2026-12-22）、未验证事项 |
| [tokens.md](tokens.md) | EA-15 令牌与组件定稿表（附实算对比度），以及对开发草稿 PR #8 的逐条回复和 EA-04 真机验收要点；§6 含底部导航角标和表单校验规则，§7.3 含 sticky 栏的 `scroll-padding` 条件（EA-16 验收后补） |
| [states.md](states.md) | 每个界面的加载、出错、空、长文本、权限只读、保存中、成功、禁用状态：触发条件、文案、操作、恢复路径、截图；通用规则含日期短格式、时区通称和连接出错的通用文案，§0 为外壳（顶部条各状态、切换展会面板、404 页，EA-16 验收后补）；§8 含作废链接、生成新链接、把自己降为成员的二次确认，§8.1 含未登录打开邀请链接（EA-03b 补充）和“当前账号”一行；通用规则“提交失败”“提交后结果不明确”按“先重新读取再决定”落到各界面，§7 含新建展会和展会设置的保存失败，§9 第 12、13 条为当前账号邮箱和重试不产生重复数据（2026-12-22 补充） |
| [mockups/](mockups/index.html) | 手机样稿（自包含 HTML，可离线打开），入口是 `index.html`：01–07 为主流程（EA-UX-01 画、EA-UX-02 修订），08–14 为 EA-UX-02 补充状态，15 为 EA-03b 接受邀请前的确认（说明见 [states.md](states.md) §8.1）；14-11 至 14-13（三个二次确认）和 15-14（未登录打开邀请链接）为 EA-03b 补充；15-15、15-16（注册后等待确认邮箱）和 15-17（没有找到邀请链接）为 EA-03b 补充二；15-18（换一个账号）、09-07 和 10-09（提交后重新读取也失败）为 2026-12-22 补充，14-08 为历史画面（只属于 EA-03b 之前的流程） |
| [screenshots/](screenshots/) | 现状截图 `01–11`；样稿预览 `mockup-*.png`；`states/` 为每部手机在 360×640 和 390×844 下的截图；`states-before/` 为 01–07 修订前的截图（评审证据）；`ea-15-review/` 为 PR #8 预览页的核对截图 |
| [tools/](tools/) | 截图脚本和样稿构建脚本；`audit-mockups.mjs` 逐部手机截图并检查对比度、触控尺寸和溢出；`capture-ea15-preview.mjs` 渲染 EA-15 预览页 |

## 怎么看样稿

直接用浏览器打开 `docs/ux/mockups/index.html`。样稿会尝试从 Google Fonts 加载 Barlow，离线时回退到系统字体，不影响阅读。

修改样稿时，编辑 `tools/mockup-src/` 下的文件，然后运行：

```powershell
node docs/ux/tools/build-mockups.mjs    # 生成 mockups/*.html
node docs/ux/tools/capture-mockups.mjs  # 可选：更新 screenshots/mockup-*.png
node docs/ux/tools/audit-mockups.mjs    # 可选：更新 screenshots/states/ 并写 tools/audit-report.json
```

两个截图脚本默认从 `apps/web` 解析 Playwright；也可以把 Playwright 装在仓库外的临时目录，用 `PW_DIR=<目录>` 指过去，`PW_CHANNEL=msedge` 指定本机 Edge。

## 怎么重拍现状截图

先在 `apps/web` 执行 `npm ci`，然后用假的 Supabase 地址启动前端：

```powershell
$env:NEXT_PUBLIC_SUPABASE_URL="http://127.0.0.1:59999"
$env:NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY="fake-anon-key"
npx next dev --hostname 127.0.0.1 --port 3311
```

另开一个终端，在仓库根目录运行：

```powershell
node docs/ux/tools/capture-current-ui.mjs
```

所有接口都在浏览器端被拦截，并返回虚构数据，不需要后端、数据库或模型。

## 限制

- 只在 Edge 移动模拟中截图，没有在 iOS 或安卓真机上看过。真机验证要等 EA-04。
- Mermaid 图没有用渲染器校验过。如果 GitHub 渲染失败，请反馈。
- 工作量是设计侧粗估，以开发者复核为准。
- 本次只交付设计文档，在 `docs/开发记录.md` 追加了一条文档记录；没有修改开发计划，也没有勾选任何业务任务。
