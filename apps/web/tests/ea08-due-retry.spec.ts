import path from "node:path";
import { expect, test, type Page } from "./support/test";
import { DAY_MS, oldTexts, reopenWithOld, typeOne } from "./support/old-items";
import { json, NOW } from "./support/shell-stub";
import { prepare, RECORDED_MS, startRecording, storedItems } from "./support/write-failed";

/*
 * 页面开着时到期内容自己再试，首页横幅和录音按钮不跟着跳（EA-M1A-03，Designer 2027-01-01）。
 * 用 playwright.ea08.config.ts 运行。后端是替身：提交先挂着，由用例放行，回 503（或收下）。
 * 页面里的 `Date` 是冻结的，要让退避等满就把它拨过去；定时器是真实的。
 * 加 SHELL_SCREENSHOTS=1 时把 360×640、390×844 的截图写到 docs/ux/screenshots/ea-m1a-03/。
 */
const NOTES = "c0000000-0000-4000-8000-0000000000aa";
const SHOT_DIR = path.resolve(__dirname, "../../../docs/ux/screenshots/ea-m1a-03");
const CATCH_UP = /条内容已到期，正在试着上传/;

test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== "android-pixel", "数的是 Chromium 的逐帧位置");
});

type Server = {
  /** 到达过的提交，按先后。 */
  arrived: string[];
  /** 放行现在挂着的那个提交。 */
  answer: (status: number) => Promise<void>;
  /** 之后的提交都立刻这样回答；null = 挂着等 `answer`。 */
  always: number | null;
};

async function open(page: Page): Promise<Server> {
  let release: ((status: number) => void) | null = null;
  const server: Server = {
    arrived: [],
    always: null,
    answer: async (status) => {
      await expect.poll(() => release !== null).toBe(true);
      const go = release!;
      release = null;
      go(status);
    },
  };
  await prepare(page, {
    extra: async (route, method, p) => {
      if (p === "/sync/receipts") return json(route, { accepted: [] });
      if (p !== `/conversations/${NOTES}/messages` || method !== "POST") return false;
      server.arrived.push(route.request().postDataJSON().content as string);
      const status = server.always ?? (await new Promise<number>((resolve) => (release = resolve)));
      if (status === 201) return false;
      return route.fulfill({ status, body: "" });
    },
  });
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto("/record");
  return server;
}

/** 逐帧记下横幅标题和录音按钮的位置，只记变化。重新打开以后再调用。 */
async function watch(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { frames: [string, string][] };
    w.frames = [];
    const look = () => {
      const button = [...document.querySelectorAll("main button")].find((b) =>
        b.textContent?.includes("说一位客户"),
      );
      if (button) {
        const rect = button.getBoundingClientRect();
        const banner = document.querySelector("main [data-tone][role] p")?.textContent ?? "";
        const place = `${Math.round(rect.top + window.scrollY)}+${Math.round(rect.height)}`;
        const last = w.frames.at(-1);
        if (!last || last[0] !== banner || last[1] !== place) w.frames.push([banner, place]);
      }
      requestAnimationFrame(look);
    };
    look();
  });
  return async () => {
    const frames = await page.evaluate(
      () => (window as unknown as { frames: [string, string][] }).frames,
    );
    const places = frames.map(([, place]) => place);
    return {
      banners: frames.map(([banner]) => banner).filter((b, n, all) => b !== all[n - 1]),
      moves: places.filter((place, n) => n > 0 && place !== places[n - 1]).length,
    };
  };
}

const home = (page: Page) => page.getByRole("button", { name: /说一位客户/ });

test("到期 5 条，中途插进一条新的：横幅只出现一次，N 是 5、4、3、2、1，按钮只在出现和收起时动", async ({
  page,
}) => {
  const server = await open(page);
  // 一条没到期的先传：这时还没有横幅，逐帧记录从这里开始。
  await reopenWithOld(page, [...oldTexts(5), { text: "昨天的", age: DAY_MS }]);
  await expect.poll(() => server.arrived).toEqual(["昨天的"]);
  await expect(home(page)).toBeVisible();
  await expect(page.getByText(CATCH_UP)).toHaveCount(0);
  const seen = await watch(page);
  await server.answer(201);

  const banner = page.getByRole("status").filter({ hasText: CATCH_UP });
  await expect(banner).toContainText("5 条内容已到期，正在试着上传");
  await expect(page.getByRole("alert").filter({ hasText: CATCH_UP })).toHaveCount(0);
  await typeOne(page, "新的");
  await server.answer(503);
  await expect.poll(() => server.arrived.at(-1)).toBe("新的");
  await expect(banner).toContainText("4 条内容已到期，正在试着上传");
  await server.answer(201);
  for (const left of [4, 3, 2, 1]) {
    await expect.poll(() => server.arrived.at(-1)).toBe(`到期 ${6 - left}`);
    await expect(banner).toContainText(`${left} 条内容已到期，正在试着上传`);
    await server.answer(503);
  }
  await expect(page.getByText(CATCH_UP)).toHaveCount(0);
  await page.waitForTimeout(500);
  const { banners, moves } = await seen();
  expect(banners).toEqual([
    "",
    ...[5, 4, 3, 2, 1].map((n) => `${n} 条内容已到期，正在试着上传`),
    "",
  ]);
  expect(moves).toBe(2);

  // 5 秒后自己再试：没有横幅，按钮不动，这次传上去了。
  server.always = 201;
  const again = await watch(page);
  await page.clock.setFixedTime(NOW.getTime() + 7_000);
  await expect.poll(async () => (await storedItems(page)).length, { timeout: 15_000 }).toBe(0);
  expect(await again()).toEqual({ banners: [""], moves: 0 });
  expect(server.arrived.slice(-5)).toEqual([1, 2, 3, 4, 5].map((n) => `到期 ${n}`));
});

