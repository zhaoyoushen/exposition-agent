/**
 * 数据去向说明的全部文字（EA-17 验收第 8 条，states.md §1.2；文案 UI/UX Designer 定稿，事实经架构师核对）。
 *
 * 只有这一处：第一次录音前的面板和“我的 › 数据去向说明”页都从这里取，文字总和服务器的实际配置一致：
 * 第 1、2 段按 `GET /me` 返回的 `data_flow` 自动选写法（架构师 Q21），服务商名字从配置来。
 * 前端只按 `recipient` 和 `outside_mainland_china` 选写法，不按服务商名字分支。
 *
 * 登录后从来没读到过配置、又离线时，用不写服务商的兜底写法（Designer 2026-12-23）；兜底是单独的一种写法。
 *
 * 什么时候再弹（架构师 E2）：手机上按账号存“说明键” = 版本号 + 第 1、2 段各用的写法和服务商名字。
 * 键变了（例如离线看过兜底写法、联网后读到实际配置；或服务器换了服务商）就在下一次录音前再弹一次。
 * 只改措辞不改键，不会再弹；需要所有人重看时把 `NOTICE_VERSION` 加 1。
 * “当前配置”有两个来源：外壳加载和回到前台时读的 `/me`，还有同步引擎每一轮上传前读的 `/me`
 * （`shell-provider.tsx` 的 `learnDataFlow`）。后一个保证应用一直开着时也跟得上服务器换服务商。
 *
 * 名片（EA-09）：`data_flow.card` 有值时第 2 段后面多一段，并且进说明键（架构师、Designer 2026-12-25），
 * 所以打开名片识别后，看过旧说明的人在下一次录音或拍名片前再看一次。没有配置名片识别时没有这一段，
 * 键和原来完全一样。“拍名片”面板里另有一行一直显示的小字（`cardPhotoLine`），取同样两个值。
 *
 * 改服务器的 STT_PROVIDER 或 AI_PROVIDER 时，核对这里的写法（运行说明见 backend/.env.example）。
 */

export const NOTICE_VERSION = 1;

export type Destination = {
  recipient: "own_server" | "third_party";
  name: string;
  outside_mainland_china: boolean;
};

export type DataFlow = {
  transcription: Destination;
  extraction: Destination;
  /** 名片识别；null 或没有这一项（旧服务器）= 没配置，界面不显示“拍名片”。 */
  card?: Destination | null;
};

export type NoticeText = {
  title: string;
  usage: string;
  paragraphs: string[];
  /** 邮件页小字后面接的一句（EA-10）；本应用自己服务器上的模型时为空。 */
  emailNote: string;
  /** 说明键：存在手机上，变了就再弹一次。 */
  key: string;
};

const TITLE = "记下的内容会去哪里";
const USAGE = "请只录你自己总结的客户要点，不要录下和客户的对话。";
const SENT =
  "发过去的内容包括客户的姓名和联系方式、你们公司的背景和产品术语，以及这位客户已经保存的资料。";
const ABROAD = "这家服务商在中国大陆以外，内容会传到境外。";
const TEAM = "整理出的客户资料保存在你的团队里，同一个团队的成员都能看到。";
const LATER = "这段说明以后可以在“我的 › 数据去向说明”里再看。";

type Variant = { id: string; text: string };

/** 中英混排之间加空格（states.md 通用规则“长文本”）：“发给 DeepSeek 的”“发给阿里云百炼的”。 */
function spaced(name: string): string {
  const head = /^[A-Za-z0-9]/.test(name) ? " " : "";
  const tail = /[A-Za-z0-9)]$/.test(name) ? " " : "";
  return `${head}${name}${tail}`;
}

function transcription(flow: Destination | null): Variant {
  if (!flow)
    return {
      id: "fallback",
      text: "录音上传后会转成文字，可能在本应用的服务器上处理，也可能发给第三方的转写服务。转好后，本应用在手机和服务器上都不保留录音。",
    };
  if (flow.recipient === "own_server")
    return {
      id: "own_server",
      text: "录音上传到本应用的服务器转成文字，转好就删除。手机和服务器上都不保留录音。",
    };
  return {
    id: `third_party:${flow.name}`,
    text: `录音上传后会发给${spaced(flow.name)}转成文字。转好后，本应用在手机和服务器上都不保留录音；${spaced(flow.name).trimStart()}那边怎么处理，按它自己的条款。`,
  };
}

