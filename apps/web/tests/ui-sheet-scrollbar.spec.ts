import { expect, test } from "@playwright/test";

/*
 * Sheet 锁定背景滚动时，桌面经典滚动条消失不应让内容横移。
 * Playwright 的无头浏览器默认带 --hide-scrollbars；本文件去掉它，才能看到 Windows 上占宽度的滚动条。
 * launchOptions 会强制新的 worker，所以单独放一个文件，不影响其他用例。
 */
test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

test("桌面宽度下锁定滚动不会因滚动条消失而横移内容", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/dev/ui");
  const heading = page.getByRole("heading", { name: "基础组件预览" });
  await expect(heading).toBeVisible();
  // 前提：这个浏览器有占宽度的经典滚动条（否则本用例没有意义）。
  expect(
    await page.evaluate(() => window.innerWidth - document.documentElement.clientWidth),
  ).toBeGreaterThan(0);
  const x = (await heading.boundingBox())!.x;
  await page.getByRole("button", { name: "打开底部面板" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).overflow)).toBe(
    "hidden",
  );
  expect((await heading.boundingBox())!.x).toBe(x);
});
