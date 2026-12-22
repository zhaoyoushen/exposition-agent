import localFont from "next/font/local";

/*
 * 自托管 Barlow（SIL OFL 1.1，许可证见同目录 fonts/OFL.txt）。
 * - 字重清单只维护在这一处。只放产品用到的字重、只放拉丁子集：
 *   Barlow 400（正文）/600（按钮、标签）/700（标题、客户名）+ Barlow Semi Condensed 700（计时、计数），
 *   共 4 个 woff2，91,000 字节（约 89 KB）。字重已由 Designer 确认（EA-UX-02）；以后增删文件时同步改这里和 OFL 声明。
 * - 构建和运行都不访问外网；中文继续用系统黑体，不下载中文字体。
 * - unicode-range 限定拉丁字符：纯中文页面不会触发下载这几个文件。
 * - preload：EA-16 起已登录外壳用 Barlow 显示正文和按钮，Barlow 三个字重预加载，避免首屏数字和拉丁字母闪一下换字体；
 *   Semi Condensed 只用于计数和计时（EA-17 起才大量出现），不预加载。
 * - next/font 在编译期静态分析参数，所以选项里只能写字面量（不能用常量拼接字符串），范围只好写两遍。
 * - variable 只声明 CSS 变量，不直接改字体；globals.css 的 @theme inline 把它接到 font-sans / font-num。
 */
export const barlow = localFont({
  src: [
    { path: "./fonts/barlow-latin-400-normal.woff2", weight: "400", style: "normal" },
    { path: "./fonts/barlow-latin-600-normal.woff2", weight: "600", style: "normal" },
    { path: "./fonts/barlow-latin-700-normal.woff2", weight: "700", style: "normal" },
  ],
  variable: "--font-barlow",
  display: "swap",
  preload: true,
  declarations: [
    {
      prop: "unicode-range",
      value:
        "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD",
    },
  ],
});

export const barlowSemiCondensed = localFont({
  src: [
    {
      path: "./fonts/barlow-semi-condensed-latin-700-normal.woff2",
      weight: "700",
      style: "normal",
    },
  ],
  variable: "--font-barlow-semi-condensed",
  display: "swap",
  preload: false,
  declarations: [
    {
      prop: "unicode-range",
      value:
        "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD",
    },
  ],
});