test("中途断网：横幅马上收起；恢复联网马上再试，不等退避", async ({ page, context }) => {
  const server = await open(page);
  await reopenWithOld(page, oldTexts(3));
  await expect(page.getByText("3 条内容已到期，正在试着上传")).toBeVisible();
  await server.answer(503);
  await expect(page.getByText("2 条内容已到期，正在试着上传")).toBeVisible();
  await expect.poll(() => server.arrived.length).toBe(2);
  await context.setOffline(true);
  await expect(page.getByText(CATCH_UP)).toHaveCount(0); // 请求还挂着
  server.always = 503;
  await server.answer(503);
  await expect.poll(() => server.arrived.length).toBe(3);

  await page.waitForTimeout(6_000); // 时钟冻结着，5 秒的退避没有满，不会自己试
  expect(server.arrived).toHaveLength(3);
  server.always = 201;
  await context.setOffline(false);
  await expect.poll(async () => (await storedItems(page)).length).toBe(0);
  expect(server.arrived).toHaveLength(6);
});

for (const [name, age, title] of [
  ["24 小时内删除", 6.5 * DAY_MS, /^1 条内容.*删除/],
  ["第 5 天的提醒", 4.5 * DAY_MS, /^1 条内容还没上传/],
] as const) {
  test(`试过的到期内容再试、立即同步，另有一条${name}的：那条横幅原样留着，按钮不动`, async ({
    page,
  }) => {
    const server = await open(page);
    server.always = 503;
    await reopenWithOld(page, [
      { text: "试过的", expiry: "waiting" },
      { text: "没到期的", age },
    ]);
    await expect.poll(() => server.arrived.length).toBe(2);
    const banner = page.locator("main [data-tone][role]");
    await expect(banner).toContainText(title);
    const seen = await watch(page);

    await page.clock.setFixedTime(NOW.getTime() + 7_000);
    await expect.poll(() => server.arrived.length, { timeout: 15_000 }).toBe(4);
    await page.getByRole("button", { name: /2 条未上传/ }).click();
    const panel = page.getByRole("dialog", { name: "还有 2 条在这台手机上" });
    server.always = null;
    await panel.getByRole("button", { name: "立即同步" }).click();
    await server.answer(503); // 没到期的先传

    // 正在再试的这一行：转圈，小字照写最晚删除时间。
    const row = panel.getByRole("listitem").filter({ hasText: "已到期，正在上传" });
    await expect(row.locator("[data-tone=failed] [data-spinner]")).toHaveCount(1);
    await expect(row.locator("[data-tone=failed] svg")).toHaveCount(0);
    await expect(row).toContainText(/首次保存 .* · 最晚 .* 删除/);
    await shoot(page, `05-panel-retrying-${age === 6.5 * DAY_MS ? "day7" : "day5"}`);
    await page.setViewportSize({ width: 360, height: 640 });
    await server.answer(503);
    await expect(panel.getByText("已到期，等待上传")).toBeVisible();
    await page.waitForTimeout(300);
    const { banners, moves } = await seen();
    expect(banners).toHaveLength(1);
    expect(moves).toBe(0);
  });
}

