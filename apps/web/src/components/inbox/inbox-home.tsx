import Link from "next/link";
import { buttonClassName } from "../ui/button";
import { EmptyState } from "../ui/empty-state";

/**
 * 待处理（占位）：“本人待办”的列表和汇总接口随 EA-07 的待处理项一起做。
 * 这里不假装有数据：如实说明现在在哪里处理，并给出入口。底部角标的刷新机制已在外壳接好。
 */
export function InboxHome() {
  return (
    <>
      <h1 className="m-0 mb-3 text-title font-bold">待处理</h1>
      <EmptyState
        title="待处理列表还没有开放"
        description="现在录下的内容在“记录”页里选择归属；需要核对的客户在“客户”页里打开确认。"
        action={
          <Link href="/record" className={buttonClassName()}>
            去记录页
          </Link>
        }
      />
    </>
  );
}
