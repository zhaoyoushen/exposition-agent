/**
 * 上手引导的三个标记（EA-21；states.md §7，PO 2026-12-30）：都按账号记在**这台手机**上
 * （本地 meta 库，和“看过数据去向说明” `notice_seen:<账号>` 同一个做法），不进服务器。
 *
 * | 标记 | 什么时候记下 |
 * |---|---|
 * | 引导做过 `onboarding_done:<账号>` | 用第 2 步（试录）的按钮离开引导时：做完或跳过 |
 * | “填写发件人资料”已关闭 `tip_sender_closed:<账号>` | 点这张卡片的 ✕ |
 * | “邀请同事一起记”不再出现 `tip_invite_done:<账号>` | 点这张卡片的 ✕，或在这台手机上生成了邀请链接 |
 *
 * 为什么只记在手机上：PO 决定不为此加服务器字段。代价是换一台手机、或主动退出后再登录，
 * 会再看到一次试录那一步（可以跳过）；登录过期后再登录不会（标记还在）。
 * 主动退出时三个键都删掉（`lib/sign-out.ts` 的 `forgetAccount`）。
 *
 * 读不出来怎么办（手机存储坏了、无痕模式、一直没有回答）：一律当作“做过了 / 关掉了”。宁可少显示一次引导，
 * 也不能每次打开都拦在引导上，或者关不掉卡片。
 */
import { getMeta, setMeta } from "./local-queue/store";

export const onboardingDoneKey = (userId: string) => `onboarding_done:${userId}`;
export const tipSenderClosedKey = (userId: string) => `tip_sender_closed:${userId}`;
export const tipInviteDoneKey = (userId: string) => `tip_invite_done:${userId}`;

/** 这个账号留在手机上的全部引导标记：主动退出时删掉的就是这三个。 */
export function onboardingKeys(userId: string): string[] {
  return [onboardingDoneKey(userId), tipSenderClosedKey(userId), tipInviteDoneKey(userId)];
}

/** 读标记最多等多久。手机存储打不开时 IndexedDB 可能一直不回答，不能让整个应用停在“正在读取…”。 */
export const READ_MARK_WAIT_MS = 1500;

/** 读一个标记。读不出来、或等了 `READ_MARK_WAIT_MS` 还没有回答，都按 true（见文件头）。 */
export async function readMark(key: string): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      getMeta<boolean>(key).then((value) => value === true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), READ_MARK_WAIT_MS);
      }),
    ]);
  } catch {
    return true;
  } finally {
    clearTimeout(timer);
  }
}

/** 记下一个标记。写不进去不报错：最坏的结果是下次再出现一次。 */
export async function setMark(key: string): Promise<void> {
  await setMeta(key, true).catch(() => undefined);
}

export type HomeTip = "sender" | "invite";

/**
 * 这一次打开页面期间已经决定“不出引导”的账号（离线打开时）。只放内存：整页重新加载后重新判断。
 *
 * 为什么要记：离线打开时不出引导（外壳数据来自手机上的副本，不知道团队里有没有展会）。之后连上网，
 * 外壳会安静地重新读取；这时如果再判断一次，用户正在用的首页会突然换成引导。所以这次打开就不再出了，
 * 下次打开应用再出。
 */
const heldBack = new Set<string>();

export function holdBackOnboarding(userId: string): void {
  heldBack.add(userId);
}

export function onboardingHeldBack(userId: string): boolean {
  return heldBack.has(userId);
}

/**
 * 这一次打开页面期间已经读到“引导做过”的账号。只放内存。
 *
 * 为什么要记：(tabs) 布局在离开标签页（进客户详情、表单页）再回来时会重新挂载，每次都要重新判断出不出
 * 引导。标记读出来之前只能显示“正在读取…”，回来一次闪一次，列表的滚动位置也会丢。读到过“做过”就不用再读：
 * 这个标记只会从没有变成有（删除只发生在主动退出时，见下面的 `forgetOnboardingSession`）。
 */
const knownDone = new Set<string>();

export function noteOnboardingDone(userId: string): void {
  knownDone.add(userId);
}

export function onboardingKnownDone(userId: string): boolean {
  return knownDone.has(userId);
}

/** 退出登录后清掉（离线退出不整页跳转，内存里的东西不会自己消失）。 */
export function forgetOnboardingSession(): void {
  heldBack.clear();
  knownDone.clear();
}
