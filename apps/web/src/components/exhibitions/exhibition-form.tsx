"use client";

import type { FormEvent } from "react";
import { apiRequest } from "@/lib/api-client";
import type { Exhibition } from "@/lib/exhibition-context";
import { Field, inputClassName } from "../ui/field";

/** 常用展会时区的候选项；仍可手填任意 IANA 时区名，后端负责校验。 */
const TIMEZONE_SUGGESTIONS = ["Europe/Paris", "Asia/Shanghai", "Europe/London", "America/New_York"];

/**
 * 展会设置表单（从旧 workspace.tsx 拆出，EA-16）：新建和修改共用。
 *
 * 表单本身不放提交按钮：按钮在页面底部的 ActionBar 里，用 `form={formId}` 关联到这个表单，
 * 这样按钮留在拇指区，回车提交也照常可用。
 *
 * 空字段提交为 null（不是空字符串）：后端用 null 表示“没有填写”，空字符串会被当成真实值。
 */
export function ExhibitionForm({
  formId,
  exhibition,
  disabled,
  onSubmit,
}: {
  formId: string;
  exhibition?: Exhibition | null;
  disabled?: boolean;
  onSubmit: (values: ExhibitionValues) => void;
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const value = (key: string) => {
      const text = String(data.get(key) ?? "").trim();
      return text ? text : null;
    };
    onSubmit({
      name: value("name") ?? "",
      timezone: value("timezone") ?? "",
      start_date: value("start_date"),
      end_date: value("end_date"),
      default_owner_name: value("default_owner_name"),
    });
  }
  return (
    <form id={formId} onSubmit={submit} className="grid gap-4">
      <fieldset disabled={disabled} className="m-0 grid min-w-0 gap-4 border-0 p-0">
        <Field label="展会名称">
          <input
            name="name"
            required
            maxLength={120}
            defaultValue={exhibition?.name}
            placeholder="例如：巴黎秋季采购展"
            className={inputClassName}
          />
        </Field>
        {/* 日期输入框自带日历图标，360 宽时两列放不下，400px 以上再并排。 */}
        <div className="grid gap-4 min-[400px]:grid-cols-2 min-[400px]:gap-3">
          <Field label="开始日期">
            <input
              name="start_date"
              type="date"
              defaultValue={exhibition?.start_date || ""}
              className={inputClassName}
            />
          </Field>
          <Field label="结束日期">
            <input
              name="end_date"
              type="date"
              defaultValue={exhibition?.end_date || ""}
              className={inputClassName}
            />
          </Field>
        </div>
        <Field label="展会时区" hint="记录时间按展会当地时间显示。">
          <input
            name="timezone"
            list="exhibition-timezones"
            required
            defaultValue={exhibition?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone}
            className={inputClassName}
          />
          <datalist id="exhibition-timezones">
            {TIMEZONE_SUGGESTIONS.map((zone) => (
              <option key={zone} value={zone} />
            ))}
          </datalist>
        </Field>
        <Field label="默认负责人">
          <input
            name="default_owner_name"
            maxLength={120}
            defaultValue={exhibition?.default_owner_name || ""}
            className={inputClassName}
          />
        </Field>
      </fieldset>
    </form>
  );
}

export type ExhibitionValues = {
  name: string;
  timezone: string;
  start_date: string | null;
  end_date: string | null;
  default_owner_name: string | null;
};

/**
 * 新建（POST，需要成员 epoch，由 api-client 自动加）或修改（PATCH）展会，返回保存后的展会。
 *
 * 提交编号（EA-22）：新建时是展会 id（`id`），修改时是 `request_id`。结果不明确时按编号查询的
 * 交互（src/lib/submission.ts）在 EA-20 接入；这里每次保存用一个新编号。
 */
export async function saveExhibition(values: ExhibitionValues, id?: string): Promise<Exhibition> {
  const submissionId = crypto.randomUUID();
  return (await apiRequest(id ? `/exhibitions/${id}` : "/exhibitions", {
    method: id ? "PATCH" : "POST",
    body: JSON.stringify(
      id ? { ...values, request_id: submissionId } : { ...values, id: submissionId },
    ),
  })) as Exhibition;
}
