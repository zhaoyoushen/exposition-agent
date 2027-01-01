import { defineConfig, devices } from "@playwright/test";
import base from "./playwright.config";

const port = process.env.E2E_PROD_PORT || "3102";
const origin = `http://127.0.0.1:${port}`;

/**
 * 对**生产构建**（next build + next start）运行的浏览器检查（tests/prod-*.spec.ts）。别的配置都用 next dev，
 * 压缩以后才有的问题它们看不见（EA-FIX-01：压缩工具把 hook 的默认参数内联，变成不停地重复读取）。
 * 后端是浏览器里的替身；构建时的地址指向没有服务的端口，漏拦的请求会失败，不会访问真实服务。
 *
 *   npx playwright test -c playwright.prod.config.ts
 *   E2E_PROD_SKIP_BUILD=1 …   # 已经用下面同样的环境变量构建过，直接启动
 */
export default defineConfig({
  ...base,
  testMatch: ["prod-*.spec.ts"],
  testIgnore: [],
  timeout: 120_000,
  use: { ...base.use, baseURL: origin },
  projects: [
    {
      name: "android-pixel",
      use: { ...devices["Pixel 7"], channel: process.env.E2E_CHROMIUM_CHANNEL || undefined },
    },
  ],
  webServer: [
    {
      command: `${process.env.E2E_PROD_SKIP_BUILD ? "" : "npm run build && "}npm run start -- --port ${port}`,
      env: {
        BACKEND_ORIGIN: "http://127.0.0.1:9",
        NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54399",
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "shell-test-publishable-key",
      },
      url: origin,
      timeout: 300_000,
      reuseExistingServer: false,
    },
  ],
});
