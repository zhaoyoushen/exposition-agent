"use client";

import { useEffect, useState } from "react";
import { takeFlashNotice } from "@/lib/flash-notice";
import { InfoIcon } from "../ui/icons";

/**
 * 显示上一页留下的一次性提示条：墨色、信息图形（不用成功的勾），4 秒消失（states.md 15-09）。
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
  useEffect(() => {
    if (!text) return;
    const timer = window.setTimeout(() => setText(null), 4000);
    return () => window.clearTimeout(timer);
  }, [text]);
  if (!text) return null;
  return (
    <p
      role="status"
      className="m-0 mb-3 flex items-start gap-2 rounded-md bg-ink px-4 py-3 text-meta text-white"
    >
      <span className="mt-0.5 shrink-0">
        <InfoIcon />
      </span>
      {text}
    </p>
  );
}
