import { expect, test, type Page } from "./support/test";
import { FAIR, json } from "./support/shell-stub";
import {
  expireStored,
  goOffline,
  hasLogin,
  installLogin,
  LEAD,
  logIn,
  OTHER_USER,
  pill,
  record,
  save,
  sessionFor,
  shoot,
  type,
  type Answer,
  type LoginBackend,
} from "./support/login-stub";
import { startRecording, storedItems } from "./support/write-failed";

/*
 * 没有网、网很弱、登录令牌过期时还能记；登录被拒绝时正在打的字留着（EA-M1A-04，ADR 0020）。
 * 用 playwright.ea08.config.ts 运行。认证服务和业务接口是替身，auth-js、IndexedDB、时钟是真的。
 */
const TEXT = "Marco，要竹制砧板";
const EXPIRED = "登录已过期，请重新登录";
const NETWORK = /连接不上，请检查网络后再试一次/;
const nav = (page: Page, name: string) =>
  page.getByRole("navigation").getByRole("link", { name: new RegExp(`^${name}`) });
const noLoginWords = (page: Page) => expect(page.getByText(/请先登录|请重新登录/)).toHaveCount(0);

/** 打开过一次（手机上有副本），再把登录改成过期。 */
async function visitThenExpire(page: Page, { snapshot = true } = {}) {
  await page.goto("/record");
  await expect(record(page)).toBeVisible();
  await expect.poll(() => shellCopy(page)).toBe(true);
  if (!snapshot) await shellCopy(page, true);
  await expireStored(page);
}

/** 手机上有没有外壳的副本；`remove` 时删掉。 */
const shellCopy = (page: Page, remove = false) =>
  page.evaluate(
    (drop) =>
      new Promise<boolean>((resolve) => {
        const open = indexedDB.open("ea-device");
        open.onsuccess = () => {
          const tx = open.result.transaction("meta", "readwrite");
          const keys = tx.objectStore("meta").getAllKeys();
          keys.onsuccess = () => {
            const mine = keys.result.filter((key) => String(key).startsWith("shell:"));
            if (drop) mine.forEach((key) => tx.objectStore("meta").delete(key));
            tx.oncomplete = () => {
              open.result.close();
              resolve(mine.length > 0);
            };
          };
        };
      }),
    remove,
  );

/** 服务器上正好一份，是本人的。 */
async function expectUploadedOnce(page: Page, state: LoginBackend, timeout: number, text = TEXT) {
  await expect(pill(page)).toHaveText("已全部上传", { timeout });
  await page.waitForTimeout(500);
  expect(state.submits.map((item) => item.content)).toEqual([text]);
}

