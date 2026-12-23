import type { Metadata, Viewport } from "next";
import "./globals.css";
import { AuthProvider } from "@/components/auth-provider";
import { SignupRouteGuard } from "@/components/signup-route-guard";
import { barlow, barlowSemiCondensed } from "./fonts";

export const metadata: Metadata = {
  // 各页面的 metadata.title 或 useDocumentTitle 生成“页面 · 展会线索助手”（EA-20 第 5 条）。
  title: { default: "展会线索助手", template: "%s · 展会线索助手" },
  description: "把每一次展会交流，整理成下一步行动。",
};

/**
 * viewport-fit=cover：让页面延伸到 iPhone 的刘海和 Home 指示条区域，
 * 这样 env(safe-area-inset-*) 才有非 0 的值，底部导航和操作栏才能据此留出位置（EA-16）。
 * 其他设备上这些值是 0，不受影响。
 */
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

/**
 * 根布局（三层布局的第一层，visual-direction §4.3）：只放 <html>、<body>、字体变量和登录状态。
 * 页眉页脚不在这里：未登录页面的旧页眉页脚在 app/(public)/layout.tsx，
 * 已登录外壳（顶部条、底部导航）在 app/(app)/ 下，两者互不出现在对方的页面上。
 * 不加载外部字体：Barlow 自托管（fonts.ts），离线构建也不会因字体下载失败。
 */
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="zh-CN" className={`${barlow.variable} ${barlowSemiCondensed.variable}`}>
      <body>
        {/* 路由变化时、新页面绘制之前清掉内存里的注册信息（S8，第 26 条）。 */}
        <SignupRouteGuard />
        <AuthProvider>{children}</AuthProvider>
      </body>
    </html>
  );
}
