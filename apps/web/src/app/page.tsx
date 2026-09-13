import Link from "next/link";

/** 首页展示当前可进入的工作区；录音能力仍在后续阶段。 */
export default function HomePage() {
  return (
    <main className="home-main">
      <section className="hero">
        <p className="eyebrow">为展会现场而做</p>
        <h1>
          记住每一次交流，
          <br />
          <span>接住每一个机会。</span>
        </h1>
        <p className="hero-description">
          客户离开后，说下刚才聊过的内容。把产品需求、联系方式和下一步跟进，留在同一个地方。
        </p>
        <div className="preview-note">
          <span className="status-dot" aria-hidden="true" />
          文字录入已开放。整理后请核对确认，语音录入即将提供。
        </div>
        <Link className="button primary" href="/exhibitions">
          进入我的展会 <span aria-hidden="true">↗</span>
        </Link>
        {process.env.NODE_ENV === "development" && (
          <Link className="button primary" href="/dev/health">
            打开开发联调页 <span aria-hidden="true">↗</span>
          </Link>
        )}
      </section>
      <section className="steps" aria-label="计划中的使用流程">
        {[
          ["01", "留下交流", "语音或文字，记录刚才聊过的内容。"],
          ["02", "确认信息", "检查整理结果，补充重要的细节。"],
          ["03", "继续跟进", "跨天保留记录，展后统一导出。"],
        ].map(([number, title, description]) => (
          <article key={number} className="step">
            <span className="step-number">{number}</span>
            <h2>{title}</h2>
            <p>{description}</p>
          </article>
        ))}
      </section>
    </main>
  );
}
