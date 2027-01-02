/**
 * Next.js 在每个路由上、React 接管页面之前同步执行这个文件（node_modules/next/dist/docs 的
 * instrumentation-client）。.NET 类比：像 Program.cs 里最先注册的中间件，区别是它跑在浏览器里，
 * 每次整页加载跑一次，应用内跳转不再跑。
 *
 * 必须同步：认证客户端和各页面都在这之后才读地址（EA-SEC-06）。
 */
import { listenBeforeRouter } from "@/components/ui/use-stay-on-back";
import { stripAddressCredentials } from "@/lib/address-credentials";

stripAddressCredentials();
// 也要在 Next 开始监听后退之前（EA-DEVICE-06）。
listenBeforeRouter();
