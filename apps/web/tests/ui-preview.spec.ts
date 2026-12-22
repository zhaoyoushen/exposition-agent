import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

/*
 * EA-15 基础组件在真实浏览器里的行为：模态焦点、Esc、遮罩、键盘焦点环、自动可访问性扫描。
 * 只扫描预览页的 <main> 和底部操作栏：站点页眉页脚是迁移前的旧样式，不属于本故事。
 */

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/dev/ui");
  await expect(page.getByRole("heading", { name: "基础组件预览" })).toBeVisible();
});

test("预览页没有 axe 可检测的可访问性问题，且手机宽度无横向溢出", async ({ page }) => {
  const results = await new AxeBuilder({ page })
    .include("main")
    .include('[aria-label="确认操作"]')
    .analyze();
  expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  );
  expect(overflow).toBe(false);
});

test("底部面板是模态对话框：焦点进入、Esc 关闭后焦点回到触发按钮", async ({ page }) => {
  const trigger = page.getByRole("button", { name: "打开底部面板" });
  await trigger.click();
  const sheet = page.getByRole("dialog", { name: "这段话里有 2 位客户" });
  await expect(sheet).toBeVisible();
  // 焦点在面板内部，背后页面不可交互。
  expect(await sheet.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(trigger).toBeFocused();
});

test("点遮罩和“关闭”按钮都能关闭底部面板，点面板内部不会关闭", async ({ page }) => {
  const trigger = page.getByRole("button", { name: "打开底部面板" });
  const sheet = page.getByRole("dialog", { name: "这段话里有 2 位客户" });

  await trigger.click();
  await sheet.getByText("要拆成两条记录分别整理吗？").click();
  await expect(sheet).toBeVisible();
  await page.mouse.click(195, 40); // 视口顶部是遮罩
  await expect(sheet).toBeHidden();

  await trigger.click();
  await sheet.getByRole("button", { name: "关闭" }).click();
  await expect(sheet).toBeHidden();
});

test("键盘聚焦按钮时显示焦点环，底部操作栏贴住视口底部", async ({ page }) => {
  const first = page.getByRole("button", { name: "存下来" });
  await first.focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(first).toBeFocused();
  const outline = await first.evaluate((el) => {
    const style = getComputedStyle(el);
    return { style: style.outlineStyle, width: style.outlineWidth };
  });
  expect(outline).toEqual({ style: "solid", width: "3px" });

  const bar = page.getByRole("region", { name: "确认操作" });
  const box = await bar.boundingBox();
  expect(box).not.toBeNull();
  expect(Math.round(box!.y + box!.height)).toBe(844);
  for (const button of await bar.getByRole("button").all()) {
    expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(48);
  }
});

test("Designer 核对项：按下态、加载态、统一标签高度、主操作 56px、等宽计时", async ({ page }) => {
  // 按下态：手机上没有 hover，active 才有反馈。用 mouse down 模拟按住，背景变深绿。
  const save = page.getByRole("button", { name: "存下来" });
  const box = (await save.boundingBox())!;
  expect(Math.round(box.height)).toBe(56);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await expect(save).toHaveCSS("background-color", "rgb(15, 74, 56)");
  await page.mouse.up();

  // 加载态：aria-busy、保持主色、不是禁用灰。
  const busy = page.getByRole("button", { name: "正在整理" });
  await expect(busy).toHaveAttribute("aria-busy", "true");
  await expect(busy).toHaveCSS("background-color", "rgb(29, 107, 82)");

  // 禁用：灰底 + muted 文字，不透明。
  const disabled = page
    .getByRole("button", { name: "确认客户资料" })
    .and(page.locator(":disabled"));
  await expect(disabled).toHaveCSS("opacity", "1");
  await expect(disabled).toHaveCSS("color", "rgb(90, 107, 102)");

  // 状态标签同一行一样高（24px）。
  const heights = await page
    .locator("[data-tone]")
    .filter({ hasNot: page.getByRole("status") })
    .evaluateAll((els) =>
      els.filter((el) => el.tagName === "SPAN").map((el) => el.getBoundingClientRect().height),
    );
  expect(new Set(heights)).toEqual(new Set([24]));

  // ActionBar 和 Sheet 的主操作 56px。
  const barPrimary = page
    .getByRole("region", { name: "确认操作" })
    .getByRole("button", { name: "确认客户资料" });
  expect(Math.round((await barPrimary.boundingBox())!.height)).toBe(56);
  await page.getByRole("button", { name: "打开底部面板" }).click();
  const split = page.getByRole("dialog").getByRole("button", { name: "拆成两条" });
  expect(Math.round((await split.boundingBox())!.height)).toBe(56);
  await page.keyboard.press("Escape");

  // 计时数字等宽：00:27 和 11:11 一样宽，录音时每秒不跳动。
  const widths = await page.getByText(/^(00:27|11:11)$/).evaluateAll((els) =>
    els.map((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return Math.round(range.getBoundingClientRect().width);
    }),
  );
  expect(widths).toHaveLength(2);
  expect(widths[0]).toBe(widths[1]);
});

test("底部面板打开时锁住背景滚动：在遮罩上滚轮不滚动页面，关闭后位置不变、可以继续滚动", async ({
  page,
}) => {
  // QA 复现步骤：390 宽，滚到底，打开面板，在遮罩上滚轮。
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const trigger = page.getByRole("button", { name: "打开底部面板" });
  await trigger.scrollIntoViewIfNeeded();
  await trigger.click();
  const sheet = page.getByRole("dialog", { name: "这段话里有 2 位客户" });
  await expect(sheet).toBeVisible();
  const before = await page.evaluate(() => window.scrollY);

  await page.mouse.move(195, 60); // 视口顶部是遮罩
  // 只往上滚：页面已在底部，往下滚本来就不会动，不能证明锁定生效。
  await page.mouse.wheel(0, -400);
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.scrollY)).toBe(before);

  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  expect(await page.evaluate(() => window.scrollY)).toBe(before);
  expect(await page.evaluate(() => document.documentElement.style.overflow)).toBe("");
  await page.mouse.wheel(0, -400);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeLessThan(before);
});
