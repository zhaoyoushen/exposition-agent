import { expect, test } from "@playwright/test";
import { stat } from "node:fs/promises";

// 浏览器提供合成音频设备；真实 MediaRecorder 编码/回听，不代表物理麦克风验收。
test.use({
  launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] },
});

test("真实浏览器录音、回听下载、重录和离开保护", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/dev/audio");
  const panel = page.getByRole("region", { name: "本地录音" });
  await panel.getByRole("button", { name: "开始录音" }).click();
  await expect(panel.getByRole("status")).toContainText("正在录音 00:01");
  await panel.getByRole("button", { name: "停止录音" }).click();
  const audio = panel.getByLabel("录音回听");
  await expect(audio).toBeVisible();
  await expect
    .poll(() => audio.evaluate((element: HTMLAudioElement) => element.readyState))
    .toBeGreaterThan(0);
  await audio.evaluate((element: HTMLAudioElement) => element.play());
  await expect
    .poll(() => audio.evaluate((element: HTMLAudioElement) => element.currentTime))
    .toBeGreaterThan(0);
  const downloadEvent = page.waitForEvent("download");
  await panel.getByRole("link", { name: "下载录音备份" }).click();
  const download = await downloadEvent;
  expect(download.suggestedFilename()).toMatch(/\.(webm|m4a|ogg)$/);
  expect((await stat((await download.path())!)).size).toBeGreaterThan(0);
  const first = await audio.getAttribute("src");
  await panel.getByRole("button", { name: "重新录制" }).click();
  await expect(panel.getByRole("status")).toContainText("正在录音 00:01");
  await panel.getByRole("button", { name: "停止录音" }).click();
  await expect(audio).not.toHaveAttribute("src", first!);
  page.once("dialog", (dialog) => dialog.dismiss());
  await page.getByRole("link", { name: "返回连接检查" }).click();
  await expect(page).toHaveURL(/\/dev\/audio$/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await panel.getByRole("button", { name: "丢弃录音" }).click();
  await expect(audio).toHaveCount(0);
  await page.getByRole("link", { name: "返回连接检查" }).click();
  await expect(page).toHaveURL(/\/dev\/health$/);
});

for (const [name, message] of [
  ["NotAllowedError", "麦克风权限未开启"],
  ["NotFoundError", "没有找到麦克风"],
  ["NotReadableError", "麦克风暂时无法使用"],
]) {
  test(`${name} 显示可理解的提示并允许重试`, async ({ page }) => {
    await page.addInitScript((name) => {
      navigator.mediaDevices.getUserMedia = async () => {
        throw new DOMException("test", name);
      };
    }, name);
    await page.goto("/dev/audio");
    await page.getByRole("button", { name: "开始录音" }).click();
    await expect(page.getByRole("region", { name: "本地录音" }).getByRole("alert")).toContainText(
      message,
    );
    await expect(page.getByRole("button", { name: "开始录音" })).toBeEnabled();
  });
}

test("无支持格式时不会请求麦克风", async ({ page }) => {
  await page.addInitScript(() => {
    MediaRecorder.isTypeSupported = () => false;
    navigator.mediaDevices.getUserMedia = async () => {
      throw new Error("must not request");
    };
  });
  await page.goto("/dev/audio");
  await page.getByRole("button", { name: "开始录音" }).click();
  await expect(page.getByRole("region", { name: "本地录音" }).getByRole("alert")).toContainText(
    "没有支持的录音格式",
  );
});

test("取消授权等待后才返回的媒体流会关闭", async ({ page }) => {
  await page.addInitScript(() => {
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    const state = window as unknown as { finish: () => Promise<void>; released: boolean };
    navigator.mediaDevices.getUserMedia = () =>
      new Promise((resolve) => {
        state.finish = async () => {
          const media = await original({ audio: true });
          const track = media.getTracks()[0];
          const stop = track.stop.bind(track);
          track.stop = () => {
            stop();
            state.released = track.readyState === "ended";
          };
          resolve(media);
        };
      });
  });
  await page.goto("/dev/audio");
  await page.getByRole("button", { name: "开始录音" }).click();
  await page.getByRole("button", { name: "取消等待" }).click();
  await page.evaluate(() => (window as unknown as { finish: () => Promise<void> }).finish());
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { released: boolean }).released))
    .toBe(true);
  await expect(page.getByRole("button", { name: "开始录音" })).toBeVisible();
  await expect(page.getByLabel("录音回听")).toHaveCount(0);
});

test("达到时长上限会停止，离开录音页也释放麦克风", async ({ page }) => {
  await page.addInitScript(() => {
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const media = await original(constraints);
      (window as unknown as { recordingStream: MediaStream }).recordingStream = media;
      return media;
    };
  });
  await page.clock.install();
  await page.goto("/dev/audio");
  await page.getByRole("button", { name: "开始录音" }).click();
  await expect(page.getByRole("button", { name: "停止录音" })).toBeVisible();
  await page.clock.fastForward(181_000);
  await expect(page.getByText("已达到 3 分钟，录音自动停止。请回听并下载备份。")).toBeVisible();
  const ended = () =>
    page.evaluate(() =>
      (window as unknown as { recordingStream: MediaStream }).recordingStream
        .getTracks()
        .every((track) => track.readyState === "ended"),
    );
  await expect.poll(ended).toBe(true);
  await expect(page.getByRole("button", { name: /^(开始录音|重新录制)$/ })).toBeVisible();
  await page.getByRole("button", { name: /^(开始录音|重新录制)$/ }).click();
  await expect(page.getByRole("button", { name: "停止录音" })).toBeVisible();
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("link", { name: "返回连接检查" }).click();
  await expect(page).toHaveURL(/\/dev\/health$/);
  await expect.poll(ended).toBe(true);
});
