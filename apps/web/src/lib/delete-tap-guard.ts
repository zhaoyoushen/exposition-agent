/**
 * 删除客户后多按的几下不能点开别的客户（EA-19 U2，PO / QA EA-QA-20）。
 *
 * 用户在删除确认面板的主按钮上连点：第一下删除并回到列表（列表从顶部开始），后面几下落在列表的
 * 卡片上。按时钟算的固定窗口不够（DELETE 慢、手指慢、CPU 慢时都会漏），所以按用户的点按来算
 * “安静期”：
 *
 * - 用户确认删除（第一次点主按钮）时开始；
 * - 之后文档上的每次 pointerdown（捕获阶段）都记下来；
 * - 期间列表上由指针触发的点击（卡片、空状态里的“去记录”这类按钮）被吞掉，直到离最后一次按下
 *   已过 400 毫秒；每次新的按下都重新计 400 毫秒；
 * - 一旦有 400 毫秒没有按下，保护就彻底结束，之后的点按照常。
 * - 键盘激活（在卡片上按 Enter）不拦：那不是多按的手指。
 *
 * 只放在内存里（模块变量）：从详情页到列表是应用内导航，两边是同一份模块。列表只在“从删除回来”
 * 时才问这里（``deleteTapGuardBlocks``），别的页面不受影响。
 */

/** 离最后一次按下多久算“停手了”。 */
export const DELETE_TAP_QUIET_MS = 400;

let active = false;
let lastPointerDown = 0;

function stop(): void {
  active = false;
  document.removeEventListener("pointerdown", onPointerDown, true);
}

function onPointerDown(): void {
  const now = performance.now();
  // 已经安静了 400 毫秒：这一下是有意的新点按，保护到此结束，不再计入。
  if (now - lastPointerDown >= DELETE_TAP_QUIET_MS) {
    stop();
    return;
  }
  lastPointerDown = now;
}

/** 用户确认删除时调用（删除面板的主按钮）。这一下的按下已经发生，从现在开始计。 */
export function startDeleteTapGuard(): void {
  lastPointerDown = performance.now();
  if (active) return;
  active = true;
  document.addEventListener("pointerdown", onPointerDown, true);
}

/**
 * 这次点击要不要吞掉：保护还在（离最后一次按下不到 400 毫秒），而且是指针触发的点击
 * （``detail > 0`` 或带 ``pointerType``）。键盘激活的点击 ``detail`` 为 0、没有 pointerType，不拦。
 */
export function deleteTapGuardBlocks(event: MouseEvent): boolean {
  if (!active) return false;
  if (performance.now() - lastPointerDown >= DELETE_TAP_QUIET_MS) {
    stop();
    return false;
  }
  const pointerType = (event as PointerEvent).pointerType;
  return event.detail > 0 || Boolean(pointerType);
}

/** 只给测试用：回到初始状态。 */
export function resetDeleteTapGuard(): void {
  if (active) stop();
  lastPointerDown = 0;
}
