"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Button } from "./button";
import { cx } from "./cx";
import { useStayOnBack } from "./use-stay-on-back";

export type SheetProps = {
  /** 是否打开。受控组件：打开/关闭的状态由调用方持有。 */
  open: boolean;
  /** 用户要求关闭时调用（Esc、点遮罩、点“关闭”按钮）。调用方把 open 改成 false 才真正关闭。 */
  onClose: () => void;
  /** 面板标题，同时作为对话框的可访问名称（aria-labelledby）。 */
  title: ReactNode;
  /** 说明文字，下方自带 16px 间距与按钮分开；同时作为对话框的可访问描述（aria-describedby）。 */
  description?: ReactNode;
  /**
   * 操作按钮区。顺序约定：主操作在最上（Button size="lg"，56px），危险动作在主操作下方，
   * 取消/次操作在最下（48px）。
   */
  children: ReactNode;
  /** “关闭”按钮文字，默认“关闭”。 */
  closeLabel?: string;
  /**
   * 面板里的主操作正在进行（tokens.md 第 6 节加载规则）：面板内其他按钮全部不可用（含“关闭”），
   * Esc 和点遮罩都不关闭。正在加载的那个按钮保持原色（Button 的 loading），只是点不动。
   * 这样请求完成前面板一定还开着，不会出现“关掉之后结果面板又突然弹出来”。
   *
   * 不用原生 disabled（EA-20 第 15 条，PO 2026-12-22）：disabled 会把焦点从正在加载的按钮上拿走，
   * 键盘用户操作失败后焦点落在面板本身、找不到刚才的按钮。改为 aria-disabled + 在面板上拦截点击，
   * 焦点留在原来的按钮上，失败后仍在主按钮上。
   */
  busy?: boolean;
  /**
   * 不放右上“关闭”（数据去向说明 21-12、写入失败 08-05）：只能用面板里的按钮离开。
   * Esc 和点遮罩仍调用 onClose，由调用方决定它们等于哪个按钮。
   */
  hideClose?: boolean;
  /**
   * 阻断型面板（`alertdialog`，例如 08-05 写入失败）：读屏立即朗读；开着时浏览器后退也不离开这一页
   * （`useStayOnBack`），因为离开就会丢掉还没存下的内容。
   */
  alert?: boolean;
  /**
   * 打开时（以及值从 false 变成 true 时）把焦点放在标题上，而不是“关闭”或第一个按钮
   * （“这条记录已经被拆分了”，Designer 2026-12-24）。拆分面板换成这段内容时面板一直开着，
   * 所以也要在值变化时移焦点。标题带 tabIndex=-1，只能用代码聚焦，不进 Tab 顺序。
   */
  focusTitle?: boolean;
  className?: string;
};

/**
 * 底部面板：多位客户提示、同步详情、退出拦截、邀请链接等（visual-direction §2.4）。
 *
 * 基于原生 `<dialog>` + `showModal()`，而不是自己写遮罩和焦点陷阱：
 * - 浏览器负责把焦点移进面板、让背后页面不可交互（inert）、关闭后把焦点还给触发按钮；
 * - Esc 触发 `cancel` 事件，我们拦下来交给 onClose，让 React 状态保持唯一的真实来源。
 * .NET 类比：像 WPF 的 ShowDialog()，模态和焦点由平台管理；区别是这里的“开关”仍由 React 的
 * open 属性驱动，组件只在 effect 里把属性同步到 DOM（showModal/close 是命令式 API）。
 *
 * 浏览器强行关闭：Chromium 连按几次 Esc 或安卓返回键（中间没有点按）后，不再给可以拦下的 cancel，
 * 直接关掉对话框，只有 close 事件。这时只要调用方还要它开着（`open` 仍是 true），就马上重新打开，
 * 否则页面上没有面板、背后又锁着，还没存下的录音就拿不回来了（M1 item 184）。
 *
 * 失败语义：不支持 showModal 的旧浏览器（iOS 15.4 之前）会退化成内联显示，没有模态遮罩。
 * 外观已由 Designer 确认：顶部圆角 lg、抓手条、遮罩 ink/45、最高 85dvh；不做滑入动画。
 */
