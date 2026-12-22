"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { cx, focusRing } from "@/components/ui/cx";
import { Sheet } from "@/components/ui/sheet";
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
  notice,
}: Props) {
  const [sheet, setSheet] = useState<TeamSheet>(initialSheet);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const close = () => {
    setSheet({ kind: "closed" });
    setError("");
    setCopied(false);
  };

  async function run(key: string, failure: string, action: () => Promise<void>) {
    setBusy(key);
    setError("");
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : failure);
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
          <Card className="grid gap-3">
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
            disabled={busy !== null && busy !== "create"}
            onClick={() =>
              run("create", "没生成成功，请再试一次。", async () => {
                const created = await actions.createInvite();
                setSheet({ kind: "created", ...created });
              })
            }
          >
            {busy === "create" ? "正在生成" : invite?.active ? "生成新链接" : "生成邀请链接"}
          </Button>
          {invite?.active ? (
            <>
              <Button
                variant="danger"
                block
                loading={busy === "revoke"}
                disabled={busy !== null && busy !== "revoke"}
                onClick={() =>
                  run("revoke", "没作废成功，请再试一次。", async () => {
                    await actions.revokeInvite();
                    close();
                  })
                }
              >
                {busy === "revoke" ? "正在作废" : "作废现有链接"}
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
                disabled={!selected.can_promote || (busy !== null && busy !== "role")}
                onClick={() =>
                  run("role", "没改成功，请再试一次。", () => actions.setRole(selected, "admin"))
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
                  disabled={!selected.can_demote || (busy !== null && busy !== "role")}
                  onClick={() =>
                    run("role", "没改成功，请再试一次。", () => actions.setRole(selected, "member"))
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
                disabled={busy !== null}
                onClick={() => {
                  setError("");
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
        title={`移除 ${selected?.display_name ?? ""}？`}
        description={
          <>
            他录入的 <span className="font-num">{selected?.customer_count ?? 0}</span>{" "}
            位客户会留在团队里，并保留他的名字。
          </>
        }
        closeLabel="关闭"
      >
        {selected ? (
          <div className="grid gap-3">
            <Banner tone="warn" title="他手机上可能还有没同步的内容">
              移除后这些内容不能再传进团队。建议先让他打开应用同步一次。
            </Banner>
            {error ? <Banner tone="alert" title={error} /> : null}
            <Button
              variant="danger-solid"
              size="lg"
              block
              loading={busy === "remove"}
              onClick={() =>
                run("remove", "没移除成功，请再试一次。", async () => {
                  await actions.remove(selected);
                  close();
                })
              }
            >
              {busy === "remove" ? "正在移除" : "仍然移除"}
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
      className={cx(rowClass, "cursor-pointer bg-transparent active:bg-neutral-tint", focusRing)}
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
