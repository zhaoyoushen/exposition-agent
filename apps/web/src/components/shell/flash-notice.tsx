"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { takeFlashNotice, type FlashNotice as Notice } from "@/lib/flash-notice";
import { cx, focusRing } from "../ui/cx";
import { FloatingToast } from "../ui/floating-toast";
import { InfoIcon } from "../ui/icons";

/**
 * 显示上一页留下的一次性提示条：墨色、信息图形（不用成功的勾），默认 4 秒消失（states.md 15-09）。
 * 放在带底部导航的页面骨架里，所有标签页都能接住。
 *
 * ``sticky`` 的提示条用常驻的 FloatingToast（PR #46），不自动消失，右侧“知道了”关闭（拆分成功，states.md §3.1 23-14）；
 * 带 ``action`` 时右侧是一个链接（确认客户资料成功后的“查看”，states.md §3 10-05）。
 */
export function FlashNotice() {
  const [notice, setNotice] = useState<Notice | null>(null);
  useEffect(() => {
    // 提示条只在浏览器里、导航完成后取出，服务端渲染时没有。取出即清空，所以开发模式
    // StrictMode 第二次执行 effect 时拿到的是 null，不能用它覆盖第一次取到的内容。
    const pending = takeFlashNotice();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (pending) setNotice(pending);
  }, []);
  useEffect(() => {
    if (!notice || notice.sticky) return;
    const timer = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  if (!notice) return null;
  // 不自动消失的提示（拆分成功，23-14）：用 PR #46 的常驻浮动提示条，右侧“知道了”。
  if (notice.sticky)
    return (
      <FloatingToast
        text={notice.text}
        stays
        action={{ label: "知道了", onClick: () => setNotice(null) }}
      />
    );
  const actionClass = cx(
    "-my-1 inline-flex min-h-11 shrink-0 items-center rounded-sm px-2 font-semibold text-white underline",
    focusRing,
  );
  return (
    <div
      role="status"
      className="m-0 mb-3 flex items-start gap-2 rounded-md bg-ink px-4 py-3 text-meta text-white"
    >
      <span className="mt-0.5 shrink-0">
        <InfoIcon />
      </span>
      <p className="m-0 min-w-0 flex-1">{notice.text}</p>
      {notice.action ? (
        <Link href={notice.action.href} className={actionClass}>
          {notice.action.label}
        </Link>
      ) : null}
    </div>
  );
}