test.describe("打开时令牌已过期，换不到新的", () => {
  for (const how of ["offline", "hang", 503] as const)
    test(`${how}：约 3 秒进首页能打字；恢复后不点任何东西自己上传，正好一份`, async ({
      page,
      context,
    }) => {
      const state = await installLogin(context);
      await visitThenExpire(page);
      goOffline(state, how);
      state.calls = [];
      const openedAt = Date.now();
      await page.reload();
      await expect(page.getByText("正在打开…")).toBeVisible();
      await expect(record(page)).toBeVisible({ timeout: 8_000 });
      expect(Date.now() - openedAt).toBeLessThan(8_000);
      await type(page, TEXT);
      await save(page);
      await expect(pill(page)).toHaveText("1 条未上传");
      await noLoginWords(page);
      await shoot(page, `01-open-${how}`);
      expect(state.calls).toEqual([]); // 没有令牌：一个业务请求都不发
      state.refresh = "ok";
      state.api = "ok";
      // 挂住的那次请求到 15 秒的时限才放下，之后才会再试。
      await expectUploadedOnce(page, state, 40_000);
      await noLoginWords(page);
    });

  test("手机上没有副本：现有的出错页，不写登录；恢复后自己显示", async ({ page, context }) => {
    const state = await installLogin(context);
    await visitThenExpire(page, { snapshot: false });
    goOffline(state);
    await page.reload();
    await expect(page.getByText("没有读取到你的展会")).toBeVisible({ timeout: 8_000 });
    await noLoginWords(page);
    await shoot(page, "02-open-no-copy");
    state.refresh = "ok";
    state.api = "ok";
    await expect(record(page)).toBeVisible({ timeout: 40_000 });
  });

  for (const how of ["429", "html403"] as Answer[])
    test(`${how} 不算拒绝：登录留着，能记，恢复后上传`, async ({ page, context }) => {
      const state = await installLogin(context);
      await visitThenExpire(page);
      state.refresh = how;
      state.refreshes = [];
      await page.reload();
      await expect(record(page)).toBeVisible({ timeout: 8_000 });
      await type(page, TEXT);
      await save(page);
      await expect(pill(page)).toHaveText("1 条未上传");
      expect(await hasLogin(page)).toBe(true);
      // 429 写了等 4 秒：这期间不再发。
      if (how === "429") expect(state.refreshes).toHaveLength(1);
      state.refresh = "ok";
      await expectUploadedOnce(page, state, 50_000);
    });

  test("待处理、客户、客户页、团队、根目录、登录页：只写网络原因，不写登录；已有的重试能点", async ({
    page,
    context,
  }) => {
    const state = await installLogin(context);
    await visitThenExpire(page);
    goOffline(state);
    await page.reload();
    await expect(record(page)).toBeVisible({ timeout: 8_000 });
    for (const [name, shot] of [
      ["待处理", "03-inbox"],
      ["客户", "04-leads"],
    ]) {
      await nav(page, name).click();
      await expect(nav(page, name)).toHaveAttribute("aria-current", "page");
      await expect(page.getByRole("heading", { name, exact: true, level: 1 })).toBeVisible();
      await expect(page.getByText(NETWORK).first()).toBeVisible({ timeout: 12_000 });
      await noLoginWords(page);
      await shoot(page, shot);
    }
    for (const [href, shot] of [
      [`/leads/${LEAD}`, "05-lead"],
      ["/team", "06-team"],
    ]) {
      await page.goto(href);
      await expect(page.getByText(NETWORK).first()).toBeVisible({ timeout: 20_000 });
      await expect(page).toHaveURL(new RegExp(`${href}$`));
      await noLoginWords(page);
      await shoot(page, shot);
    }
    for (const href of ["/", "/login"]) {
      await page.goto(href);
      await expect(page).toHaveURL(/\/record$/, { timeout: 12_000 });
      await expect(record(page)).toBeVisible({ timeout: 8_000 });
      await noLoginWords(page);
    }
  });

  test("待处理：登录还没恢复时点“重新读取”，10 秒内还是同一句；恢复后文字不变，点一次就读到", async ({
    page,
    context,
  }) => {
    const state = await installLogin(context);
    await visitThenExpire(page);
    goOffline(state);
    await page.reload();
    await expect(record(page)).toBeVisible({ timeout: 8_000 });
    await nav(page, "待处理").click();
    const message = page.getByText(NETWORK).first();
    const again = page.getByRole("button", { name: "重新读取" });
    await expect(message).toBeVisible({ timeout: 12_000 });
    state.api = "ok"; // 网络回来了，登录还没换到
    await again.click();
    await expect(message).toHaveCount(0); // 正在读取
    await expect(message).toBeVisible({ timeout: 10_000 });
    await expect(again).toBeEnabled();
    await noLoginWords(page);
    state.calls = [];
    state.refresh = "ok";
    await expect.poll(() => state.calls.length, { timeout: 40_000 }).toBeGreaterThan(0);
    await page.waitForTimeout(1_000);
    await expect(message).toBeVisible();
    await again.click();
    await expect(message).toHaveCount(0);
    await noLoginWords(page);
  });

  test("退出登录、放弃并退出：照常离开，登录和这个账号的内容都删掉", async ({ page, context }) => {
    const state = await installLogin(context);
    await visitThenExpire(page);
    goOffline(state);
    await page.reload();
    await expect(record(page)).toBeVisible({ timeout: 8_000 });
    await type(page, TEXT);
    await save(page);
    await expect(pill(page)).toHaveText("1 条未上传");
    await nav(page, "我的").click();
    await page.getByRole("button", { name: "退出登录" }).click();
    await page.getByRole("button", { name: "放弃这 1 条并退出" }).click();
    await page.getByRole("button", { name: "放弃这 1 条并退出" }).click();
    await expect(page.getByText("已退出登录").or(page.getByLabel("密码"))).toBeVisible({
      timeout: 30_000,
    });
    expect(await hasLogin(page)).toBe(false);
    expect(await storedItems(page)).toEqual([]);
    expect(state.submits).toEqual([]);
  });

  test("被移出团队：断开时记的，联网后“无法上传”，不进团队", async ({ page, context }) => {
    const state = await installLogin(context);
    await visitThenExpire(page);
    goOffline(state);
    await page.reload();
    await expect(record(page)).toBeVisible({ timeout: 8_000 });
    await type(page, TEXT);
    await save(page);
    state.epoch = "5e5e0000-0000-4000-8000-0000000000ff";
    state.refresh = "ok";
    state.api = "ok";
    await expect(pill(page)).toHaveText("1 条无法上传", { timeout: 40_000 });
    expect(state.submits).toEqual([]);
  });
});

