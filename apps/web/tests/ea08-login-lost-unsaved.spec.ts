import { expect, test, type Page } from "./support/test";
import { json } from "./support/shell-stub";
import {
  hasLogin,
  installLogin,
  logIn,
  pill,
  record,
  save,
  type,
  type LoginBackend,
} from "./support/login-stub";
import { panel, setFailWrites, startRecording, storedItems } from "./support/write-failed";

/*
 * 正在记时登录被拒绝，存下时手机又写不进去（EA-M1A-04，Designer 验收必须改 1）。之后再存成功或放弃，都要
 * 自己到登录页：放开“留在这一页”时的后退是异步的，和去登录页撞在一起就会停在“正在前往登录页面…”。
 * 用 playwright.ea08.config.ts 运行。后端是替身，auth-js、IndexedDB、历史记录是真的。
 */
const EXPIRED = "登录已过期，请重新登录";
const TYPED = "Marco，要竹制砧板";
const SPOKEN = "Casa Brisa 的 Marco";
const CARD = "Lena Vogt";

async function prepare(page: Page): Promise<LoginBackend> {
  const state = await installLogin(page.context(), {
    card: { recipient: "own_server", name: "", outside_mainland_china: false },
  });
  state.extra = (route, method, p) =>
    method === "POST" && p.endsWith("/transient-card-recognition")
      ? json(route, { status: "succeeded", original_text: CARD })
      : false;
  await page.addInitScript(() => {
    const w = window as unknown as { failWrites: boolean };
    w.failWrites = false;
    for (const name of ["add", "put"] as const) {
      const original = IDBObjectStore.prototype[name];
      IDBObjectStore.prototype[name] = function (this: IDBObjectStore, ...args: unknown[]) {
        if (w.failWrites && (this.name === "items" || this.name === "chunks"))
          throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
        return (original as (...a: unknown[]) => IDBRequest).apply(this, args);
      } as typeof original;
    }
  });
  return state;
}

async function refuse(page: Page) {
  await page.evaluate(() => window.dispatchEvent(new Event("auth-expired")));
  await expect.poll(() => hasLogin(page), { timeout: 10_000 }).toBe(false);
}

/** 正在打字，被拒绝，存一次没存进手机。之后手机又能写了。 */
async function typedButNotSaved(page: Page) {
  await type(page, TYPED);
  await refuse(page);
  await setFailWrites(page, true);
  await save(page);
  await expect(page.getByRole("alert").filter({ hasText: /没存/ })).toBeVisible();
  await setFailWrites(page, false);
}

async function recordedButNotSaved(page: Page) {
  await startRecording(page);
  await refuse(page);
  await setFailWrites(page, true);
  await page.getByRole("button", { name: "说完了" }).click();
  await expect(panel(page)).toBeVisible();
  await setFailWrites(page, false);
}

/** 拍名片的面板开着时被拒绝，拍完没存进手机。系统相机打不开，直接给文件。 */
async function cardButNotSaved(page: Page) {
  await page.getByRole("button", { name: /拍名片/ }).click();
  await expect(page.getByRole("button", { name: "拍照" })).toBeVisible();
  const photo = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 900;
    canvas.height = 540;
    canvas.getContext("2d")!.fillText("Lena Vogt", 100, 100);
    return canvas.toDataURL("image/png").split(",")[1];
  });
  await refuse(page);
  await setFailWrites(page, true);
  await page.getByTestId("card-camera").setInputFiles({
    name: "card.png",
    mimeType: "image/png",
    buffer: Buffer.from(photo, "base64"),
  });
  await expect(page.getByRole("alertdialog", { name: "这张名片没存进手机" })).toBeVisible();
  await setFailWrites(page, false);
}

const again = (page: Page) => page.getByRole("button", { name: "再存一次" }).click();

const exits: {
  name: string;
  /** 从应用里的另一页点过来，而不是直接打开。 */
  fromAnotherPage?: boolean;
  microphone?: boolean;
  run: (page: Page) => Promise<void>;
  /** 登录以后应该传上去的；null：已放弃。 */
  uploaded: string | null;
}[] = [
  {
    name: "打字，再存一次",
    run: async (page) => {
      await typedButNotSaved(page);
      await save(page);
    },
    uploaded: TYPED,
  },
  {
    name: "打字，放弃",
    run: async (page) => {
      await typedButNotSaved(page);
      await page
        .getByRole("dialog", { name: "打字记录" })
        .getByRole("button", { name: "关闭" })
        .click();
      await page.getByRole("button", { name: "放弃", exact: true }).click();
    },
    uploaded: null,
  },
  {
    name: "录音，再存一次",
    microphone: true,
    run: async (page) => {
      await recordedButNotSaved(page);
      await again(page);
    },
    uploaded: SPOKEN,
  },
  {
    name: "录音，放弃",
    microphone: true,
    run: async (page) => {
      await recordedButNotSaved(page);
      await panel(page).getByRole("button", { name: "放弃这段录音" }).click();
      await page
        .getByRole("alertdialog", { name: "放弃这段录音？" })
        .getByRole("button", { name: "放弃这段录音" })
        .click();
    },
    uploaded: null,
  },
  {
    name: "录音，改为打字",
    microphone: true,
    run: async (page) => {
      await recordedButNotSaved(page);
      await page.getByRole("button", { name: "改为打字记下要点" }).click();
      await page.getByLabel("记录内容").fill(TYPED);
      await save(page);
    },
    uploaded: TYPED,
  },
  {
    name: "名片，再存一次",
    run: async (page) => {
      await cardButNotSaved(page);
      await again(page);
    },
    uploaded: CARD,
  },
  {
    name: "从“我的”点过来，打字，再存一次",
    fromAnotherPage: true,
    run: async (page) => {
      await typedButNotSaved(page);
      await save(page);
    },
    uploaded: TYPED,
  },
];

test.describe("登录被拒绝，又没存进手机", () => {
  for (const exit of exits)
    test(`${exit.name}：自己到登录页，条数对；登录后后退是上一页`, async ({ page }, testInfo) => {
      test.skip(
        Boolean(exit.microphone) && testInfo.project.name !== "android-pixel",
        "要假的麦克风，只在 Chromium 上",
      );
      const state = await prepare(page);
      await page.goto("/me");
      if (exit.fromAnotherPage)
        await page.getByRole("navigation").getByRole("link", { name: /^记录/ }).click();
      else await page.goto("/record");
      await expect(record(page)).toBeVisible();

      await exit.run(page);

      await expect(page).toHaveURL(/\/login\?next=%2Frecord$/, { timeout: 5_000 });
      await expect(page.getByText(EXPIRED)).toBeVisible();
      const left = page.getByText(/条没上传的内容/);
      if (exit.uploaded === null) await expect(left).toHaveCount(0);
      else await expect(left).toHaveText(/还有 1 条没上传的内容/);
      expect(await storedItems(page)).toHaveLength(exit.uploaded === null ? 0 : 1);
      // 放开时的后退晚一点才到的话，会把人带离登录页。
      await page.waitForTimeout(1_000);
      await expect(page).toHaveURL(/\/login\?next=%2Frecord$/);

      await logIn(page);
      await expect(record(page)).toBeVisible();
      await expect(pill(page)).toHaveText("已全部上传", { timeout: 15_000 });
      expect(state.submits.map((item) => item.content)).toEqual(
        exit.uploaded === null ? [] : [exit.uploaded],
      );
      await page.goBack();
      await expect(page).toHaveURL(/\/me$/);
      await expect(page.getByRole("button", { name: "退出登录" })).toBeVisible();
    });
});
