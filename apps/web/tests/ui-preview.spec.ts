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
