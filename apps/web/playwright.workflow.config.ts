import { defineConfig } from "@playwright/test";
import base, { backendOrigin, e2ePorts, webOrigin } from "./playwright.config";
import { requireIsolatedStackEnv } from "./tests/support/isolated-stack";

// 真实后端的测试只能用隔离测试栈：启动后端之前先检查（tests/support/isolated-stack.ts）。
// 没打开这组测试（TEST_LOCAL_SUPABASE 不是 1）时测试本来就跳过，不检查。
if (process.env.TEST_LOCAL_SUPABASE === "1") requireIsolatedStackEnv();

/** 单独入口明确区分模型替身；不向正式后端增加任何启用假 AI 的环境开关。 */
export default defineConfig({
  ...base,
  testMatch: ["leads-workflow.spec.ts", "audio-auto-process.spec.ts", "queue-nul.spec.ts"],
  testIgnore: [],
  forbidOnly: !!process.env.CI,
  webServer: [
    {
      command: `python -m uvicorn browser_leads_app:app --app-dir tests --host 127.0.0.1 --port ${e2ePorts.backend}`,
      cwd: "../../backend",
      url: `${backendOrigin}/api/v1/health`,
      reuseExistingServer: false,
    },
    {
      command: `npm run dev -- --port ${e2ePorts.web}`,
      env: { BACKEND_ORIGIN: backendOrigin },
      url: webOrigin,
      timeout: 120_000,
      reuseExistingServer: false,
    },
  ],
});
