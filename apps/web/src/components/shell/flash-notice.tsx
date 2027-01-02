"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import {
  onClearFlashNotice,
  onFlashNotice,
  takeFlashNotice,
  type FlashNotice as Notice,
} from "@/lib/flash-notice";
import { FloatingToast } from "../ui/floating-toast";

/**
 * 显示上一页留下的一次性提示条（例如 /join 点“不加入”后回到首页的 15-09、删除客户后回到列表的
 * “已删除 X”）：浮动提示条，信息图形（EA-20 C17 起改用 FloatingToast，不再占文档流）。
 * 放在带底部导航的页面骨架里，所有标签页都能接住；`showFlashNotice` 设的在这一页马上显示。
 *
 * - 默认 4 秒消失；带 ``action`` 时右侧一个按钮跳到那个地址（确认客户资料成功后的“查看”，10-05）；
 * - ``sticky``：常驻，右侧“知道了”关闭（拆分成功，states.md §3.1 23-14）。
 */
export function FlashNotice() {
  const router = useRouter();
  const [notice, setNotice] = useState<Notice | null>(null);
  useEffect(() => {
    // 提示条只在浏览器里、导航完成后取出，服务端渲染时没有。取出即清空，所以开发模式
    // StrictMode 第二次执行 effect 时拿到的是 null，不能用它覆盖第一次取到的内容。
    const show = () => {
      const pending = takeFlashNotice();
      if (pending) setNotice(pending);
    };
    show();
    return onFlashNotice(show);
  }, []);
  useEffect(
    () => onClearFlashNotice((key) => setNotice((shown) => (shown?.key === key ? null : shown))),
    [],
  );
  const hide = () => setNotice(null);
  if (notice?.sticky)
    return <FloatingToast text={notice.text} stays action={{ label: "知道了", onClick: hide }} />;
  const link = notice?.action;
  return (
    <FloatingToast
      text={notice?.text ?? null}
      onHide={hide}
      action={link ? { label: link.label, onClick: () => router.push(link.href) } : undefined}
    />
  );
}
