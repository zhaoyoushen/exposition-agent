import { defineConfig } from "@playwright/test";
import base, { backendOrigin, e2ePorts, webOrigin } from "./playwright.config";

/** 单独入口明确区分模型替身；不向正式后端增加任何启用假 AI 的环境开关。 */
export default defineConfig({
  ...base,
  testMatch: ["leads-workflow.spec.ts", "audio-auto-process.spec.ts"],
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