test("录音途中登录恢复：录音不断，存下后上传，正好一份", async ({ page, context }, testInfo) => {
  test.skip(testInfo.project.name !== "android-pixel", "要假的麦克风，只在 Chromium 上");
  const state = await installLogin(context);
  await visitThenExpire(page);
  goOffline(state);
  await page.reload();
  await expect(record(page)).toBeVisible({ timeout: 8_000 });
  await startRecording(page);
  state.refresh = "ok";
  state.api = "ok";
  await expect.poll(() => state.calls.length, { timeout: 40_000 }).toBeGreaterThan(0);
  await expect(page.getByRole("button", { name: "说完了" })).toBeEnabled();
  await page.getByRole("button", { name: "说完了" }).click();
  await expectUploadedOnce(page, state, 20_000, "Casa Brisa 的 Marco");
});

/** 断网打开、正在打字，这时认证服务明确拒绝。 */
async function refusedWhileTyping(page: Page, state: LoginBackend, refusal?: string) {
  await visitThenExpire(page);
  goOffline(state);
  await page.reload();
  await expect(record(page)).toBeVisible({ timeout: 8_000 });
  await type(page, TEXT);
  state.refusal = refusal ?? state.refusal;
  state.refresh = "refused";
  await expect.poll(() => hasLogin(page), { timeout: 40_000 }).toBe(false);
  await page.waitForTimeout(500);
}

/** 字和页面都在，没有多出横幅，光标没动。 */
async function expectStillTyping(page: Page) {
  await expect(page).toHaveURL(/\/record/);
  await expect(page.getByLabel("记录内容")).toHaveValue(TEXT);
  await expect(page.getByLabel("记录内容")).toBeFocused();
  await expect(page.getByText(EXPIRED)).toHaveCount(0);
}

