// mail.ts — 发邮件。换邮件服务商只动这里。

import { ADMIN_EMAIL, MAIL_FROM, RESEND_API_KEY, SEED } from "./config.ts";
import { currentQuarter, quarterCodes } from "./auth.ts";
import { claimQuarterFlag, isQuarterSent } from "./kv.ts";

export async function sendMail(subject: string, text: string): Promise<{ ok: boolean; error?: string }> {
  if (!RESEND_API_KEY) return { ok: false, error: "未设置 RESEND_API_KEY" };
  if (!ADMIN_EMAIL) return { ok: false, error: "未设置 ADMIN_EMAIL" };
  try {
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from: MAIL_FROM, to: [ADMIN_EMAIL], subject, text }),
    });
    if (resp.ok) return { ok: true };
    const body = await resp.text();
    return { ok: false, error: `Resend ${resp.status}: ${body.slice(0, 300)}` };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

// 换季后首次访问触发:发新一季登录码(原子标记防重复发送)
export async function maybeSendQuarterEmail(): Promise<void> {
  if (!SEED || !RESEND_API_KEY || !ADMIN_EMAIL) return;
  const q = currentQuarter();
  if (!(await claimQuarterFlag(q))) return; // 已发过或被别的请求抢先
  const r = await sendQuarterCodeEmail(q);
  if (!r.ok) console.error(`[mail] 季度码邮件发送失败(${q}):`, r.error);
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
  const q = currentQuarter();
  return {
    quarter: q,
    sent: await isQuarterSent(q),
    configured: !!SEED && !!RESEND_API_KEY && !!ADMIN_EMAIL,
    adminEmail: ADMIN_EMAIL || "",
    mailFrom: MAIL_FROM,
    hasSeed: !!SEED,
    hasResendKey: !!RESEND_API_KEY,
  };
}
