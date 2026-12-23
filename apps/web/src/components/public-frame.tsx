import Link from "next/link";
import type { ReactNode } from "react";

/**
 * 未登录页面的旧页眉页脚（介绍页、登录、注册……和 /join 的未登录状态共用）。
 * /join 不在 (public) 路由组里：它登录前后都要能显示，登录后的页面不能带公开页页眉
 * （会显得像被登出了，states.md §8.1），所以由 JoinPage 按状态决定要不要套这一层。
 * 样式迁移归 EA-20，届时一起删除 site-header、site-footer。
 */
export function PublicFrame({ children }: { children: ReactNode }) {
  return (
    <>
      <header className="site-header">
        <Link className="brand" href="/" aria-label="展会线索助手首页">
          <span className="brand-mark" aria-hidden="true">
            线
          </span>
          <span>展会线索助手</span>
        </Link>
        <span className="edition">早期预览</span>
      </header>
      {children}
      <footer className="site-footer">让交流留下线索，让跟进有所依据。</footer>
    </>
  );
}