function extraction(flow: Destination | null): Variant {
  if (!flow)
    return {
      id: "fallback",
      text: `文字会发给 AI 服务整理成客户资料，服务商可能在中国大陆以外。${SENT}`,
    };
  if (flow.recipient === "own_server")
    return {
      id: "own_server",
      text: "文字由本应用服务器上的 AI 模型整理成客户资料，不发给别的公司。",
    };
  if (flow.outside_mainland_china)
    return {
      id: `outside:${flow.name}`,
      text: `文字会发给${spaced(flow.name)}的 AI 模型，整理成客户资料。${ABROAD}${SENT}`,
    };
  return {
    id: `mainland:${flow.name}`,
    text: `文字会发给${spaced(flow.name)}的 AI 模型，整理成客户资料。${SENT}`,
  };
}

/** 名片识别在境外时多出的一句，说明和面板小字都用。 */
const PHOTO_ABROAD = "这家服务商在中国大陆以外，照片会传到境外。";

/** 名片照片发给谁；服务器给不出名字时写“识别服务商”。 */
function cardRecipient(flow: Destination): string {
  return flow.name ? spaced(flow.name) : "识别服务商";
}

/** “拍名片”面板里一直显示的一行。 */
export function cardPhotoLine(flow: Destination): string {
  if (flow.recipient === "own_server")
    return "照片上传到本应用的服务器认出上面的文字，服务器不保留照片。";
  const abroad = flow.outside_mainland_china ? PHOTO_ABROAD : "";
  return `照片会发给${cardRecipient(flow)}认出上面的文字，服务器不保留照片。${abroad}`;
}

/** 名片段：本应用自己的服务器、境内第三方、境外第三方三种写法，各自进说明键。 */
function cardParagraph(flow: Destination): Variant {
  if (flow.recipient === "own_server")
    return {
      id: "own_server",
      text: "名片照片上传到本应用的服务器，认出上面的文字，认好就删除，不发给别的公司。服务器上不保留照片；文字存到手机后，应用里的这张照片也删除。手机相册里原来的照片不受影响。",
    };
  const name = cardRecipient(flow);
  const abroad = flow.outside_mainland_china ? PHOTO_ABROAD : "";
  return {
    id: `${flow.outside_mainland_china ? "outside" : "mainland"}:${flow.name}`,
    text: `名片照片会发给${name.trimEnd()}，认出上面的文字。${abroad}${name.trimStart()}那边怎么处理，按它自己的条款。服务器不保存照片；文字存到手机后，应用里的这张照片就删除。手机相册里原来的照片不受影响。`,
  };
}

/**
 * 写英文跟进邮件时资料发到哪里（EA-10）。发出的字段由后端 followup_email.py 的 EMAIL_FIELDS 决定，
 * 改那里要核对这一段。和文字整理是同一家服务商，所以不进说明键：
 * 看过面板的人不会因为加了这一段再看一次。告知靠邮件页上一直显示的 `note`：服务商名字和是否在境外
 * 都从 `data_flow.extraction` 来，服务商一换，下次打开就是新的（架构师 2026-12-25）。
 */
function email(flow: Destination | null): { text: string; note: string } {
  const own = flow?.recipient === "own_server";
  const vendor = flow?.name ? spaced(flow.name) : "";
  const where = own
    ? "由本应用服务器上的 AI 模型处理，不发给别的公司"
    : vendor
      ? `会发给${vendor}的 AI 模型`
      : "会发给文字整理的服务商";
  const kept = own ? "不交给模型" : "不发";
  const abroad = flow?.outside_mainland_china ? ABROAD : "";
  return {
    text:
      `写邮件草稿时，这位客户已确认资料里用来写邮件的几项${where}；` +
      `客户的联系方式和备注${kept}。你的姓名、签名和公司英文名也${kept}，由本应用填进落款。` +
      "邮件由你自己发出，系统不代发。",
    note: own ? "" : `这些资料会发给${vendor || "文字整理的服务商"}来写草稿。${abroad}`,
  };
}

/** 按服务器的数据去向拼出说明；`flow` 为 null 表示登录后从没读到过配置（兜底写法）。 */
export function dataUseNotice(flow: DataFlow | null): NoticeText {
  const first = transcription(flow?.transcription ?? null);
  const second = extraction(flow?.extraction ?? null);
  const card = flow?.card ? cardParagraph(flow.card) : null;
  const mail = email(flow?.extraction ?? null);
  return {
    title: TITLE,
    usage: USAGE,
    // 名片段在邮件段前面（docs/ux/states.md §1.2）；说明键只算第 1、2 段和名片段。
    paragraphs: [first.text, second.text, ...(card ? [card.text] : []), mail.text, TEAM, LATER],
    emailNote: mail.note,
    key: `v${NOTICE_VERSION}|1:${first.id}|2:${second.id}${card ? `|3:${card.id}` : ""}`,
  };
}