export function Sheet({
  open,
  onClose,
  title,
  description,
  children,
  closeLabel = "关闭",
  busy = false,
  hideClose = false,
  alert = false,
  focusTitle = false,
  className,
}: SheetProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const descriptionId = useId();

  // 被浏览器强行关掉的次数：加一让下面的 effect 再跑一次，open 仍是 true 就重新打开。
  const [forcedCloses, setForcedCloses] = useState(0);
  useStayOnBack(open && alert);

  // 把受控的 open 同步到原生对话框。open 已经一致时不重复调用，否则 showModal 会抛 InvalidStateError。
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
      // 打开后焦点明确放在“关闭”上（tokens.md §6 Sheet 的焦点）。不能交给浏览器的默认规则：
      // 内容超出时（横屏矮视口）可滚动的内容区本身也算“可聚焦”，Chromium 会把焦点给它，
      // 显示一个黑色的默认焦点框（EA-20 视觉验收，640×360、740×360）。
      // 没有“关闭”（hideClose）时放在面板里的第一个按钮上。
      if (focusTitle) titleRef.current?.focus();
      else if (closeRef.current) closeRef.current.focus();
      else bodyRef.current?.querySelector<HTMLElement>("button")?.focus();
    } else if (!open && dialog.open) {
      dialog.close();
    }
    // focusTitle 的变化由下面的 effect 处理；这里只在打开、关闭、被强行关掉时运行。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, forcedCloses]);

  // 面板开着、内容换成要聚焦标题的那一种（focusTitle 从 false 变成 true）。
  useEffect(() => {
    if (open && focusTitle) titleRef.current?.focus();
  }, [open, focusTitle]);

  // busy 时给面板里其他按钮加 aria-disabled（读屏读“不可用”，外观见 Button 的 in-data-sheet-busy），
  // 结束后只去掉这里加上的那些，不碰页面自己设置的 aria-disabled。
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const body = bodyRef.current;
    if (!body || !busy) return;
    const marked = [
      ...body.querySelectorAll<HTMLElement>("button, input, textarea, select"),
    ].filter((el) => !el.hasAttribute("aria-disabled") && !el.hasAttribute("aria-busy"));
    for (const el of marked) el.setAttribute("aria-disabled", "true");
    return () => {
      for (const el of marked) el.removeAttribute("aria-disabled");
    };
  }, [busy]);

  // 打开期间锁住背景滚动（QA：原生 dialog 打开后，在遮罩上滚轮仍会滚动背后的页面）。
  useEffect(() => {
    if (!open) return;
    return lockDocumentScroll();
  }, [open]);

  return (
    <dialog
      ref={ref}
      role={alert ? "alertdialog" : undefined}
      aria-labelledby={titleId}
      aria-describedby={description ? descriptionId : undefined}
      // Esc：阻止浏览器自行关闭，改为通知调用方，保证 DOM 状态和 React 状态不分叉。
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      // 面板被其他方式关闭（例如内部 <form method="dialog"> 提交）时也通知调用方；
      // 我们自己在 effect 里 close() 时 open 已是 false，不会重复通知。
      // 调用方同意关闭时 open 随这次更新变成 false，面板不会再打开；busy 时和 Esc 一样不通知。
      onClose={() => {
        if (!open) return;
        if (!busy) onClose();
        setForcedCloses((count) => count + 1);
      }}
      // 点击遮罩：showModal 打开时，点在 ::backdrop 上的事件 target 是 dialog 本身。
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
      className={cx(
        // dialog 本身不是可操作控件，不画焦点框（面板里的按钮仍各自有焦点环）。
        "m-0 mt-auto w-full max-w-none bg-transparent p-0 text-ink focus:outline-none",
        "backdrop:bg-ink/45 md:mx-auto md:max-w-lg",
        className,
      )}
    >
      {/* 内层容器承载内容：点在这里不会命中上面的遮罩判断。 */}
      {/*
       * busy 时在捕获阶段拦下面板里的所有点击（含键盘回车、空格触发的 click），一次管住全部按钮，
       * 不必每个页面各写一遍；输入框的键入也拦下。data-sheet-busy 让按钮显示成不可用的样子。
       * scroll-py-2：键盘聚焦到滚动区边上的按钮时，浏览器把按钮滚到离边缘 8px 处，
       * 焦点环（3px 线 + 3px 外偏移）不会被滚动区切掉（横屏矮视口，tokens.md §6 BackBar 一行，EA-20 第 16 条）。
       */}
      {/* tabIndex=-1：可滚动的内容区不进 Tab 顺序，也不当成打开时的焦点目标；它不是可操作的控件，不画焦点框。 */}
      <div
        ref={bodyRef}
        data-sheet-body=""
        tabIndex={-1}
        data-sheet-busy={busy || undefined}
        aria-busy={busy || undefined}
        onClickCapture={(event) => {
          if (!busy) return;
          event.preventDefault();
          event.stopPropagation();
        }}
        onBeforeInputCapture={(event) => {
          if (busy) event.preventDefault();
        }}
        className="m-0 max-h-[85dvh] min-w-0 scroll-py-2 overflow-y-auto focus:outline-none overscroll-contain rounded-t-lg border-0 bg-surface px-4.5 pt-2.5 pb-[calc(env(safe-area-inset-bottom)+1.5rem)]"
      >
        <div aria-hidden="true" className="mx-auto mb-3.5 h-1.5 w-10 rounded-full bg-line" />
        <div className="mb-2 flex items-start justify-between gap-2">
          {/* 长且不断行的名字或邮箱也要折行，保证“关闭”始终在屏幕内。 */}
          <h2
            ref={titleRef}
            id={titleId}
            tabIndex={focusTitle ? -1 : undefined}
            className="m-0 min-w-0 flex-1 pt-2.5 text-title font-bold [overflow-wrap:anywhere] focus:outline-none"
          >
            {title}
          </h2>
          {hideClose ? null : (
            <Button ref={closeRef} variant="ghost" onClick={onClose} className="-mr-2 shrink-0">
              {closeLabel}
            </Button>
          )}
        </div>
        {description ? (
          <div
            id={descriptionId}
            className="mb-4 min-w-0 text-body text-ink-2 [overflow-wrap:anywhere]"
          >
            {description}
          </div>
        ) : null}
        {/* 说明和内容区与标题一样任意位置折行：长且不断行的名字或邮箱不会被裁掉。 */}
        <div className="min-w-0 text-body text-ink-2 [overflow-wrap:anywhere]">{children}</div>
      </div>
    </dialog>
  );
}

