"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { cx, focusRing } from "@/components/ui/cx";
import { Sheet } from "@/components/ui/sheet";
import { ApiError } from "@/lib/api-client";
import { shortDate, type InviteStatus, type Member, type MemberList } from "@/lib/team-api";

/**
 * 团队成员页（docs/ux/states.md 第 8 节，样稿 14-01、14-02、14-06）。
 *
 * 纯展示 + 面板状态：数据和接口调用由 TeamPage 注入（actions），/dev/team 预览页用假数据渲染
 * 同一组件。按钮能不能点只看接口返回的 can_* 能力位，前端不推算权限；禁用的操作写明原因。
 */
export type TeamActions = {
  createInvite: () => Promise<{ link: string; expires_at: string }>;
  revokeInvite: () => Promise<void>;
  setRole: (member: Member, role: Member["role"]) => Promise<void>;
  remove: (member: Member) => Promise<void>;
};

export type TeamSheet =
  | { kind: "closed" }
  | { kind: "invite" }
  | { kind: "created"; link: string; expires_at: string }
  | { kind: "member"; userId: string }
  | { kind: "confirm-remove"; userId: string };

type Props = {
  members: MemberList | null;
  invite: InviteStatus | null;
  loadError?: string;
  onReload?: () => void;
  actions: TeamActions;
  /** 预览页用：直接打开某个面板。 */
  initialSheet?: TeamSheet;
  /** 预览页用：面板处于“进行中”（值为操作键，如 remove）或“失败”状态。 */
  initialBusy?: string | null;
  initialError?: string;
  /** 预览页用：失败的是哪个操作（create、revoke、role、remove）；只有它的按钮改成“再…一次”。 */
  initialFailed?: string | null;
  /** 成功提示条（墨色，4 秒消失由调用方控制）。 */
  notice?: string;
};

