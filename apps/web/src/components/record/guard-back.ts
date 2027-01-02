import { getUnsaved, subscribeUnsaved } from "@/lib/local-queue/unsaved-capture";
import { stayOnBack } from "../ui/use-stay-on-back";

/**
 * 已经留住了后退：从有第一份起，到一份都没有为止只留一次。一份接一份时中间不放开，否则刚退掉多放的
 * 那条历史记录又要再放，两步会撞在一起。放在模块里而不是组件里：后退可能经过外壳之外的页面
 * （例如 /join），那时外壳里的组件会卸载，仍然要能走回来。
 */
let guarding = false;

/**
 * 有没存进手机的内容时留住后退，直到一份都没有；已经留住了就什么都不做。
 *
 * 两处调用：外壳显示那一份时，和打字屏把没存成的字交出去时（`TypingScreen`）。后一处必须在打字屏放开
 * 自己那一处**之前**同步调用：中间断开的话，退掉旧的那条和再放新的一条会撞在一起（EA-DEVICE-06）。
 */
export function guardBack(): void {
  if (guarding || !getUnsaved().length) return;
  guarding = true;
  const release = stayOnBack();
  const unsubscribe = subscribeUnsaved(() => {
    if (getUnsaved().length) return;
    unsubscribe();
    guarding = false;
    release();
  });
}
