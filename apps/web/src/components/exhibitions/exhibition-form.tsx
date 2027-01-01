"use client";

import { useState, type FormEvent } from "react";
import { apiRequest } from "@/lib/api-client";
import type { Exhibition } from "@/lib/exhibition-context";
import { useKeepPage } from "@/lib/local-queue/unsaved-capture";
import { limitMessage } from "@/lib/text-limits";
import { Field, FieldError, inputClassName } from "../ui/field";

/** 常用展会时区的候选项；仍可手填任意 IANA 时区名，后端负责校验。 */
const TIMEZONE_SUGGESTIONS = ["Europe/Paris", "Asia/Shanghai", "Europe/London", "America/New_York"];

/** 服务器的上限（ExhibitionFields，先去首尾空白再计）。 */
const NAME_MAX = 120;
const OWNER_MAX = 120;
const TIMEZONE_MAX = 100;

type FieldName = "name" | "start_date" | "end_date" | "timezone" | "default_owner_name";
type Errors = Partial<Record<FieldName, string>>;
/** 页面上的顺序：提交时焦点落到第一个出错的字段。 */
const ORDER: FieldName[] = ["name", "start_date", "end_date", "timezone", "default_owner_name"];

function read(form: HTMLFormElement): Record<FieldName, string> {
  const data = new FormData(form);
  const value = (key: FieldName) => String(data.get(key) ?? "");
  return {
    name: value("name"),
    start_date: value("start_date"),
    end_date: value("end_date"),
    timezone: value("timezone"),
    default_owner_name: value("default_owner_name"),
  };
}

/** 表单打开时显示的值；修改成功后 `exhibition` 换成服务器存下的，就和框里的一样了。 */
function initialValues(exhibition?: Exhibition | null): Record<FieldName, string> {
  return {
    name: exhibition?.name ?? "",
    start_date: exhibition?.start_date || "",
    end_date: exhibition?.end_date || "",
    timezone: exhibition?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone,
    default_owner_name: exhibition?.default_owner_name || "",
  };
}

/**
 * 校验全部字段（tokens.md §6“表单校验”：说清要填什么；跨字段的错误放在后一个字段上）。
 * 字数超限用同一句式写明上限和超出的数量，不截断（EA-14 D-05）。
 */
export function validateExhibition(values: Record<FieldName, string>): Errors {
  const errors: Errors = {};
  if (!values.name.trim()) errors.name = "请填写展会名称";
  else if (limitMessage(values.name, NAME_MAX)) errors.name = limitMessage(values.name, NAME_MAX);
  if (values.start_date && values.end_date && values.end_date < values.start_date)
    errors.end_date = "结束日期不能早于开始日期";
  if (!values.timezone.trim()) errors.timezone = "请填写展会时区";
  else if (limitMessage(values.timezone, TIMEZONE_MAX, "字符"))
    errors.timezone = limitMessage(values.timezone, TIMEZONE_MAX, "字符");
  if (limitMessage(values.default_owner_name, OWNER_MAX))
    errors.default_owner_name = limitMessage(values.default_owner_name, OWNER_MAX);
  return errors;
}

/** 字数超限是“输入时就显示”的唯一例外（tokens.md §6“字数超限”），其余错误等第一次提交。 */
function limitErrors(values: Record<FieldName, string>): Errors {
  const all = validateExhibition(values);
  const errors: Errors = {};
  for (const key of ORDER) if (all[key]?.startsWith("最多 ")) errors[key] = all[key];
  return errors;
}

/**
 * 展会设置表单（从旧 workspace.tsx 拆出，EA-16；EA-20 改为前端字段级校验）：新建和修改共用。
 *
 * 表单本身不放提交按钮：按钮在页面底部的 ActionBar 里，用 `form={formId}` 关联到这个表单，
 * 这样按钮留在拇指区，回车提交也照常可用。
 *
 * 校验时机（tokens.md §6“表单校验”，Designer 2026-12-23）：`noValidate` 不用浏览器气泡；第一次提交时
 * 校验全部字段，焦点落到第一个出错的字段；某个字段出错之后，在输入时重新校验它（改对了马上去掉），
 * 失去焦点时不动——加上或去掉出错说明不能发生在用户点按钮的那一下。
 *
 * `locked`：保存中或结果不明确时锁住输入（inert：不能聚焦和输入，但保持原来的对比度，
 * tokens.md §6 Input“保存中锁住输入，内容保持原对比度”）；`disabled`：没有修改权限的只读视图；
 * `refused`：登录被拒绝，输入框只读但能选中、复制（EA-M1A-04），所以不用 inert。
 *
 * 空字段提交为 null（不是空字符串）：后端用 null 表示“没有填写”，空字符串会被当成真实值。
 */