/** 一条补传失败过一次的到期录音，待处理里点开“改为打字”、打好字，还没有存。 */
async function typingForTriedRecording(page: Page) {
  const server = {
    /** 转写：先没认出文字（出现“改为打字”），到期补传时 503，最后由用例放行。 */
    transcribe: "empty" as "empty" | "down" | "ok",
    transcribes: 0,
    submitted: [] as string[],
    /** 提交回 503。 */
    submitDown: false,
  };
  await prepare(page, {
    extra: (route, method, p) => {
      if (p === `/conversations/${NOTES}/messages` && method === "POST") {
        server.submitted.push(route.request().postDataJSON().content as string);
        return server.submitDown ? route.fulfill({ status: 503, body: "" }) : false;
      }
      if (p === "/sync/receipts") return json(route, { accepted: [] });
      if (p !== `/conversations/${NOTES}/transient-transcription`) return false;
      server.transcribes += 1;
      if (server.transcribe === "down") return route.fulfill({ status: 503, body: "" });
      return server.transcribe === "empty"
        ? json(route, { status: "succeeded", original_text: "" })
        : false;
    },
  });
  await page.goto("/record");
  await startRecording(page);
  await page.clock.setFixedTime(NOW.getTime() + RECORDED_MS);
  await page.getByRole("button", { name: "说完了" }).click();
  await expect.poll(async () => (await storedItems(page))[0]?.state).toBe("transcribe_failed");

  // 8 天后重新打开：补传失败一次，这条还在“需要重试”里。
  server.transcribe = "down";
  const later = NOW.getTime() + 8 * DAY_MS;
  await page.clock.setFixedTime(later);
  await page.goto("/inbox");
  await expect.poll(async () => (await storedItems(page))[0]?.expiry).toBe("waiting");
  await page.getByRole("button", { name: "改为打字" }).click();
  await page.getByLabel("记录内容").fill("打的字");
  return { server, later };
}

test("“改为打字”的打字页开着时，那条录音自己再试传上去了：再点“存下来”，打的字也传上去", async ({
  page,
}) => {
  const { server, later } = await typingForTriedRecording(page);
  // 打字页开着，退避满了自己再试，传上去并从手机移除。
  server.transcribe = "ok";
  const tried = server.transcribes;
  await page.clock.setFixedTime(later + 7_000);
  await expect.poll(() => server.transcribes, { timeout: 15_000 }).toBe(tried + 1);
  await expect.poll(async () => (await storedItems(page)).length).toBe(0);
  expect(server.submitted).toHaveLength(1);

  await page.getByRole("button", { name: "存下来" }).click();
  await expect(page.getByRole("dialog", { name: "打字记录" })).toHaveCount(0);
  await expect.poll(() => server.submitted.slice(1)).toEqual(["打的字"]);
  await expect.poll(async () => (await storedItems(page)).length).toBe(0);
});

test("试过的到期录音改为打字，回到首页再传：没有横幅，录音按钮的位置和高度不变", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 640 });
  const { server, later } = await typingForTriedRecording(page);
  server.submitDown = true;
  await page.getByRole("button", { name: "存下来" }).click();
  await expect(page.getByRole("dialog", { name: "打字记录" })).toHaveCount(0);
  await expect.poll(() => server.submitted).toEqual(["打的字"]);
  await page.getByRole("navigation").getByRole("link", { name: /^记录/ }).click();
  await expect(home(page)).toBeVisible();
  const list = page.getByRole("region", { name: /还在手机上 1 条/ });
  await expect(list).toBeVisible();
  await expect(list.getByText(/已到期/)).toHaveCount(0);
  const seen = await watch(page);

  // 在首页上再传一次失败、再传一次成功。
  await page.clock.setFixedTime(later + 7_000);
  await expect.poll(() => server.submitted.length, { timeout: 15_000 }).toBe(2);
  server.submitDown = false;
  await page.clock.setFixedTime(later + 60_000);
  await expect.poll(async () => (await storedItems(page)).length, { timeout: 45_000 }).toBe(0);
  await page.waitForTimeout(300);
  expect(await seen()).toEqual({ banners: [""], moves: 0 });
});

/** 设 SHELL_SCREENSHOTS=1 时写截图；平时什么都不做。 */
async function shoot(page: Page, name: string) {
  if (!process.env.SHELL_SCREENSHOTS) return;
  for (const [width, height] of [
    [360, 640],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOT_DIR, `${name}-${width}x${height}.png`) });
  }
}

test("截图：首页横幅出现、N 减少、收起", async ({ page }) => {
  test.skip(!process.env.SHELL_SCREENSHOTS, "只用来截图");
  const server = await open(page);
  await reopenWithOld(page, oldTexts(5));
  await expect(page.getByText("5 条内容已到期，正在试着上传")).toBeVisible();
  await shoot(page, "01-showing-5");
  await typeOne(page, "新的");
  await server.answer(503);
  await expect.poll(() => server.arrived.at(-1)).toBe("新的");
  await expect(page.getByText("已存到手机，可以接待下一位了。")).toBeHidden({ timeout: 10_000 });
  await shoot(page, "02-new-item-between-4");
  await server.answer(201);
  for (let n = 0; n < 3; n += 1) await server.answer(503);
  await expect(page.getByText("1 条内容已到期，正在试着上传")).toBeVisible();
  await shoot(page, "03-last-1");
  await server.answer(503);
  await expect(page.getByText(CATCH_UP)).toHaveCount(0);
  await shoot(page, "04-hidden");
});
