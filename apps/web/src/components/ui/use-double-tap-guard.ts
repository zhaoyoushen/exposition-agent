import { useCallback, useEffect, useRef, type MouseEvent } from "react";

/** 新出现的按钮先不响应这么久（毫秒）。 */
export const DOUBLE_TAP_MS = 500;

/**
 * 防连点（Designer 2026-12-26）：新出现的按钮正好在刚才那个按钮的位置上，连点时第二下会落在它上面，改过的
 * 内容就丢了。`shown` 变成 true 后的 500 毫秒里点击不算数，样子不变；连点里的每一下都重新计时：
 * 慢慢点三下时，第三下可能已经过了 500 毫秒。
 *
 * 返回 `unlessDoubleTap(event, action)`：这一下算数才执行 `action`。用点击事件自己的 `timeStamp`
 * （和 `performance.now()` 同一个时钟），页面卡住时也不会算错。
 */
export function useDoubleTapGuard(shown: boolean) {
  const quietSince = useRef(0);
  useEffect(() => {
    if (shown) quietSince.current = performance.now();
  }, [shown]);
  return useCallback((event: MouseEvent, action: () => void) => {
    if (event.timeStamp - quietSince.current < DOUBLE_TAP_MS) quietSince.current = event.timeStamp;
    else action();
  }, []);
}
