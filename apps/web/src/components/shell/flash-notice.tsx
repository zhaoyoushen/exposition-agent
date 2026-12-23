"use client";

import { useEffect, useState } from "react";
import { takeFlashNotice } from "@/lib/flash-notice";
import { FloatingToast } from "../ui/floating-toast";

/**
 * 显示上一页留下的一次性提示条（例如 /join 点“不加入”后回到首页的 15-09、删除客户后回到列表的
 * “已删除 X”）：浮动提示条，信息图形，4 秒消失（EA-20 C17 起改用 FloatingToast，不再占文档流）。
 * 放在带底部导航的页面骨架里，所有标签页都能接住。
 */
export function FlashNotice() {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    // 提示条只在浏览器里、导航完成后取出，服务端渲染时没有。取出即清空，所以开发模式
    // StrictMode 第二次执行 effect 时拿到的是 null，不能用它覆盖第一次取到的文字。
    const pending = takeFlashNotice();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (pending) setText(pending);
  }, []);
  return <FloatingToast text={text} onHide={() => setText(null)} />;
}
