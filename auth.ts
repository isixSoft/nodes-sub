// auth.ts — 登录码生成与验证。登录逻辑只在这里。

import { getAppSettings } from "./settings.ts";

const CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 去掉易混字符 I/O/0/1

export function currentQuarter(d = new Date()): string {
  return `${d.getUTCFullYear()}-Q${Math.floor(d.getUTCMonth() / 3) + 1}`;
}

async function getSeed(): Promise<string> {
  return (await getAppSettings()).seed;
}

// SEED + 季度 → 固定 10 个登录码（同季度恒定，不用存库）
export async function quarterCodes(quarter: string = currentQuarter()): Promise<string[]> {
  const seed = await getSeed();
  const codes: string[] = [];
  for (let i = 0; i < 10; i++) {
    const buf = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`${seed}::${quarter}::${i}`),
    );
    const bytes = new Uint8Array(buf);
    let code = "";
    for (let j = 0; j < 8; j++) code += CHARS[bytes[j] % CHARS.length];
    codes.push(code);
  }
  return codes;
}

// 验证一个码是否为本季有效码
export async function isValidCode(code: string): Promise<boolean> {
  const seed = await getSeed();
  if (!seed || !code) return false;
  return (await quarterCodes()).includes(code);
}

// 验证种子（应急后门）
export async function isValidSeed(seed: string): Promise<boolean> {
  const real = await getSeed();
  return !!real && seed === real;
}

// 从请求 cookie 取登录态并验证
export async function isAuthed(req: Request): Promise<boolean> {
  const cookie = req.headers.get("cookie") ?? "";
  let auth: string | null = null;
  for (const part of cookie.split(";")) {
    const [k, v] = part.trim().split("=");
    if (k === "auth") auth = decodeURIComponent(v ?? "");
  }
  return auth ? await isValidCode(auth) : false;
}

// 生成 10 位随机数字 id
export function genId(): string {
  const b = new Uint8Array(10);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => (x % 10).toString()).join("");
}
