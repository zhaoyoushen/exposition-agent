import type { Metadata } from "next";
import Link from "next/link";
import "./globals.css";
import { AuthProvider } from "@/components/auth-provider";

export const metadata: Metadata = {
  title: "展会线索助手",
  description: "把每一次展会交流，整理成下一步行动。",
};

/** 全站布局；M0 不加载外部字体，离线构建也不会因字体下载失败。 */
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="zh-CN">
      <body>
        <header className="site-header">
          <Link className="brand" href="/" aria-label="展会线索助手首页">
            <span className="brand-mark" aria-hidden="true">
              线
            </span>
            <span>展会线索助手</span>
          </Link>
          <span className="edition">早期预览</span>
        </header>
        <AuthProvider>{children}</AuthProvider>
        <footer className="site-footer">让交流留下线索，让跟进有所依据。</footer>
      </body>
    </html>
  );
}
