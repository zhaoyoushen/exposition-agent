import { defineConfig, devices } from "@playwright/test";
import shell from "./playwright.shell.config";

/**
 * 核对页的浏览器后退（D-01，QA EA-QA-23）：和 playwright.shell.config.ts 一样只启动 Next.js 开发服务器、
 * 后端是浏览器里的替身；Chromium（本机 Edge）和 WebKit（iPhone 13）各跑一遍，因为两者处理
 * 同一文档内的后退（popstate）有差别。two-step-confirm.spec.ts（两步确认被拒绝后用上存好的那一份，
 * 打开 v2 前必须修好的第 1 条）也放在这里，同样两种浏览器各跑一遍；
 * external-apps.spec.ts（测试不打开本机程序的拦截）也一样，它在 WebKit 里也要成立。
 *
 *   npx playwright test -c playwright.back.config.ts
 *   PLAYWRIGHT_BROWSERS_PATH=<含 webkit 的目录> …   # 本机下载不了 WebKit 时指向已有的浏览器
 */
export default defineConfig({
  ...shell,
  testMatch: ["external-apps.spec.ts", "leave-back.spec.ts", "two-step-confirm.spec.ts"],
  projects: [
    { name: "edge", use: { ...devices["Desktop Edge"], channel: "msedge" } },
    { name: "webkit-iphone", use: { ...devices["iPhone 13"] } },
  ],
});
