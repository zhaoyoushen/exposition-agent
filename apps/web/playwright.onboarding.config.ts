import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defineConfig, devices } from "@playwright/test";
import base, { e2ePorts } from "./playwright.config";

const shellOrigin = `http://127.0.0.1:${e2ePorts.shell}`;

/**
 * 假麦克风里放的声音：自己生成的 wav 文件（16 位单声道 48 kHz 的 440 Hz 正弦音），用 Chromium 的
 * `--use-file-for-fake-audio-capture` 送进假设备。每次 getUserMedia 文件都从头播放。
 * 不用 Chromium 默认的哔声：它每 500 毫秒才响约 0.1 秒，用例能不能过取决于哔声落在哪一刻（QA EA-QA-41 第 5 条）。
 * `sounds` 是有声音的时间段（秒），其余是静音。文件写在系统临时目录里，不进仓库。
 */
function wavFile(name: string, seconds: number, sounds: [number, number][]): string {
  const rate = 48_000;
  const total = Math.round(seconds * rate);
  const buffer = Buffer.alloc(44 + total * 2);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + total * 2, 4);
  buffer.write("WAVEfmt ", 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // 单声道
  buffer.writeUInt32LE(rate, 24);
  buffer.writeUInt32LE(rate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(total * 2, 40);
  for (let index = 0; index < total; index += 1) {
    const at = index / rate;
    const loud = sounds.some(([from, to]) => at >= from && at < to);
    const value = loud ? Math.round(Math.sin(2 * Math.PI * 440 * at) * 0.5 * 32767) : 0;
    buffer.writeInt16LE(value, 44 + index * 2);
  }
  const dir = path.join(tmpdir(), "ea21-onboarding-audio");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  writeFileSync(file, buffer);
  return file;
}

/** 持续的音：1 秒一段，循环播放（440 Hz 整一秒正好是整数个周期，接头处没有断点）。 */
const STEADY = wavFile("steady-440hz.wav", 1, [[0, 1]]);
/**
 * 只有一声 0.1 秒的短音，在第 5.1 秒，其余全是静音；不循环。应用每 250 毫秒读一次音量，
 * 这一声正好落在第 5.00 秒和第 5.25 秒两次读数之间（QA 量到改之前 20 次里漏 19 次）。
 */
const SHORT = wavFile("short-100ms-at-5100ms.wav", 12, [[5.1, 5.2]]);

const fakeMic = (file: string, ...more: string[]) => [
  "--use-fake-device-for-media-stream",
  `--use-file-for-fake-audio-capture=${file}`,
  ...more,
];

/**
 * 默认用 Next.js 开发服务器。`E2E_PROD=1` 时改成生产构建（`next build` 再 `next start`），
 * 和真实部署一样没有开发模式的额外开销：
 *
 *   $env:E2E_PROD='1'; npx playwright test -c playwright.onboarding.config.ts
 */
const production = process.env.E2E_PROD === "1";
const serve = production
  ? `npm run build && npm run start -- --port ${e2ePorts.shell}`
  : `npm run dev -- --port ${e2ePorts.shell}`;

/**
 * EA-21 上手引导的浏览器测试和截图（tests/onboarding.spec.ts）：和 playwright.ea08.config.ts 一样只启动
 * Next.js 服务器，`/api/v1` 和 `/auth/v1` 在浏览器里拦截成替身；IndexedDB 是浏览器真实的。
 *
 *   npx playwright test -c playwright.onboarding.config.ts
 *   E2E_PROD=1 …                               # 在生产构建上跑（见上面的 `production`）
 *   SCREENSHOTS=1 … --project=android-pixel   # 截图写到 docs/ux/screenshots/ea-21-onboarding/
 *
 * 四个项目（都是引擎加设备参数的模拟，不等于真机；都不打开电脑的真实麦克风）：
 * - android-pixel：Chromium + Pixel 7，**假麦克风**里放一段持续的 440 Hz 音，权限框自动允许。
 *   试录“能用”的那条路在这里是真的 getUserMedia 加真的 AudioContext；
 * - chromium-short-sound：同上，但假麦克风里只有第 5.1 秒的一声 0.1 秒短音。只跑带 @short 的用例：
 *   这一声落在两次读数之间，也要判成“能用”；
 * - chromium-mic-denied：同一个 Chromium，但不自动允许：无头浏览器里没人点权限框，getUserMedia 直接
 *   以 NotAllowedError 失败——“拒绝了麦克风”是浏览器真的拒绝，不是替身。只跑带 @denied 的用例；
 * - webkit-iphone：WebKit + iPhone 13。Playwright 的 WebKit **没有假麦克风**；Windows 上的版本连
 *   mediaDevices、MediaStream、Web Audio 都没有。所以要真的量到音量的用例在这里跳过，其余用例里麦克风
 *   是替身。这里验证的是页面在 WebKit 里的行为（什么时候出引导、标记、按钮、没有 Web Audio 时显示
 *   “量不了音量”），**不是** iOS Safari 的麦克风权限框和音量表——那两样要真机核对。
 */
export default defineConfig({
  ...base,
  testMatch: ["onboarding.spec.ts"],
  testIgnore: [],
  forbidOnly: !!process.env.CI,
  timeout: 60_000,
  use: { ...base.use, baseURL: shellOrigin },
  projects: [
    {
      name: "android-pixel",
      grepInvert: /@denied|@short/,
      use: {
        ...devices["Pixel 7"],
        channel: process.env.E2E_CHROMIUM_CHANNEL || undefined,
        launchOptions: { args: fakeMic(STEADY, "--use-fake-ui-for-media-stream") },
      },
    },
    {
      name: "chromium-short-sound",
      grep: /@short/,
      use: {
        ...devices["Pixel 7"],
        channel: process.env.E2E_CHROMIUM_CHANNEL || undefined,
        launchOptions: { args: fakeMic(`${SHORT}%noloop`, "--use-fake-ui-for-media-stream") },
      },
    },
    {
      name: "chromium-mic-denied",
      grep: /@denied/,
      use: {
        ...devices["Pixel 7"],
        channel: process.env.E2E_CHROMIUM_CHANNEL || undefined,
        launchOptions: { args: ["--use-fake-device-for-media-stream"] },
      },
    },
    { name: "webkit-iphone", grepInvert: /@denied|@short/, use: { ...devices["iPhone 13"] } },
  ],
  webServer: [
    {
      command: serve,
      env: {
        BACKEND_ORIGIN: "http://127.0.0.1:9",
        NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54399",
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "shell-test-publishable-key",
      },
      url: shellOrigin,
      timeout: production ? 300_000 : 120_000,
      reuseExistingServer: false,
    },
  ],
});
