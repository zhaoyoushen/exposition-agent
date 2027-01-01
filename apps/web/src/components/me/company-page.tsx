"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { SETTINGS_REFUSED } from "@/lib/failure-text";
import { useKeepPage } from "@/lib/local-queue/unsaved-capture";
import {
  FAILURE_TEXT,
  failureReason,
  getTeamSettings,
  listMembers,
  updateTeamSettings,
  type FailureReason,
  type TeamSettings,
  type TeamSettingsField,
} from "@/lib/team-api";
import { limitMessage } from "@/lib/text-limits";
import { useDocumentTitle } from "@/lib/use-document-title";
import { useReceiptSave, type SaveDone } from "@/lib/use-receipt-save";
import { AppPage, BackBar } from "../shell/app-page";
import { useShell } from "../shell/shell-provider";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { Field, inputClassName } from "../ui/field";
import { FloatingToast } from "../ui/floating-toast";
import { SaveProblemBanner } from "../ui/save-problem-banner";
import { SubmitBar } from "../ui/submit-bar";

type Values = Record<TeamSettingsField, string>;

/** 三个字段的顺序、上限和计量单位（states.md §0“公司背景与术语页”；服务器 UpdateTeam 的 max_length）。 */
const FIELDS: { key: TeamSettingsField; label: string; max: number; unit: "字" | "字符" }[] = [
  { key: "company_name", label: "公司英文名", max: 200, unit: "字符" },
  { key: "company_background", label: "公司介绍", max: 5000, unit: "字" },
  { key: "product_glossary", label: "产品与常用术语", max: 5000, unit: "字" },
];

const NAME_HINT = "写英文跟进邮件时用作落款里的公司名。没填时邮件里留黄色占位符。";

function valuesOf(team: TeamSettings): Values {
  return {
    company_name: team.company_name,
    company_background: team.company_background,
    product_glossary: team.product_glossary,
  };
}

/** 每个字段当前的超限说明；没有超限的字段不出现。 */
export function limitErrors(values: Values): Partial<Values> {
  const errors: Partial<Values> = {};
  for (const { key, max, unit } of FIELDS) {
    const message = limitMessage(values[key], max, unit);
    if (message) errors[key] = message;
  }
  return errors;
}

/**
 * 只提交改过的字段（PO EA-20 第 2 条，架构师验收 4）：和服务器上的值（已去首尾空白）比较去掉首尾空白后的
 * 内容，只在末尾多敲几个回车不算修改。没提交的字段服务器保持不变，另一位管理员刚改的内容不会被覆盖。
 */
export function changedFields(values: Values, saved: Values): Partial<Values> {
  const changes: Partial<Values> = {};
  for (const { key } of FIELDS) {
    const next = values[key].trim();
    if (next !== saved[key].trim()) changes[key] = next;
  }
  return changes;
}

/**
 * “我的 › 公司背景与术语”（EA-20；states.md §0，样稿 14-07 成员只读、14-16 管理员超出字数上限）。
 *
 * - 读 GET /team；`can_edit` 为 true 显示编辑界面（底部 ActionBar 只有“保存”），否则只读视图
 *   （锁形说明 + 纯文本 + 管理员名单），前端不自己按角色推算。
 * - 字数上限输入时就显示（tokens.md §6“字数超限”），“保存”不禁用：有字段超出时点“保存”不发请求，
 *   焦点和滚动位置落到第一个超出的字段。
 * - 保存带 EA-22 回执（team_update）：结果不明确时按编号查询；查询也失败时主按钮“重新确认”、表单只读。
 * - 保存成功留在本页，表单显示服务器存下的值（去首尾空白后），“已保存”提示 4 秒（Designer 2026-12-23）。
 */
