"use client";

import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { Sheet } from "../ui/sheet";
import type { DeleteEffect } from "@/lib/lead-fields";

/**
 * 删除一条记录的二次确认（EA-06b，states.md §4.2 F）。
 *
 * 正文按服务器给的删除后果 ``effect`` 选（读取时的建议，真正结果由服务器在客户锁内决定，
 * 删除后页面重新读取客户）；``edited``：待确认资料手动改过（revision 大于 1）或表单里有
 * 没保存的修改，这时加黄色提醒、主操作换成“仍然删除”。
 */
export function DeleteRecordSheet({
  sequence,
  effect,
  edited,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  sequence: number | null;
  effect: DeleteEffect;
  edited: boolean;
  busy: boolean;
  error: string | null;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const warn = edited && effect !== "none";
  const body =
    effect === "rebuild"
      ? "这条记录的原文会被删除，不能恢复。待确认的资料会按剩下的记录重新整理一遍。"
      : effect === "discard"
        ? "这条记录的原文会被删除，不能恢复。待确认的资料是根据它整理的，会一起删除。"
        : "这条记录的原文会被删除，不能恢复。已经整理出来的客户资料不会变。";
  return (
    <Sheet
      open={sequence !== null}
      onClose={onClose}
      busy={busy}
      title={`删除第 ${sequence ?? ""} 条记录？`}
      description={body}
    >
      <div className="flex flex-col gap-3">
        {warn && (
          <Banner tone="warn" title="手动改过的内容会丢掉">
            {effect === "rebuild"
              ? "重新整理后，之前在待确认资料里手动改的字段要重新改。"
              : "待确认资料里手动改的字段会一起删除。"}
          </Banner>
        )}
        {error && (
          <Banner tone="alert" title="没有删除">
            {error}
          </Banner>
        )}
        <Button variant="danger-solid" size="lg" block loading={busy} onClick={onConfirm}>
          {busy ? "正在删除" : warn ? "仍然删除" : "删除这条记录"}
        </Button>
        <Button variant="ghost" block onClick={onClose}>
          先不删除
        </Button>
      </div>
    </Sheet>
  );
}