export function ExhibitionForm({
  formId,
  exhibition,
  disabled,
  locked,
  refused = false,
  onSubmit,
}: {
  formId: string;
  exhibition?: Exhibition | null;
  disabled?: boolean;
  locked?: boolean;
  refused?: boolean;
  onSubmit: (values: ExhibitionValues) => void;
}) {
  const [errors, setErrors] = useState<Errors>({});
  const initial = initialValues(exhibition);
  // 框里现在的值（输入框自己管内容，这里只用来看有没有没保存的修改）；还没改过是 null。
  const [entered, setEntered] = useState<Record<FieldName, string> | null>(null);
  // 改到一半时应用不自己换页（没存进手机的内容要带回时）。首尾空白不算修改，和提交时一样。
  useKeepPage(entered !== null && ORDER.some((key) => entered[key].trim() !== initial[key].trim()));

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (refused) return;
    const form = event.currentTarget;
    const values = read(form);
    const found = validateExhibition(values);
    setErrors(found);
    const first = ORDER.find((key) => found[key]);
    if (first) {
      form.querySelector<HTMLElement>(`[name="${first}"]`)?.focus();
      return;
    }
    const value = (key: FieldName) => values[key].trim() || null;
    onSubmit({
      name: values.name.trim(),
      timezone: values.timezone.trim(),
      start_date: value("start_date"),
      end_date: value("end_date"),
      default_owner_name: value("default_owner_name"),
    });
  }

  // 输入时：已经出错的字段按当前内容重新校验；字数超限随时显示（两个日期是一组，改哪个都重算结束日期）。
  function revalidate(event: FormEvent<HTMLFormElement>) {
    const target = event.target as HTMLInputElement;
    const name = target.name as FieldName;
    if (!ORDER.includes(name)) return;
    if (refused) {
      // 有的手机在只读的日期框上仍能打开日历：选了也放回原来的值。
      target.value = (entered ?? initial)[name];
      return;
    }
    const values = read(event.currentTarget);
    setEntered(values);
    const all = validateExhibition(values);
    const limits = limitErrors(values);
    setErrors((old) => {
      const next: Errors = { ...old };
      const touched: FieldName[] =
        name === "start_date" || name === "end_date" ? ["end_date"] : [name];
      for (const key of touched) {
        if (old[key]) next[key] = all[key];
        else if (limits[key]) next[key] = limits[key];
        if (!next[key]) delete next[key];
      }
      return next;
    });
  }

  return (
    <form id={formId} onSubmit={submit} onInput={revalidate} noValidate className="grid gap-4">
      <fieldset
        disabled={disabled}
        inert={(locked && !refused) || undefined}
        aria-busy={(locked && !refused) || undefined}
        className="m-0 grid min-w-0 gap-4 border-0 p-0"
      >
        <Field label="展会名称" error={errors.name}>
          {(control) => (
            <input
              name="name"
              defaultValue={initial.name}
              placeholder="例如：巴黎秋季采购展"
              readOnly={refused}
              className={inputClassName}
              {...control}
            />
          )}
        </Field>
        {/* 日期输入框自带日历图标，360 宽时两列放不下，400px 以上再并排。 */}
        {/* 跨字段的错误（结束早于开始）放在这一行下面、占整行宽度，红边加在结束日期上。 */}
        <div className="grid gap-1.5">
          <div className="grid gap-4 min-[400px]:grid-cols-2 min-[400px]:gap-3">
            <Field label="开始日期">
              <input
                name="start_date"
                type="date"
                readOnly={refused}
                defaultValue={initial.start_date}
                className={inputClassName}
              />
            </Field>
            <Field label="结束日期">
              <input
                name="end_date"
                type="date"
                readOnly={refused}
                defaultValue={initial.end_date}
                className={inputClassName}
                aria-invalid={errors.end_date ? true : undefined}
                aria-describedby={errors.end_date ? `${formId}-end-date-error` : undefined}
              />
            </Field>
          </div>
          {errors.end_date ? (
            <FieldError id={`${formId}-end-date-error`}>{errors.end_date}</FieldError>
          ) : null}
        </div>
        <Field label="展会时区" hint="记录时间按展会当地时间显示。" error={errors.timezone}>
          {(control) => (
            <>
              <input
                name="timezone"
                list="exhibition-timezones"
                defaultValue={initial.timezone}
                readOnly={refused}
                className={inputClassName}
                {...control}
              />
              <datalist id="exhibition-timezones">
                {TIMEZONE_SUGGESTIONS.map((zone) => (
                  <option key={zone} value={zone} />
                ))}
              </datalist>
            </>
          )}
        </Field>
        <Field label="默认负责人" error={errors.default_owner_name}>
          {(control) => (
            <input
              name="default_owner_name"
              defaultValue={initial.default_owner_name}
              readOnly={refused}
              className={inputClassName}
              {...control}
            />
          )}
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
 * 提交编号（EA-22）：新建时是展会 id（`id`），修改时是 `request_id`。编号由调用方的
 * `useReceiptSave` 持有：重试复用、成功或明确拒绝后换新（src/lib/use-receipt-save.ts）。
 */
export async function saveExhibition(
  values: ExhibitionValues,
  submissionId: string,
  id?: string,
): Promise<Exhibition> {
  return (await apiRequest(id ? `/exhibitions/${id}` : "/exhibitions", {
    method: id ? "PATCH" : "POST",
    body: JSON.stringify(
      id ? { ...values, request_id: submissionId } : { ...values, id: submissionId },
    ),
  })) as Exhibition;
}
