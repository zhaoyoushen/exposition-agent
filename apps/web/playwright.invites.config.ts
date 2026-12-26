import { defineConfig, devices } from "@playwright/test";
import { randomUUID } from "node:crypto";
import base from "./playwright.config";

/**
 * 邀请流程（EA-03、EA-03b）和邮件验证码（EA-SEC-06，tests/auth-codes.spec.ts）的端到端测试：
 * tests/team-invites*.spec.ts，真实后端 + 本机 Supabase + Mailpit。
 *
 *   TEST_LOCAL_SUPABASE=1 npx playwright test -c playwright.invites.config.ts --project=edge
 *
 * 另外运行 tests/data-api-off.spec.ts（EA-SEC-03）：同一个栈上 Data API 关闭、登录不受影响，不打开页面。
 *
 * 三个浏览器项目（不加 --project 时三个都跑）：
 * - edge：桌面 Microsoft Edge（与 playwright.config.ts 相同，本机开发用）；
 * - webkit-iphone：WebKit + iPhone 13 设备参数（390×844、触屏、移动端 UA）；
 * - android-pixel：Playwright 自带的 Chromium + Pixel 7 设备参数（412×915、触屏、安卓 UA）。
 * CI 只跑后两个（.github/workflows/ci.yml 的 e2e-invites 任务）。这些都是引擎加设备参数的模拟，不等于真机。
 *
 * 前后端的启动方式和端口与 playwright.config.ts 相同（E2E_BACKEND_PORT / E2E_WEB_PORT 可改）。
 * 测试账号的邮箱带本次运行编号 E2E_RUN_ID，跑完由 tests/support/invites-teardown.ts 删除。
 */
// 配置文件在主进程和每个工作进程里都会加载；只在没有值时生成，工作进程继承主进程的值。
process.env.E2E_RUN_ID ||= randomUUID().slice(0, 6);

export default defineConfig({
  ...base,
  testMatch: ["team-invites*.spec.ts", "auth-codes.spec.ts", "data-api-off.spec.ts"],
  testIgnore: [],
  forbidOnly: !!process.env.CI,
  globalTeardown: "./tests/support/invites-teardown.ts",
  // 真实注册、邮件确认和 8 秒超时的用例比 M0 测试慢。
  timeout: 90_000,
  // CI 上失败时重跑一次，重跑后通过的标成 flaky；failOnFlakyTests 让 flaky 也算失败（架构师，EA-QA-14 P3），
  // 重跑只用来在报告里区分“一直失败”和“时好时坏”，不会把时好时坏的用例放过去。
  retries: process.env.CI ? 1 : 0,
  failOnFlakyTests: !!process.env.CI,
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  projects: [
    { name: "edge", use: { ...devices["Desktop Edge"], channel: "msedge" } },
    { name: "webkit-iphone", use: { ...devices["iPhone 13"] } },
    { name: "android-pixel", use: { ...devices["Pixel 7"] } },
  ],
});
