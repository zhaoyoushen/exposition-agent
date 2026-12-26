/**
 * 发件人资料（EA-10）：本人的英文姓名和签名，只用在英文跟进邮件的落款里。
 * 英文姓名（sender_name）和应用里的显示名（name）是两项：显示名是同事认得的中文名。
 */
import { apiRequest } from "./api-client";

export type SenderProfile = { sender_name: string; email_signature: string };
export type SenderField = keyof SenderProfile;

export async function getSenderProfile(): Promise<SenderProfile> {
  const row = (await apiRequest("/profile")) as Partial<SenderProfile>;
  return { sender_name: row.sender_name ?? "", email_signature: row.email_signature ?? "" };
}

/** 只带改过的字段；以前存下的超长签名没改就不提交，不影响保存姓名。 */
export async function saveSenderProfile(changes: Partial<SenderProfile>): Promise<SenderProfile> {
  return (await apiRequest("/profile", {
    method: "PATCH",
    body: JSON.stringify(changes),
  })) as SenderProfile;
}

/** 还没填的项数（0–2），“我的”里显示“还差 N 项”。 */
export function missingSenderItems(profile: SenderProfile): number {
  return [profile.sender_name, profile.email_signature].filter((value) => !value.trim()).length;
}