/**
 * 锁住页面滚动，返回解锁函数。
 *
 * - 用 `overflow: hidden` 而不是常见的 `position: fixed` + top 偏移：前者不改变滚动位置，
 *   关闭后不需要恢复 scrollY，也不会让页面跳回顶部；iOS Safari 16 起也遵守 html 上的 overflow。
 * - 桌面浏览器去掉滚动条会让页面变宽、内容横移。支持 `scrollbar-gutter` 的浏览器保留滚动条槽位；
 *   不支持的（Safari）按滚动条实际宽度补 padding-right，叠加滚动条时宽度为 0，不补。
 * - 解锁时把这几个内联样式恢复成锁定前的值，不影响页面自己设置的样式。
 * - 按引用计数（Designer 验收 a75ec9e）：两个面板叠在一起（例如拆分进行中按后退又打开离开面板）、
 *   按任意顺序或同时关闭，都是最后一个关闭时才恢复；原来每个面板各存一份“锁定前”的样式，
 *   后关的那个会把 overflow:hidden 恢复回去，页面再也滚不动。
 */
/** 同时打开的面板数和锁定前的样式。按引用计数：第一个面板加锁，最后一个关闭时才恢复。 */
let lockCount = 0;
let saved: { overflow: string; scrollbarGutter: string; paddingRight: string } | null = null;

function lockDocumentScroll(): () => void {
  const root = document.documentElement;
  if (lockCount === 0) {
    saved = {
      overflow: root.style.overflow,
      scrollbarGutter: root.style.scrollbarGutter,
      paddingRight: root.style.paddingRight,
    };
    const scrollbarWidth = window.innerWidth - root.clientWidth;
    // 只有原本就有占位滚动条时才需要补偿；内容不满一屏时什么都不加，否则反而会多出一条空槽位。
    if (scrollbarWidth > 0) {
      if (typeof CSS !== "undefined" && CSS.supports?.("scrollbar-gutter", "stable")) {
        root.style.scrollbarGutter = "stable";
      } else {
        root.style.paddingRight = `${scrollbarWidth}px`;
      }
    }
    root.style.overflow = "hidden";
  }
  lockCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    lockCount -= 1;
    if (lockCount > 0 || !saved) return;
    root.style.overflow = saved.overflow;
    root.style.scrollbarGutter = saved.scrollbarGutter;
    root.style.paddingRight = saved.paddingRight;
    saved = null;
  };
}
