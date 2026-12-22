// 恢复被 `next dev` 改写的两个受版本管理的文件（EA-16 QA：已经两次被误提交）。
//
// - next-env.d.ts：dev 模式把类型引用改成 ./.next/dev/types/...，build 模式是 ./.next/types/...，仓库保存 build 版本；
// - AGENTS.md：dev 会重写 nextjs-agent-rules 块（标题级别不同）。
// 做法：从当前提交（HEAD）恢复，只动这两个文件。由 Playwright 的 globalTeardown 在 e2e 跑完后自动调用，
// 也可以手动 `npm run restore-generated`。src/generated-files.test.ts 在单元测试里检查内容，误提交时 CI 失败。
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const GENERATED_FILES = ["AGENTS.md", "next-env.d.ts"];

export default function restoreGenerated() {
  const cwd = fileURLToPath(new URL("..", import.meta.url));
  try {
    execFileSync("git", ["restore", "--source=HEAD", "--", ...GENERATED_FILES], {
      cwd,
      stdio: "inherit",
    });
  } catch {
    // 没有 git（例如在镜像里）时不影响测试结果。
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) restoreGenerated();
