"use client";

import { useEffect, useRef, useState } from "react";

/**
 * 返回一个函数：用户现在还在调用这个 hook 的那一页上吗？请求回来以后要自动换页面时先问它。
 *
 * 为什么需要：等结果的时候用户可能已经后退或点了别的链接（面板拦不住浏览器后退），正在别的页面打字或录音。
 * 这时再跳转会把那边关掉，字就没了（EA-DEVICE-07）。不在了就不跳转，4 秒的成功提示也
 * 不出；首页数字、列表这些照样更新。
 * 用户自己点的离开不用问。
 *
 * 两个条件缺一不可：
 * - 这一页还挂载着：离开又重新打开同一个地址时，地址一样，但旧请求不能带走新的那一页；
 * - 地址还是打开时的那个：后退时地址先变，页面过一会儿才卸载。
 *
 * .NET 类比：像 await 之后检查窗口是否已经关闭；不同的是这里请求不取消，服务器上照样生效。
 */
export function useStillHere(): () => boolean {
  const mounted = useRef(false);
  const path = useRef("");
  useEffect(() => {
    mounted.current = true;
    path.current = window.location.pathname;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [stillHere] = useState(
    () => () => mounted.current && window.location.pathname === path.current,
  );
  return stillHere;
}
