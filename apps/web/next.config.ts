import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // 根目录还有 Supabase CLI 锁文件；明确前端根目录，避免框架猜错工作区。
  turbopack: { root: __dirname },
  // 开发模式的 Next.js 指示器默认在左下角，会盖住已登录外壳的底部导航（“记录”入口），
  // 手机上点不到、浏览器测试也点不到；四个角都和顶部条或底部栏重叠，所以关掉。编译和运行错误仍会弹出。
  devIndicators: false,
  // 默认情况下 next dev 发现有 AI 编程工具时会重写 AGENTS.md 里的一段说明；AGENTS.md 受版本管理，
  // 改写已经两次被误提交。关掉后 next dev 不再写这个文件（AGENTS.md 改为手写，不带 Next 的标记）。
  agentRules: false,
  // 模型用例总预算 75 秒；代理比浏览器的 90 秒预算稍短，避免默认代理提前断开。
  experimental: { proxyTimeout: 85000 },
  // 浏览器始终访问同源 /api/v1，Next.js 仅转发到 Python，不实现业务逻辑。
  // 这是服务端环境变量，未来的模型密钥也绝不能使用 NEXT_PUBLIC_ 前缀。
  async rewrites() {
    const origin = process.env.BACKEND_ORIGIN ?? "http://127.0.0.1:8000";
    return [{ source: "/api/v1/:path*", destination: `${origin}/api/v1/:path*` }];
  },
};

export default nextConfig;
