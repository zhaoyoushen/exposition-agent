import { defineConfig, devices } from "@playwright/test";
import base, { e2ePorts } from "./playwright.config";

const shellOrigin = `http://127.0.0.1:${e2ePorts.shell}`;

/**
 * EA-21 上手引导的浏览器测试和截图（tests/onboarding.spec.ts）：和 playwright.ea08.config.ts 一样只启动
 * Next.js 开发服务器，`/api/v1` 和 `/auth/v1` 在浏览器里拦截成替身；IndexedDB 是浏览器真实的。
 *
 *   npx playwright test -c playwright.onboarding.config.ts
 *   SCREENSHOTS=1 … --project=android-pixel   # 截图写到 docs/ux/screenshots/ea-21-onboarding/
 *
 * 三个项目（都是引擎加设备参数的模拟，不等于真机）：
 * - android-pixel：Chromium + Pixel 7，**假麦克风**（`--use-fake-device-for-media-stream` 会持续发出
 *   提示音），权限框自动允许。试录“能用”的那条路在这里是真的 getUserMedia 加真的 AudioContext；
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
      grepInvert: /@denied/,
      use: {
        ...devices["Pixel 7"],
        channel: process.env.E2E_CHROMIUM_CHANNEL || undefined,
        launchOptions: {
          args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
        },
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
    { name: "webkit-iphone", grepInvert: /@denied/, use: { ...devices["iPhone 13"] } },
  ],
  webServer: [
    {
      command: `npm run dev -- --port ${e2ePorts.shell}`,
      env: {
        BACKEND_ORIGIN: "http://127.0.0.1:9",
        NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54399",
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "shell-test-publishable-key",
      },
      url: shellOrigin,
      timeout: 120_000,
      reuseExistingServer: false,
    },
  ],
});