test.describe("正在打字时登录被拒绝", () => {
  for (const [who, refusal] of [
    ["踢下线、改密码或删号", "refresh_token_not_found"],
    ["停用", "user_banned"],
  ])
    test(`换新登录被拒绝（${who}）：字留在原处；存下来以后才去登录页；同一个人登录后上传一份`, async ({
      page,
      context,
    }) => {
      const state = await installLogin(context);
      await refusedWhileTyping(page, state, refusal);
      await expectStillTyping(page);
      await shoot(page, "07-typing-refused");
      state.api = "ok";
      state.calls = [];
      await save(page);
      await expect(page).toHaveURL(/\/login\?next=%2Frecord$/);
      await expect(page.getByText(EXPIRED)).toBeVisible();
      await expect(
        page.getByText("这台手机上还有 1 条没上传的内容，登录后会继续上传。"),
      ).toBeVisible();
      await shoot(page, "08-login-after-save");
      expect(state.calls).toEqual([]);
      await logIn(page);
      await expect(record(page)).toBeVisible();
      await expectUploadedOnce(page, state, 15_000);
    });

  test("业务接口 401：同样留下；换成别的账号登录，看不到也不上传", async ({ page, context }) => {
    const state = await installLogin(context);
    await page.goto("/record");
    await type(page, TEXT);
    state.api = "401";
    // 回到前台会重新读 /me。
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect.poll(() => hasLogin(page), { timeout: 10_000 }).toBe(false);
    await expectStillTyping(page);
    await save(page);
    await expect(page.getByText("这台手机上还有 1 条没上传的内容")).toBeVisible();
    state.api = "ok";
    state.passwordUser = OTHER_USER;
    await logIn(page);
    await expect(record(page)).toBeVisible();
    await page.waitForTimeout(1_500);
    await expect(page.getByText(/1 条未上传|Marco/)).toHaveCount(0);
    expect(state.submits).toEqual([]);
    const items = await storedItems(page);
    expect(items).toHaveLength(1); // 原来那个人的还在手机上，等他自己登录
  });

  test("点 ✕：先问；放弃以后去登录页，没有留下内容", async ({ page, context }) => {
    const state = await installLogin(context);
    await refusedWhileTyping(page, state);
    await page
      .getByRole("dialog", { name: "打字记录" })
      .getByRole("button", { name: "关闭" })
      .click();
    const ask = page.getByRole("dialog", { name: "放弃这段文字？" });
    await expect(ask).toBeVisible();
    await ask.getByRole("button", { name: "放弃", exact: true }).click();
    await expect(page).toHaveURL(/\/login/);
    await expect(page.getByText(EXPIRED)).toBeVisible();
    await expect(page.getByText(/条没上传的内容/)).toHaveCount(0);
  });

  test("两个标签页：被拒绝的这一页留着字，另一页马上离开；手机上存下的还在", async ({
    page,
    context,
  }) => {
    const state = await installLogin(context);
    await page.goto("/record");
    await expect(record(page)).toBeVisible();
    await expect.poll(() => shellCopy(page)).toBe(true);
    state.api = "offline";
    await type(page, "先存下的一条");
    await save(page);
    await expect(pill(page)).toHaveText("1 条未上传");
    const other = await context.newPage();
    await other.goto("/record");
    await type(other, "另一页没存的");
    await type(page, TEXT);
    state.api = "401";
    await page.evaluate(() => window.dispatchEvent(new Event("auth-expired")));
    await expect(other).toHaveURL(/\/login/, { timeout: 10_000 });
    await expect(page.getByLabel("记录内容")).toHaveValue(TEXT);
    await save(page);
    await expect(page).toHaveURL(/\/login/);
    expect((await storedItems(page)).map((item) => item.text).sort()).toEqual(
      [TEXT, "先存下的一条"].sort(),
    );
  });
});

test("退出请求很慢时，别的标签页登录了另一个账号：正在打字的这一页马上离开", async ({
  page,
  context,
}) => {
  const state = await installLogin(context, { logoutMs: 4_000 });
  await page.goto("/record");
  await type(page, TEXT);
  const other = await context.newPage();
  await other.goto("/login-not-a-page");
  state.api = "401";
  await page.evaluate(() => window.dispatchEvent(new Event("auth-expired")));
  await page.waitForTimeout(500);
  await expect(page.getByLabel("记录内容")).toHaveValue(TEXT);
  await other.evaluate(
    (value) => localStorage.setItem("ea-auth-session", value),
    JSON.stringify(sessionFor(OTHER_USER, 3600)),
  );
  await expect(page.getByLabel("记录内容")).toHaveCount(0, { timeout: 1_000 });
  expect(state.submits).toEqual([]);
});

