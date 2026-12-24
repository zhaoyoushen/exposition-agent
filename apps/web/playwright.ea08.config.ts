import { defineConfig, devices } from "@playwright/test";
import base, { e2ePorts } from "./playwright.config";

const shellOrigin = `http://127.0.0.1:${e2ePorts.shell}`;

/**
 * EA-08 / EA-07 / EA-17 的浏览器测试和截图（tests/ea08-*.spec.ts）：和 playwright.shell.config.ts 一样只启动
 * Next.js 开发服务器，`/api/v1` 和 `/auth/v1` 在浏览器里拦截成替身；手机本地队列用浏览器真实的 IndexedDB。
 *
 *   npx playwright test -c playwright.ea08.config.ts --project=android-pixel
 *   SHELL_SCREENSHOTS=1 …   # 把 360×640、390×844 的截图写到 docs/ux/screenshots/ea-08-review/
 *
 * 两个项目都是引擎加设备参数的模拟，不等于真机（技术提案 §12.2 的假设要真机核对）：
 * - webkit-iphone：WebKit + iPhone 13（WebKit 的 MediaRecorder 只给 mp4，录音按“停止时写入”）；
 * - android-pixel：Chromium + Pixel 7，假音频设备（录音按“每秒一块”）。
 */
export default defineConfig({
  ...base,
  testMatch: ["ea08-*.spec.ts"],
  testIgnore: [],
  forbidOnly: !!process.env.CI,
  timeout: 60_000,
  use: { ...base.use, baseURL: shellOrigin },
  projects: [
    { name: "webkit-iphone", use: { ...devices["iPhone 13"] } },
    {
      name: "android-pixel",
      use: {
        ...devices["Pixel 7"],
        // 本机下载不了 Playwright 自带的 Chromium 时，用已安装的 Edge（同样是 Chromium 内核）：
        // E2E_CHROMIUM_CHANNEL=msedge。CI 不设，用 Playwright 自带的。
        channel: process.env.E2E_CHROMIUM_CHANNEL || undefined,
        launchOptions: {
          args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
        },
      },
    },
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
