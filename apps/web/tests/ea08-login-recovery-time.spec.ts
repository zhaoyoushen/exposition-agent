import { expect, test } from "./support/test";
import {
  expireStored,
  goOffline,
  installLogin,
  pill,
  record,
  save,
  type,
  type Answer,
} from "./support/login-stub";

/*
 * 量一量：认证服务恢复以后，要多少秒才自己登录、自己上传（EA-M1A-04，数字写在 ADR 0020）。
 * 恢复的时刻选在接近最坏的时候：auth-js 刚放弃这一轮重试（它最多试约 30 秒，之后 60 秒内只返回上次的失败）。
 * 一次约两分钟，所以平常和 CI 都跳过：
 *
 *   RECOVERY_TIMES=1 npx playwright test -c playwright.ea08.config.ts --project=android-pixel ea08-login-recovery-time
 */
const LAST_TRY: [Answer, number][] = [
  ["offline", 27_000],
  ["hang", 32_000],
  [503, 27_000],
];

test("恢复用时：立即断开、挂住、503 各一个浏览器环境，同时量", async ({ browser }, testInfo) => {
  test.skip(!process.env.RECOVERY_TIMES, "只在量的时候跑");
  test.setTimeout(240_000);
  const seconds = await Promise.all(
    LAST_TRY.map(async ([how, outage]) => {
      const context = await browser.newContext(testInfo.project.use);
      const state = await installLogin(context);
      const page = await context.newPage();
      await page.goto("/record");
      await expect(record(page)).toBeVisible();
      await page.waitForLoadState("networkidle");
      await expireStored(page);
      goOffline(state, how);
      state.refreshes = [];
      await page.reload();
      await expect(record(page)).toBeVisible({ timeout: 10_000 });
      await type(page, "Marco");
      await save(page);
      await page.waitForTimeout(Math.max(0, state.refreshes[0] + outage - Date.now()));
      const tries = state.refreshes.length;
      const recoveredAt = Date.now();
      state.refresh = "ok";
      state.api = "ok";
      await expect.poll(() => state.refreshes.length, { timeout: 120_000 }).toBeGreaterThan(tries);
      const renewed = state.refreshes[tries] - recoveredAt;
      await expect(pill(page)).toHaveText("已全部上传", { timeout: 20_000 });
      const uploaded = Date.now() - recoveredAt;
      expect(state.submits).toHaveLength(1);
      await context.close();
      return { how, tries, renewed: renewed / 1000, uploaded: uploaded / 1000 };
    }),
  );
  console.log(JSON.stringify(seconds));
  for (const item of seconds) expect(item.uploaded, String(item.how)).toBeLessThan(90);
});