test("正在录音时登录被拒绝：录音不断，说完了存下以后去登录页", async ({
  page,
  context,
}, testInfo) => {
  test.skip(testInfo.project.name !== "android-pixel", "要假的麦克风，只在 Chromium 上");
  const state = await installLogin(context);
  await page.goto("/record");
  await startRecording(page);
  await page.evaluate(() => window.dispatchEvent(new Event("auth-expired")));
  await expect.poll(() => hasLogin(page), { timeout: 10_000 }).toBe(false);
  await page.waitForTimeout(1_000);
  await expect(page.getByText(EXPIRED)).toHaveCount(0);
  await page.getByRole("button", { name: "说完了" }).click();
  await expect(page).toHaveURL(/\/login/);
  await expect(page.getByText("这台手机上还有 1 条没上传的内容")).toBeVisible();
  await logIn(page);
  await expectUploadedOnce(page, state, 20_000, "Casa Brisa 的 Marco");
});

const MESSAGE = "aaaa0000-0000-4000-8000-000000000001";
const FIELDS = {
  contact_name: "Marco",
  company: "Casa Brisa",
  country: "意大利",
  requirements: "竹制砧板，500 件起订。",
};
const pages: {
  name: string;
  href: string;
  field: string;
  submit: string;
  body: string;
  leave?: string;
}[] = [
  {
    name: "核对文字",
    href: `/inbox/review/${MESSAGE}`,
    field: "记录文字",
    submit: "文字没问题，开始整理",
    body: "改过的文字还在这一页，可以先复制。",
    leave: "仍然离开",
  },
  {
    name: "核对客户资料",
    href: `/leads/${LEAD}`,
    field: "联系人",
    submit: "确认客户资料",
    body: "你的修改还在这一页，可以先复制。",
    leave: "不保存，离开",
  },
  {
    name: "新建展会",
    href: "/me/exhibitions/new",
    field: "展会名称",
    submit: "创建展会",
    body: "填的内容还在，可以先复制。登录后要重新填写。",
  },
  {
    name: "展会设置",
    href: `/me/exhibitions/${FAIR}`,
    field: "展会名称",
    submit: "保存设置",
    body: "你的修改还在这一页，可以先复制。登录后要重新修改。",
  },
  {
    name: "公司背景与术语",
    href: "/me/company",
    field: "公司英文名",
    submit: "保存",
    body: "你的修改还在这一页，可以先复制。登录后要重新修改。",
  },
  {
    name: "发件人资料",
    href: "/me/sender",
    field: "英文姓名",
    submit: "保存",
    body: "你的修改还在这一页，可以先复制。登录后要重新修改。",
  },
];

