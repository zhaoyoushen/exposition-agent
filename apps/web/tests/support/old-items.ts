import { expect, type Page } from "@playwright/test";
import { NOW, USER_ID } from "./shell-stub";

/* 在手机上放以前存下的内容（直接写 IndexedDB），和在记录首页打一条字。ea08-new-first、ea08-due-retry 共用。 */
export const DAY_MS = 24 * 60 * 60 * 1000;

/** `age`：多久以前存下的，默认 8 天（已到期）。 */
export type OldItem = {
  text: string;
  age?: number;
  maybeSent?: boolean;
  expiry?: "waiting" | null;
};

/** “到期 1”“到期 2”…… */
export const oldTexts = (count: number, label = "到期"): OldItem[] =>
  Array.from({ length: count }, (_, n) => ({ text: `${label} ${n + 1}` }));

/** 放进这些文字（先后按数组的顺序），再重新打开。 */
export async function reopenWithOld(page: Page, old: OldItem[]) {
  await expect(page.getByRole("button", { name: /打字记录/ })).toBeVisible();
  const items = old.map(({ text, age = 8 * DAY_MS, maybeSent = false, expiry = null }, n) => ({
    id: `e0000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    ownerUserId: USER_ID,
    teamId: "7ea70000-0000-4000-8000-000000000001",
    teamName: "展位团队",
    membershipEpoch: "5e5e0000-0000-4000-8000-000000000001",
    exhibitionId: "e1a0c0de-0000-4000-8000-00000000000a",
    exhibitionTimeZone: "Europe/Berlin",
    target: { kind: "inbox" },
    captureKind: "text",
    captureGroupId: null,
    firstSavedAt: new Date(NOW.getTime() - age + n * 1000).toISOString(),
    text,
    durationMs: null,
    mime: null,
    chunkCount: 0,
    state: "saved",
    transcribeFailure: null,
    blocked: null,
    rejectReason: null,
    maybeSent,
    attempts: 0,
    lastFailure: null,
    expiry,
  }));
  await page.evaluate(
    (rows) =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.open("ea-device");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const tx = request.result.transaction("items", "readwrite");
          for (const row of rows) tx.objectStore("items").put(row);
          tx.oncomplete = () => {
            request.result.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      }),
    items,
  );
  await page.reload();
}

/** 在记录首页打一条字存下；返回存好的真实时刻。 */
export async function typeOne(page: Page, text: string): Promise<number> {
  await page.getByRole("button", { name: /打字记录/ }).click();
  await page.getByLabel("记录内容").fill(text);
  await page.getByRole("button", { name: "存下来" }).click();
  await expect(page.getByText("已存到手机，可以接待下一位了。")).toBeVisible();
  return Date.now();
}