export function CompanyPage() {
  const { refused, goLogin } = useShell();
  const [team, setTeam] = useState<TeamSettings | null>(null);
  const [loadError, setLoadError] = useState<FailureReason | null>(null);
  const [values, setValues] = useState<Values | null>(null);
  const [errors, setErrors] = useState<Partial<Values>>({});
  const [admins, setAdmins] = useState<string[]>([]);
  const [notice, setNotice] = useState("");
  const receipt = useReceiptSave<TeamSettings>();
  const formRef = useRef<HTMLFormElement>(null);
  useDocumentTitle("公司背景与术语");

  const show = useCallback((row: TeamSettings) => {
    setTeam(row);
    setValues(valuesOf(row));
    setErrors({});
  }, []);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const row = await getTeamSettings();
      show(row);
      if (!row.can_edit) {
        // 成员只读视图下列出管理员（样稿 14-07），读不到不影响主要内容。
        const list = await listMembers().catch(() => null);
        setAdmins(list?.items.filter((m) => m.role === "admin").map((m) => m.display_name) ?? []);
      }
    } catch (error) {
      setLoadError(failureReason(error));
    }
  }, [show]);

  useEffect(() => {
    // 在 effect 里发起首次读取是本项目页面的既有写法（见 team-page.tsx）。
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  function focusFirst(found: Partial<Values>) {
    const first = FIELDS.find(({ key }) => found[key]);
    if (!first) return false;
    const control = formRef.current?.querySelector<HTMLElement>(`[name="${first.key}"]`);
    control?.scrollIntoView?.({ block: "center" });
    control?.focus({ preventScroll: true });
    return true;
  }

  async function save() {
    if (!team || !values || receipt.busy || refused) return;
    setNotice("");
    const found = limitErrors(values);
    setErrors(found);
    if (focusFirst(found)) return;
    const changes = changedFields(values, valuesOf(team));
    if (Object.keys(changes).length === 0) {
      // 没有改动：不发请求，内容已经是服务器上的值。
      setValues(valuesOf(team));
      setNotice("已保存");
      return;
    }
    const outcome = await receipt.save((id) => updateTeamSettings(changes, id));
    await settle(outcome);
  }

  async function recheck() {
    await settle(await receipt.recheck());
  }

  async function settle(outcome: SaveDone<TeamSettings>) {
    if (!outcome.done) {
      const error = outcome.problem.kind === "rejected" ? outcome.problem.error : null;
      // 被拒绝是因为权限变了（例如刚被降为成员）：重新读取，按服务器给的 can_edit 显示只读视图。
      // 回答读不懂的 403（例如代理给的网页）说明不了权限变了：不重新读取，否则没保存的修改会被盖掉。
      if (error?.status === 403 && error.message !== FAILURE_TEXT.unreadable) await load();
      // 服务器的长度校验（422）没有说是哪个字段：按同一计法重新检查，超限的字段在字段下面提示。
      else if (values) setErrors((old) => ({ ...old, ...limitErrors(values) }));
      return;
    }
    // 查询确认已处理时没有响应体：重新读取一次拿到服务器存下的值。
    const saved = outcome.result ?? (await getTeamSettings().catch(() => null));
    if (saved) show(saved);
    setNotice("已保存");
  }

  const editable = team?.can_edit === true;
  // 改到一半时应用不自己换页（没存进手机的内容要带回时）；保存成功后 `team` 是新值，就算没有修改。
  useKeepPage(
    editable && values !== null && Object.keys(changedFields(values, valuesOf(team))).length > 0,
  );
  const label =
    receipt.phase === "saving"
      ? "正在保存"
      : receipt.phase === "checking"
        ? "正在确认…"
        : receipt.unknown
          ? "重新确认"
          : "保存";

  return (
    <AppPage
      header={
        <BackBar
          href="/me"
          label="我的"
          onNavigate={(event) => {
            if (!refused) return;
            event.preventDefault();
            goLogin();
          }}
        />
      }
      footer={
        team && editable ? (
          <SubmitBar
            label="保存公司背景与术语"
            refused={
              refused && !receipt.busy
                ? { body: SETTINGS_REFUSED, unknown: receipt.unknown, onLogin: goLogin }
                : null
            }
          >
            {receipt.unknown && !receipt.busy ? (
              <Button size="lg" block onClick={() => void recheck()}>
                {label}
              </Button>
            ) : (
              <Button size="lg" block loading={receipt.busy} onClick={() => void save()}>
                {label}
              </Button>
            )}
          </SubmitBar>
        ) : undefined
      }
      className="grid content-start gap-4"
    >
      <h1 className="m-0 text-title font-bold">公司背景与术语</h1>

      {/* 保存成功：浮动提示条“已保存”，4 秒消失（Designer 2026-12-23；PR #41 的 FloatingToast）。 */}
      <FloatingToast text={notice || null} onHide={() => setNotice("")} />

      {loadError ? (
        // 读取失败只显示出错，不同时显示“正在读取…”（EA-20 第 9 条）。
        <Card className="grid gap-3" role="alert">
          <p className="m-0 font-bold">没有读取到公司背景与术语。</p>
          <p className="m-0 text-meta text-ink-2">{FAILURE_TEXT[loadError]}</p>
          <Button variant="secondary" onClick={() => void load()}>
            重新读取
          </Button>
        </Card>
      ) : !team || !values ? (
        <p role="status" className="m-0 text-meta text-muted">
          正在读取…
        </p>
      ) : editable ? (
        <>
          <SaveProblemBanner
            problem={refused && !receipt.busy ? null : receipt.problem}
            verb="保存"
            keep="你的修改还在这一页。"
          />
          <form
            ref={formRef}
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
            className="grid gap-4"
          >
            <fieldset
              inert={receipt.busy || (receipt.unknown && !refused) || undefined}
              aria-busy={receipt.busy || undefined}
              className="m-0 grid min-w-0 gap-4 border-0 p-0"
            >
              {FIELDS.map(({ key, label: fieldLabel, max, unit }) => (
                <Field
                  key={key}
                  label={fieldLabel}
                  hint={key === "company_name" ? NAME_HINT : undefined}
                  error={errors[key]}
                >
                  {(control) =>
                    key === "company_name" ? (
                      <input
                        name={key}
                        value={values[key]}
                        readOnly={refused}
                        autoComplete="organization"
                        className={inputClassName}
                        onChange={(event) => {
                          const next = { ...values, [key]: event.target.value };
                          setValues(next);
                          // 字数超限输入时就显示，删到上限内马上去掉（tokens.md §6）。
                          setErrors((old) => ({
                            ...old,
                            [key]: limitMessage(next[key], max, unit) || undefined,
                          }));
                        }}
                        {...control}
                      />
                    ) : (
                      <textarea
                        name={key}
                        value={values[key]}
                        readOnly={refused}
                        rows={key === "company_background" ? 5 : 3}
                        className={inputClassName}
                        onChange={(event) => {
                          const next = { ...values, [key]: event.target.value };
                          setValues(next);
                          setErrors((old) => ({
                            ...old,
                            [key]: limitMessage(next[key], max, unit) || undefined,
                          }));
                        }}
                        {...control}
                      />
                    )
                  }
                </Field>
              ))}
            </fieldset>
          </form>
        </>
      ) : (
        <ReadOnly team={team} admins={admins} />
      )}
    </AppPage>
  );
}

/** 普通成员的只读视图（样稿 14-07）：锁形说明、标签 + 纯文本、管理员名单。 */
function ReadOnly({ team, admins }: { team: TeamSettings; admins: string[] }) {
  return (
    <>
      <p className="m-0 flex items-start gap-2 rounded-md bg-neutral-tint px-3.5 py-3 text-ink-2">
        <LockIcon />
        只有管理员能修改。AI 整理时会参考这里的内容。
      </p>
      <Card as="section" aria-label="公司背景与术语" className="grid gap-4">
        {FIELDS.map(({ key, label }) => (
          <div key={key} className="grid gap-1">
            <h2 className="m-0 text-body font-bold text-ink">{label}</h2>
            {team[key] ? (
              <p className="m-0 whitespace-pre-wrap text-ink-2 [overflow-wrap:anywhere]">
                {team[key]}
              </p>
            ) : (
              <p className="m-0 text-muted">未填写</p>
            )}
          </div>
        ))}
      </Card>
      {admins.length ? (
        <section aria-labelledby="company-admins" className="grid gap-2">
          <h2 id="company-admins" className="m-0 text-label font-semibold text-muted">
            管理员
          </h2>
          <ul className="m-0 list-none divide-y divide-line rounded-lg bg-surface p-0">
            {admins.map((name, index) => (
              <li key={`${name}-${index}`} className="truncate px-4 py-3">
                {name}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <p className="m-0 text-meta text-muted">需要修改时，请联系管理员。</p>
    </>
  );
}

/** 锁形图标（样稿 .lock-note）：装饰，含义由旁边的文字说明。 */
function LockIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" className="mt-1 size-4 shrink-0" fill="none">
      <rect x="3" y="7" width="10" height="7" rx="1.5" stroke="currentColor" strokeWidth="1.8" />
      <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" stroke="currentColor" strokeWidth="1.8" />
    </svg>
  );
}