test.describe("要传服务器的页面，提交时登录被拒绝", () => {
  for (const [index, item] of pages.entries())
    test(`${item.name}：改过的内容留着、能选中；只剩“去登录”，登录后回到这一页`, async ({
      page,
      context,
    }) => {
      const state = await installLogin(context);
      state.extra = (route, method, p) => {
        if (method === "GET" && p === "/me/pending")
          return json(route, {
            review: [
              {
                id: MESSAGE,
                content: "Casa Brisa 的 Marco，要竹制砧板，500 件起订。",
                original_content: "Casa Brisa 的 Marco，要竹制砧板，500 件起订。",
                capture_kind: "voice",
                captured_at: "2026-03-12T08:58:00Z",
                is_mine: true,
                created_by_name: "王小雨",
                resolution: "needs_selection",
              },
            ],
            retry: [],
            confirm: [],
            processing: [],
            notes_count: 0,
            needs_action: 1,
            exhibition_timezone: "Europe/Berlin",
          });
        if (method === "GET" && p === `/leads/${LEAD}`)
          return json(route, {
            id: LEAD,
            exhibition_id: FAIR,
            exhibition_name: "法兰克福春季家居展",
            exhibition_timezone: "Europe/Berlin",
            conversation_id: "c0000000-0000-4000-8000-0000000000bb",
            version: 0,
            confirmed_data: null,
            recorder_name: "王小雨",
            first_captured_at: "2026-03-12T08:58:00Z",
            can_delete: true,
            older_messages_before: null,
            messages: [],
            processing: { state: "idle", count: 0, run_id: null, has_pending_draft: true },
            draft: {
              id: "draft-1",
              revision: 1,
              can_edit: true,
              ai_candidate_data: FIELDS,
              candidate_data: FIELDS,
            },
          });
        return false;
      };
      await page.goto(item.href);
      const field = page.getByLabel(item.field, { exact: true });
      await field.fill("改过的内容");
      // 外壳和待处理数量先读完：之后只有提交会收到 401。
      await page.waitForLoadState("networkidle");
      state.api = "401";
      await page.getByRole("button", { name: item.submit, exact: true }).click();
      const bar = page.getByRole("region").filter({ hasText: EXPIRED });
      await expect(bar.getByText(item.body)).toBeVisible();
      await expect(bar.getByRole("button")).toHaveCount(1);
      await expect(page.getByRole("button", { name: item.submit, exact: true })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "去登录" })).toBeFocused();
      await expect(field).toHaveValue("改过的内容");
      await expect(field).not.toBeEditable();
      await field.selectText();
      expect(
        await field.evaluate((el: HTMLInputElement) => el.selectionEnd! - el.selectionStart!),
      ).toBe(5);
      await expect.poll(() => hasLogin(page), { timeout: 10_000 }).toBe(false);
      await shoot(page, `1${index}-refused`);
      // 留在这一页时，切走再回来不读也不发。
      state.api = "ok";
      state.calls = [];
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await page.waitForTimeout(600);
      expect(state.calls).toEqual([]);

      await page.getByRole("button", { name: "去登录" }).click();
      if (item.leave) {
        await page.waitForTimeout(600);
        await shoot(page, `1${index}-leave`);
        await page.getByRole("dialog").getByRole("button", { name: item.leave }).click();
      }
      await expect(page).toHaveURL(`/login?next=${encodeURIComponent(item.href)}`);
      await expect(page.getByText(EXPIRED)).toBeVisible();
      await logIn(page);
      await expect(page).toHaveURL(item.href);
      await expect(page.getByLabel(item.field, { exact: true })).not.toHaveValue("改过的内容");
    });

  test("没有改动：直接去登录页", async ({ page, context }) => {
    const state = await installLogin(context);
    await page.goto("/me/company");
    await expect(page.getByLabel("公司英文名")).toBeVisible();
    state.api = "401";
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect(page).toHaveURL(/\/login\?next=%2Fme%2Fcompany$/);
    await expect(page.getByText(EXPIRED)).toBeVisible();
  });

  test("没有改动、退出请求很慢：一次都不写“你的修改还在这一页”", async ({ page, context }) => {
    const state = await installLogin(context, { logoutMs: 3_000 });
    await page.goto("/me/company");
    await expect(page.getByLabel("公司英文名")).toBeVisible();
    await page.evaluate(() => {
      const w = window as unknown as { sawKept: boolean };
      w.sawKept = false;
      new MutationObserver(() => {
        if (document.body.textContent?.includes("还在这一页")) w.sawKept = true;
      }).observe(document.body, { childList: true, subtree: true, characterData: true });
    });
    state.api = "401";
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect(page.getByText("正在前往登录页面…")).toBeVisible();
    await expect(page).toHaveURL(/\/login\?next=%2Fme%2Fcompany$/);
    expect(await page.evaluate(() => (window as unknown as { sawKept: boolean }).sawKept)).toBe(
      false,
    );
  });

  test("底部导航离开：去登录页，别的页面的资料不显示", async ({ page, context }) => {
    const state = await installLogin(context);
    await page.goto("/me/sender");
    await page.getByLabel("英文姓名").fill("改过的内容");
    state.api = "401";
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await expect(page.getByRole("button", { name: "去登录" })).toBeVisible();
    await page.goBack().catch(() => null);
    await page.goto("/leads");
    await expect(page).toHaveURL(/\/login\?next=%2Fleads$/, { timeout: 15_000 });
  });
});
