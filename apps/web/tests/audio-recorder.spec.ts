import { expect, test } from "@playwright/test";

// 浏览器提供合成音频设备；设备检查录音结束即丢弃，不代表物理麦克风验收。
test.use({
  launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] },
});

test("开发设备页真实浏览器录音后立即丢弃，不提供回听下载", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/dev/audio");
  const panel = page.getByRole("region", { name: "本地录音" });
  await panel.getByRole("button", { name: "开始录音" }).click();
  await expect(panel.getByRole("status")).toContainText("正在录音 00:01");
  await panel.getByRole("button", { name: "停止录音" }).click();
  await expect(panel.getByText("设备检查完成，录音已丢弃，没有上传或保存。")).toBeVisible();
  await expect(panel.getByLabel("录音回听")).toHaveCount(0);
  await expect(panel.getByRole("link", { name: "下载录音备份" })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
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
  const ended = () =>
    page.evaluate(() =>
      (window as unknown as { recordingStream: MediaStream }).recordingStream
        .getTracks()
        .every((track) => track.readyState === "ended"),
    );
  await expect.poll(ended).toBe(true);
  await expect(page.getByRole("button", { name: "开始录音" })).toBeVisible();
  await page.getByRole("button", { name: "开始录音" }).click();
  await expect(page.getByRole("button", { name: "停止录音" })).toBeVisible();
  await page.getByRole("link", { name: "返回连接检查" }).click();
  await expect(page).toHaveURL(/\/dev\/health$/);
  await expect.poll(ended).toBe(true);
});
