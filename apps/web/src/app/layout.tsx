import type { Metadata } from "next";
import Link from "next/link";
import "./globals.css";
import { AuthProvider } from "@/components/auth-provider";
import { barlow, barlowSemiCondensed } from "./fonts";

export const metadata: Metadata = {
  title: "展会线索助手",
  description: "把每一次展会交流，整理成下一步行动。",
};

/**
 * 全站布局；不加载外部字体，离线构建也不会因字体下载失败。
 * <html> 上只挂自托管 Barlow 的 CSS 变量（EA-15），不改变现有页面字体；页面迁移时用 font-sans / font-num。
 */
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="zh-CN" className={`${barlow.variable} ${barlowSemiCondensed.variable}`}>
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
