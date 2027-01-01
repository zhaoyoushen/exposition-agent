"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { ActionBar } from "./action-bar";
import { Banner } from "./banner";
import { Button } from "./button";
import { useDoubleTapGuard } from "./use-double-tap-guard";

export type Refused = {
  /** 内容还在哪、登录后要不要重做（每页一句，Designer login-refused.md）。 */
  body: string;
  /** 刚才的提交停在“没能确认是否成功”：正文前面多一句。 */
  unknown: boolean;
  onLogin: () => void;
};

/**
 * 要传服务器的页面的底部操作栏（EA-M1A-04）。平常就是 `ActionBar`；登录被明确拒绝时（`refused`）整栏换成
 * 一条黄色横幅“登录已过期，请重新登录”和一个按钮“去登录”，原来的按钮和提交结果都不显示。
 *
 * 焦点：原来在被换掉的按钮上时移到“去登录”，不然会掉到页面开头；在输入框里时不动。
 */
export function SubmitBar({
  label,
  className,
  refused,
  children,
}: {
  label: string;
  className?: string;
  refused: Refused | null;
  children: ReactNode;
}) {
  const shown = refused !== null;
  const login = useRef<HTMLButtonElement>(null);
  // 有焦点的按钮被 React 拿掉时不发 blur，所以换掉的那一刻它仍是 true。
  const focusInside = useRef(false);
  const unlessDoubleTap = useDoubleTapGuard(shown);
  useEffect(() => {
    if (shown && focusInside.current) login.current?.focus();
  }, [shown]);
  return (
    <ActionBar label={label} className={className}>
      <div
        className="contents"
        onFocus={() => (focusInside.current = true)}
        onBlur={() => (focusInside.current = false)}
      >
        {refused ? (
          <>
            <Banner tone="warn" title="登录已过期，请重新登录">
              {refused.unknown ? "刚才的提交没能确认，登录后先看一下。" : ""}
              {refused.body}
            </Banner>
            <Button
              ref={login}
              size="lg"
              block
              onClick={(event) => unlessDoubleTap(event, refused.onLogin)}
            >
              去登录
            </Button>
          </>
        ) : (
          children
        )}
      </div>
    </ActionBar>
  );
}
