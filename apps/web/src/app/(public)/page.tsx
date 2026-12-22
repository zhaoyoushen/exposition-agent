import Link from "next/link";
import { SignedOutOnly } from "@/components/signed-in-redirect";
import { buttonClassName } from "@/components/ui/button";

/**
 * 介绍页：只给未登录用户看（backlog EA-16）。已登录用户直接跳到记录首页，等待期间不显示介绍内容。
 * 页眉页脚仍是旧样式（属于未登录路由组，EA-20 迁移）；正文已改用令牌和工具类。
 */
export default function HomePage() {
  return (
    <main className="mx-auto w-full max-w-xl px-4 pt-10 pb-16 font-sans text-ink">
      <SignedOutOnly to="/record">
        <p className="m-0 mb-3 text-meta font-semibold text-booth-deep">为展会现场而做</p>
        <h1 className="m-0 text-name font-bold">
          记住每一次交流，
          <br />
          <span className="text-booth">接住每一个机会。</span>
        </h1>
        <p className="m-0 mt-4 leading-[1.65] text-ink-2">
          客户离开后，用语音或文字说下刚才聊过的内容。AI 整理成客户资料，由你核对确认，展后导出
          Excel。
        </p>
        <div className="mt-6 grid gap-3 sm:grid-cols-2">
          <Link href="/login" className={buttonClassName({ size: "lg", block: true })}>
            登录
          </Link>
          <Link
            href="/register"
            className={buttonClassName({ variant: "secondary", size: "lg", block: true })}
          >
            注册账号
          </Link>
        </div>
        {process.env.NODE_ENV === "development" && (
          <Link
            href="/dev/health"
            className={buttonClassName({ variant: "ghost", block: true, className: "mt-3" })}
          >
            打开开发联调页
          </Link>
        )}
        <ol aria-label="使用流程" className="m-0 mt-10 grid list-none gap-3 p-0">
          {[
            ["01", "留下交流", "语音或文字，记录刚才聊过的内容。"],
            ["02", "确认信息", "检查整理结果，补充重要的细节。"],
            ["03", "继续跟进", "跨天保留记录，展后统一导出。"],
          ].map(([number, title, description]) => (
            <li key={number} className="flex gap-3 rounded-lg bg-surface p-4">
              <span className="font-num text-title text-booth tabular-nums">{number}</span>
              <span>
                <span className="block font-bold">{title}</span>
                <span className="block text-meta text-muted">{description}</span>
              </span>
            </li>
          ))}
        </ol>
      </SignedOutOnly>
    </main>
  );
}
