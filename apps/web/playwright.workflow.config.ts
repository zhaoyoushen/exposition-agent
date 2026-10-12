import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

/** 单独入口明确区分模型替身；不向正式后端增加任何启用假 AI 的环境开关。 */
export default defineConfig({
  ...base,
  testMatch: ["leads-workflow.spec.ts", "audio-auto-process.spec.ts"],
  testIgnore: [],
  webServer: [
    {
      command:
        "python -m uvicorn browser_leads_app:app --app-dir tests --host 127.0.0.1 --port 8100",
      cwd: "../../backend",
      url: "http://127.0.0.1:8100/api/v1/health",
      reuseExistingServer: false,
    },
    {
      command: "npm run dev -- --port 3100",
      env: { BACKEND_ORIGIN: "http://127.0.0.1:8100" },
      url: "http://127.0.0.1:3100",
      timeout: 120_000,
      reuseExistingServer: false,
    },
  ],
});
