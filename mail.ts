// mail.ts — 发邮件。只管邮件。

import { currentQuarter, quarterCodes } from "./auth.ts";
import { claimQuarterFlag, isQuarterSent } from "./kv.ts";
import { getAppSettings } from "./settings.ts";

export async function sendMail(subject: string, text: string): Promise<{ ok: boolean; error?: string }> {
  const s = await getAppSettings();
  if (!s.resendApiKey) return { ok: false, error: "未配置 RESEND_API_KEY" };
  if (!s.adminEmail) return { ok: false, error: "未配置 ADMIN_EMAIL" };
  try {
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${s.resendApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from: s.mailFrom, to: [s.adminEmail], subject, text }),
    });
    if (resp.ok) return { ok: true };
    const body = await resp.text();
    return { ok: false, error: `Resend ${resp.status}: ${body.slice(0, 300)}` };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

// 每季度首次访问触发：发一封登录码（原子标记防重复）
export async function maybeSendQuarterEmail(): Promise<void> {
  const s = await getAppSettings();
  if (!s.seed || !s.resendApiKey || !s.adminEmail) return;
  const q = currentQuarter();
  if (!(await claimQuarterFlag(q))) return; // 已发过或被别人抢先了
  const r = await sendQuarterCodeEmail(q);
  if (!r.ok) console.error(`[mail] 季度邮件发送失败(${q}):`, r.error);
}

export async function sendQuarterCodeEmail(
  quarter: string = currentQuarter(),
): Promise<{ ok: boolean; error?: string }> {
  const codes = await quarterCodes(quarter);
  return await sendMail(
    `订阅管理 - ${quarter} 登录码`,
    `本季(${quarter})登录码,任一可登录后台:\n\n${codes.join("\n")}`,
  );
}

export async function quarterMailStatus() {
  const s = await getAppSettings();
  const q = currentQuarter();
  return {
    quarter: q,
    sent: await isQuarterSent(q),
    configured: !!s.seed && !!s.resendApiKey && !!s.adminEmail,
    adminEmail: s.adminEmail || "",
    mailFrom: s.mailFrom,
    hasSeed: !!s.seed,
    hasResendKey: !!s.resendApiKey,
  };
}