export function TeamView({
  members,
  invite,
  loadError,
  onReload,
  actions,
  initialSheet = { kind: "closed" },
  initialBusy = null,
  initialError = "",
  initialFailed = null,
  notice,
}: Props) {
  const [sheet, setSheet] = useState<TeamSheet>(initialSheet);
  const [busy, setBusy] = useState<string | null>(initialBusy);
  const [error, setError] = useState(initialError);
  // 失败的操作键：同一面板里有两个动作时，只有失败的那个按钮改成“再…一次”。
  const [failed, setFailed] = useState<string | null>(initialFailed);
  const [copied, setCopied] = useState(false);
  const close = () => {
    setSheet({ kind: "closed" });
    setError("");
    setFailed(null);
    setCopied(false);
  };

  /**
   * 执行面板主操作：期间面板 busy（其他按钮禁用、不能关闭）。失败文案先说什么没成功
   * （states.md 通用规则）：网络断开和 5xx 用固定文案，4xx 业务错误（如“团队至少要保留一位
   * 管理员”）用后端给出的说明。
   */
  async function run(key: string, failure: string, action: () => Promise<void>) {
    setBusy(key);
    setError("");
    setFailed(null);
    try {
      await action();
    } catch (err) {
      const business = err instanceof ApiError && err.status >= 400 && err.status < 500;
      setError(business && err.message ? err.message : failure);
      setFailed(key);
    } finally {
      setBusy(null);
    }
  }

  const selected =
    sheet.kind === "member" || sheet.kind === "confirm-remove"
      ? members?.items.find((m) => m.user_id === sheet.userId)
      : undefined;

  return (
    <div className="min-h-dvh bg-paper font-sans text-body text-ink">
      <main className="mx-auto grid w-full max-w-xl gap-4 px-4 pt-4 pb-10">
        <header className="flex items-center gap-2">
          <Link
            href="/exhibitions"
            aria-label="返回我的展会"
            className={cx(
              "grid size-12 place-items-center rounded-md text-title text-ink-2",
              focusRing,
            )}
          >
            ‹
          </Link>
          <h1 className="m-0 text-title font-bold">团队成员</h1>
        </header>

        {notice ? (
          <p role="status" className="m-0 rounded-md bg-ink px-4 py-3 text-meta text-white">
            {notice}
          </p>
        ) : null}

        {loadError ? (
          <Card className="grid gap-3" role="alert">
            <p className="m-0 font-bold">读取不到团队成员。</p>
            <p className="m-0 text-meta text-ink-2">{loadError}</p>
            <Button variant="secondary" onClick={onReload}>
              重新读取
            </Button>
          </Card>
        ) : !members ? (
          <Card className="grid gap-3" aria-busy="true">
            <p className="m-0 text-meta text-muted">正在读取…</p>
            {[0, 1, 2].map((n) => (
              <div key={n} className="h-6 rounded-sm bg-neutral-tint" />
            ))}
          </Card>
        ) : (
          <>
            <Card as="section" padded={false} aria-label="成员列表">
              <ul className="m-0 list-none divide-y divide-line p-0">
                {members.items.map((member) => (
                  <li key={member.user_id}>
                    <MemberRow
                      member={member}
                      onOpen={
                        members.can_manage
                          ? () => setSheet({ kind: "member", userId: member.user_id })
                          : undefined
                      }
                    />
                  </li>
                ))}
              </ul>
            </Card>
            {members.can_manage ? (
              <Button size="lg" block onClick={() => setSheet({ kind: "invite" })}>
                邀请同事加入
              </Button>
            ) : (
              <div className="grid gap-1.5">
                <Button size="lg" block disabled>
                  邀请同事加入
                </Button>
                <p className="m-0 text-meta text-muted">
                  只有管理员能邀请或移除成员。需要时，请联系管理员。
                </p>
              </div>
            )}
          </>
        )}
      </main>

      <Sheet
        open={sheet.kind === "invite"}
        onClose={close}
        busy={busy !== null}
        title="邀请同事加入"
        description={
          invite?.active && invite.expires_at ? (
            <>
              现在有一个有效链接，有效到{" "}
              <strong className="font-num text-ink">{shortDate(invite.expires_at)}</strong>
              。为了安全，链接生成后不能再查看。
            </>
          ) : (
            "生成一个邀请链接，用微信等发给同事。链接 7 天内有效，可以多人使用。"
          )
        }
      >
        <div className="grid gap-2">
          {error ? <Banner tone="alert" title={error} /> : null}
          <Button
            size="lg"
            block
            loading={busy === "create"}
            onClick={() =>
              run("create", "没生成成功，请再试一次。", async () => {
                const created = await actions.createInvite();
                // 只从“邀请”面板切到“已生成”；面板 busy 期间不能关闭，这里再保险一次。
                setSheet((current) =>
                  current.kind === "invite" ? { kind: "created", ...created } : current,
                );
              })
            }
          >
            {busy === "create"
              ? "正在生成"
              : failed === "create"
                ? "再生成一次"
                : invite?.active
                  ? "生成新链接"
                  : "生成邀请链接"}
          </Button>
          {invite?.active ? (
            <>
              <Button
                variant="danger"
                block
                loading={busy === "revoke"}
                onClick={() =>
                  run("revoke", "没作废成功，请再试一次。", async () => {
                    await actions.revokeInvite();
                    close();
                  })
                }
              >
                {busy === "revoke"
                  ? "正在作废"
                  : failed === "revoke"
                    ? "再作废一次"
                    : "作废现有链接"}
              </Button>
              <p className="m-0 mt-1 text-meta text-muted">
                生成新链接后，已经发出去、还没用过的旧链接会立刻失效。
              </p>
            </>
          ) : null}
        </div>
      </Sheet>

      <Sheet
        open={sheet.kind === "created"}
        onClose={close}
        busy={busy !== null}
        title="邀请链接已生成"
        description={
          <>
            <strong className="text-ink">请现在复制，之后无法再查看。</strong>
            需要再发时只能重新生成，旧链接会失效。
          </>
        }
      >
        {sheet.kind === "created" ? (
          <div className="grid gap-3">
            <p className="m-0 rounded-md border-[1.5px] border-line-strong bg-paper px-4 py-3 break-all text-ink">
              {sheet.link}
            </p>
            <p className="m-0 text-meta">
              有效到 <strong className="font-num">{shortDate(sheet.expires_at)}</strong>
              ，可多人使用。
            </p>
            <Button
              size="lg"
              block
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(sheet.link);
                  setCopied(true);
                } catch {
                  setError("没复制成功，请长按上面的链接手动复制。");
                }
              }}
            >
              {copied ? "已复制" : "复制链接"}
            </Button>
            {typeof navigator !== "undefined" && "share" in navigator ? (
              <Button
                variant="secondary"
                block
                onClick={() => void navigator.share({ url: sheet.link }).catch(() => undefined)}
              >
                用微信等发送…
              </Button>
            ) : null}
            {error ? <Banner tone="alert" title={error} /> : null}
          </div>
        ) : null}
      </Sheet>

      <Sheet
        open={sheet.kind === "member" && !!selected}
        onClose={close}
        busy={busy !== null}
        title={selected?.display_name ?? ""}
      >
        {selected ? (
          <div className="grid gap-3">
            <dl className="m-0 grid divide-y divide-line rounded-lg bg-paper">
              <Fact label="角色">{selected.role === "admin" ? "管理员" : "成员"}</Fact>
              <Fact label="录入的客户">
                <span className="font-num">{selected.customer_count}</span> 位
              </Fact>
            </dl>
            {error ? <Banner tone="alert" title={error} /> : null}
            {selected.role === "member" ? (
              <Button
                variant="secondary"
                block
                loading={busy === "role"}
                disabled={!selected.can_promote}
                onClick={() =>
                  run("role", "没改成功，请再试一次。", async () => {
                    await actions.setRole(selected, "admin");
                    close(); // 关闭面板，让成功提示露出来
                  })
                }
              >
                {busy === "role" ? "正在修改" : "升为管理员"}
              </Button>
            ) : (
              <div className="grid gap-1.5">
                <Button
                  variant="secondary"
                  block
                  loading={busy === "role"}
                  disabled={!selected.can_demote}
                  onClick={() =>
                    run("role", "没改成功，请再试一次。", async () => {
                      await actions.setRole(selected, "member");
                      close();
                    })
                  }
                >
                  {busy === "role" ? "正在修改" : "降为成员"}
                </Button>
                <p className="m-0 text-meta text-muted">
                  {selected.can_demote
                    ? "对方可能持有从被移除成员转来的随手记，降级后无法再分配。"
                    : "团队至少要有一位管理员。请先把别人升为管理员。"}
                </p>
              </div>
            )}
            {selected.can_remove ? (
              <Button
                variant="danger"
                block
                onClick={() => {
                  setError("");
                  setFailed(null);
                  setSheet({ kind: "confirm-remove", userId: selected.user_id });
                }}
              >
                移除出团队
              </Button>
            ) : selected.is_me ? (
              <p className="m-0 text-meta text-muted">不能移除自己。</p>
            ) : null}
          </div>
        ) : null}
      </Sheet>

      <Sheet
        open={sheet.kind === "confirm-remove" && !!selected}
        onClose={close}
        busy={busy !== null}
        title={`移除 ${selected?.display_name ?? ""}？`}
        description={
          <>
            {selected?.display_name}录入的{" "}
            <span className="font-num">{selected?.customer_count ?? 0}</span>{" "}
            位客户会留在团队里，并保留录入人的名字。
          </>
        }
        closeLabel="关闭"
      >
        {selected ? (
          <div className="grid gap-3">
            {/* 同一屏最多一条横幅：失败时红色横幅替换黄色提醒。 */}
            {error ? (
              <Banner tone="alert" title={error} />
            ) : (
              <Banner tone="warn" title="对方手机上可能还有没同步的内容">
                移除后这些内容不能再传进团队。建议先让对方打开应用同步一次。
              </Banner>
            )}
            <Button
              variant="danger-solid"
              size="lg"
              block
              loading={busy === "remove"}
              onClick={() =>
                run("remove", "没移除成功。网络断了或服务器暂时出错，请再试一次。", async () => {
                  await actions.remove(selected);
                  close();
                })
              }
            >
              {busy === "remove" ? "正在移除" : failed === "remove" ? "再移除一次" : "仍然移除"}
            </Button>
            <Button variant="ghost" block onClick={close}>
              先不移除
            </Button>
          </div>
        ) : null}
      </Sheet>
    </div>
  );
}

function MemberRow({ member, onOpen }: { member: Member; onOpen?: () => void }) {
  const content = (
    <>
      <span className="min-w-0 flex-1 truncate text-left text-ink">
        {member.display_name}
        {member.is_me ? <span className="text-muted">（我）</span> : null}
      </span>
      {member.role === "admin" ? <span className="text-meta text-muted">管理员</span> : null}
    </>
  );
  const rowClass = "flex min-h-14 w-full items-center gap-3 px-4 py-3 text-body";
  return onOpen ? (
    <button
      type="button"
      onClick={onOpen}
      // 行在 Card（overflow-hidden）里：焦点环向内画（负偏移），四边才不会被裁掉。
      className={cx(
        rowClass,
        "cursor-pointer bg-transparent active:bg-neutral-tint",
        "focus-visible:outline-3 focus-visible:-outline-offset-3 focus-visible:outline-flow",
      )}
    >
      {content}
    </button>
  ) : (
    <div className={rowClass}>{content}</div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-h-12 items-center justify-between px-4 py-2">
      <dt className="text-ink">{label}</dt>
      <dd className="m-0 text-ink-2">{children}</dd>
    </div>
  );
}
