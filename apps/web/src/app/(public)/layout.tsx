import Link from "next/link";

/**
 * 未登录路由组（三层布局的第二层）：介绍页、登录、注册、找回密码、邮件回调和开发页。
 * 旧的页眉页脚只留在这里；这些页面的样式迁移归 EA-20，届时一起删除 site-header、site-footer。
 * 路由组名 (public) 不出现在网址里。
 */
export default function PublicLayout({ children }: Readonly<{ children: React.ReactNode }>) {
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
