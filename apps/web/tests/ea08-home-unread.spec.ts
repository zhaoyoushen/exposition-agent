import { expect, test, type Page } from "@playwright/test";
import path from "node:path";
import { FAIR, json, shoot, stub } from "./support/shell-stub";

/*
 * 记录首页：手机存储还没读出来或读不出来时，不说“这台手机上没有没上传的内容。”
 * （用 playwright.ea08.config.ts 运行；后端是替身，数据虚构）。SCREENSHOTS=1 时截图。
 */
const SHOT_DIR = path.resolve(__dirname, "../../../docs/ux/screenshots/m1-review-edits");
const REST = "记下的客户转写好后会出现在“待处理”里。";
const FIRST = "这台手机上没有没上传的内容。";

async function openHome(page: Page, storage: "hangs" | "fails" | "works") {
  await page.addInitScript((mode) => {
    if (mode === "works") return;
    IDBFactory.prototype.open = () => {
      if (mode === "fails") throw new DOMException("denied", "SecurityError");
      return new EventTarget() as IDBOpenDBRequest; // 一直没有回答
    };
  }, storage);
  await stub(page, (route, _method, p) => {
    if (p === `/exhibitions/${FAIR}/summary`)
      return json(route, { recorded_today: 3, needs_action: 1, confirmed: 2 });
    if (p === "/me/pending") return json(route, { needs_action: 1 });
    return false;
  });
  await page.goto("/record");
  await expect(page.getByRole("heading", { name: "刚刚记的" })).toBeVisible();
}

for (const [mode, name, shot] of [
  ["hangs", "还没读出来", "05-home-storage-pending"],
  ["fails", "读不出来", "06-home-storage-failed"],
] as const)
  test(`手机存储${name}：只留后半句`, async ({ page }) => {
    await openHome(page, mode);
    await page.waitForTimeout(500);
    await expect(page.getByText(REST, { exact: true })).toBeVisible();
    await expect(page.getByText(FIRST)).toHaveCount(0);
    await shoot(page, SHOT_DIR, shot, page.getByText(REST));
  });

test("手机存储读出来是空的：两句都有", async ({ page }) => {
  await openHome(page, "works");
  await expect(page.getByText(FIRST + REST, { exact: true })).toBeVisible();
});
