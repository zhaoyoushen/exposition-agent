import { expect, test, type Locator, type Page } from "@playwright/test";
import { panel, prepare, recordUntilWriteFails, setFailWrites } from "./support/write-failed";

/*
 * 外壳显示的面板和打字屏在页面骨架外面，字体、行高、颜色要和页面里的一样（M1 item 197，Designer）。
 * 用 playwright.ea08.config.ts 运行。
 */
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const typing = (page: Page) => page.getByRole("dialog", { name: "打字记录" });
const confirmText = (page: Page) => page.getByRole("dialog", { name: "放弃这段文字？" });

const look = (locator: Locator) =>
  locator.evaluate((element) => {
    const { fontFamily, lineHeight, color } = getComputedStyle(element);
    return { fontFamily, lineHeight, color };
  });

/** 里面每个元素的字体、行高、颜色。 */
const lookInside = (locator: Locator) =>
  locator.evaluate((root) =>
    [root, ...root.querySelectorAll("h1, h2, p, label, textarea, span, button")].map((element) => {
      const { fontFamily, lineHeight, color } = getComputedStyle(element);
      return [element.tagName, element.textContent, fontFamily, lineHeight, color].join(" | ");
    }),
  );

test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== "android-pixel", "要假的麦克风，只在 Chromium 上");
});

test("打字屏和放弃的确认：没存成以后和没存成之前一样", async ({ page }) => {
  await prepare(page, { upload: false });
  await page.goto("/record");
  await expect(page.getByRole("button", { name: /打字记录/ })).toBeEnabled();
  const app = await look(page.locator("main"));
  expect(app).toMatchObject({ lineHeight: "24.8px", color: "rgb(21, 40, 42)" });
  expect(app.fontFamily).toContain("Noto Sans SC");
  await page.getByRole("button", { name: /打字记录/ }).click();
  await page.getByLabel("记录内容").fill("Marco");
  // 按钮从不能点变成能点有过渡色，等它结束。
  await page.waitForTimeout(500);
  const before = await lookInside(typing(page));
  await button(page, "关闭").click();
  const confirmBefore = await lookInside(confirmText(page));
  await button(page, "继续写").click();

  await setFailWrites(page, true);
  await button(page, "存下来").click();
  const failure = page.getByText(/^没存进手机。/);
  await expect(failure).toBeVisible();
  expect(await look(typing(page))).toEqual(app);
  expect((await look(failure)).fontFamily).toBe(app.fontFamily);
  // 按钮从不能点变成能点有过渡色，等它结束。
  await page.waitForTimeout(500);
  const after = await lookInside(typing(page));
  // 多出来的只有失败那一行；根元素的文字也因此不同。
  expect(after.slice(1).filter((line) => !line.includes("没存进手机"))).toEqual(before.slice(1));
  await button(page, "关闭").click();
  expect(await lookInside(confirmText(page))).toEqual(confirmBefore);
});

test("面板、后面的画面、从面板进的打字页：用页面的字体和行高", async ({ page }) => {
  await prepare(page, { upload: false });
  await page.goto("/record");
  await expect(page.getByRole("button", { name: /打字记录/ })).toBeEnabled();
  const app = await look(page.locator("main"));
  await recordUntilWriteFails(page, { upload: false });
  const { fontFamily, lineHeight } = app;
  expect((await look(panel(page))).fontFamily).toBe(fontFamily);
  expect(await look(page.getByText("手机存储写入失败，录音还在这一页上。"))).toMatchObject({
    fontFamily,
    lineHeight,
  });
  expect(await look(page.getByText("最长 3 分钟，到时自动停止并保存"))).toMatchObject({
    fontFamily,
  });
  await button(page, "改为打字记下要点").click();
  expect(await look(typing(page))).toEqual(app);
});
