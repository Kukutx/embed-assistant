/**
 * The console's e-mails in English, Italian and Chinese, plain text. The language is the installation's
 * (DEFAULT_LANGUAGE) when the console has it, otherwise English; the console's own texts live in static/admin/i18n.
 */
import { isIP } from "node:net";
import { ipv6Groups } from "../http/middleware.js";
import { defaultLanguage } from "../i18n/messages.js";

export type MailLanguage = "en" | "it" | "zh";

/** The language of console e-mails: the installation's when it is Italian or Chinese, otherwise English. */
export const mailLanguage = (): MailLanguage => {
  const l = defaultLanguage();
  return l === "it" || l === "zh" ? l : "en";
};

export type MailKind =
  | { kind: "invite"; organisation: string; inviter: string | null; url: string; hours: number }
  | { kind: "reset"; organisation: string; url: string; minutes: number }
  | { kind: "held"; organisation: string; email: string; at: Date; address: string; browser: string }
  | { kind: "codes"; organisation: string; email: string; at: Date; address: string; browser: string }
  | { kind: "password-changed"; organisation: string; email: string; at: Date }
  | { kind: "factor-added"; organisation: string; email: string; at: Date; factor: "totp" | "passkey" }
  | { kind: "factor-removed"; organisation: string; email: string; at: Date; factor: "totp" | "passkey" }
  | { kind: "recovery-used"; organisation: string; email: string; at: Date; left: number }
  | { kind: "factor-reset"; organisation: string; email: string; at: Date; by: string }
  | { kind: "passwords-off"; organisation: string; at: Date };

/** Part of a client address, enough to recognise a network without naming the device: 203.0.113.* or the IPv6 /48. */
export function approximateAddress(ip: string | null | undefined): string {
  if (!ip) return "?";
  if (isIP(ip) === 4) return ip.replace(/\.\d+$/, ".*");
  const g = isIP(ip) === 6 ? ipv6Groups(ip) : null;
  return g ? `${g.slice(0, 3).map((x) => x.toString(16)).join(":")}::/48` : "?";
}

/**
 * The browser and system named from a fixed list, never the User-Agent text itself: a sender controls
 * that text, and it must not put words or links into an e-mail that comes from the server.
 */
export function browserFamily(ua: string | null | undefined): string {
  const s = ua ?? "";
  const browser = /Edg\//.test(s) ? "Edge" : /OPR\//.test(s) ? "Opera" : /SamsungBrowser\//.test(s) ? "Samsung Internet" : /Firefox\//.test(s) ? "Firefox" : /Chrome\//.test(s) ? "Chrome" : /Safari\//.test(s) ? "Safari" : null;
  const system = /Windows/.test(s) ? "Windows" : /iPhone|iPad/.test(s) ? "iOS" : /Android/.test(s) ? "Android" : /CrOS/.test(s) ? "ChromeOS" : /Mac OS X|Macintosh/.test(s) ? "macOS" : /Linux/.test(s) ? "Linux" : null;
  return [browser, system].filter(Boolean).join(", ") || "?";
}

const when = (d: Date) => `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
const browserOf = (ua: string) => browserFamily(ua);

const T: Record<MailLanguage, { [K in MailKind["kind"]]: (p: Extract<MailKind, { kind: K }>) => [string, string] }> = {
  en: {
    invite: (p) => [
      `You are invited to the ${p.organisation} console`,
      `${p.inviter ? `${p.inviter} invited you` : "You are invited"} to the assistant's admin console of ${p.organisation}.\n\nSet your password here (the link works once, for ${p.hours} hours):\n${p.url}\n\nIf you did not expect this, ignore this message.`,
    ],
    reset: (p) => [
      `Set a new password for the ${p.organisation} console`,
      `Someone asked to set a new password for this address in the ${p.organisation} console.\n\nSet it here (the link works once, for ${p.minutes} minutes):\n${p.url}\n\nIf you did not ask, ignore this message: your password stays as it is.`,
    ],
    held: (p) => [
      `Sign-in attempts held off: ${p.organisation} console`,
      `Several sign-ins to the ${p.organisation} console with ${p.email} failed, so attempts from one address now have to wait.\n\nTime: ${when(p.at)}\nAddress (approximate): ${p.address}\nBrowser: ${browserOf(p.browser)}\n\nIf it was you, wait a few minutes and try again, or ask an owner or admin to unlock your account. If it was not you, someone may be guessing your password: change it in My account and tell your administrator.`,
    ],
    codes: (p) => [
      `Wrong second-factor codes: ${p.organisation} console`,
      `Someone signed in to the ${p.organisation} console with your password (${p.email}) and then entered wrong codes for your second factor.\n\nTime: ${when(p.at)}\nAddress (approximate): ${p.address}\nBrowser: ${browserOf(p.browser)}\n\nIf it was not you, someone knows your password: change it in My account now and tell your administrator.`,
    ],
    "password-changed": (p) => [
      `Your password was changed: ${p.organisation} console`,
      `The password of ${p.email} in the ${p.organisation} console was changed on ${when(p.at)}.\n\nIf you did not do this, tell your administrator now.`,
    ],
    "factor-added": (p) => [
      `Second factor added: ${p.organisation} console`,
      `${p.factor === "totp" ? "An authenticator app" : "A passkey"} was added as a second factor for ${p.email} in the ${p.organisation} console on ${when(p.at)}.\n\nIf you did not do this, tell your administrator now.`,
    ],
    "factor-removed": (p) => [
      `Second factor removed: ${p.organisation} console`,
      `${p.factor === "totp" ? "The authenticator app" : "A passkey"} was removed from ${p.email} in the ${p.organisation} console on ${when(p.at)}.\n\nIf you did not do this, tell your administrator now.`,
    ],
    "recovery-used": (p) => [
      `A recovery code was used: ${p.organisation} console`,
      `A recovery code of ${p.email} was used to sign in to the ${p.organisation} console on ${when(p.at)}. ${p.left} codes are left: make a new set in My account.\n\nIf it was not you, tell your administrator now.`,
    ],
    "factor-reset": (p) => [
      `Your second factor was reset: ${p.organisation} console`,
      `${p.by} removed the second factors of ${p.email} in the ${p.organisation} console on ${when(p.at)}. You will set one up again at your next sign-in.\n\nIf you did not ask for this, tell your administrator now.`,
    ],
    "passwords-off": (p) => [
      `Passwords are off: ${p.organisation} console`,
      `Single sign-on is set up for ${p.organisation}, so signing in to the console with a password was turned off on ${when(p.at)}. Everyone signs in with single sign-on. An owner can turn passwords back on in Team and sign-in.`,
    ],
  },
  it: {
    invite: (p) => [
      `Invito alla console di ${p.organisation}`,
      `${p.inviter ? `${p.inviter} ti ha invitato` : "Sei stato invitato"} nella console di amministrazione dell'assistente di ${p.organisation}.\n\nImposta la tua password qui (il link vale una sola volta, per ${p.hours} ore):\n${p.url}\n\nSe non te lo aspettavi, ignora questo messaggio.`,
    ],
    reset: (p) => [
      `Nuova password per la console di ${p.organisation}`,
      `È stata chiesta una nuova password per questo indirizzo nella console di ${p.organisation}.\n\nImpostala qui (il link vale una sola volta, per ${p.minutes} minuti):\n${p.url}\n\nSe non l'hai chiesta tu, ignora questo messaggio: la password resta quella di prima.`,
    ],
    held: (p) => [
      `Tentativi di accesso sospesi: console di ${p.organisation}`,
      `Diversi accessi alla console di ${p.organisation} con ${p.email} non sono riusciti, perciò i tentativi da un indirizzo ora devono attendere.\n\nOra: ${when(p.at)}\nIndirizzo (approssimativo): ${p.address}\nBrowser: ${browserOf(p.browser)}\n\nSe eri tu, attendi qualche minuto e riprova, oppure chiedi a un proprietario o a un amministratore di sbloccare il tuo account. Se non eri tu, qualcuno potrebbe tentare di indovinare la password: cambiala in Il mio account e avvisa il tuo amministratore.`,
    ],
    codes: (p) => [
      `Codici del secondo fattore errati: console di ${p.organisation}`,
      `Qualcuno ha effettuato l'accesso alla console di ${p.organisation} con la tua password (${p.email}) e poi ha inserito codici errati per il secondo fattore.\n\nOra: ${when(p.at)}\nIndirizzo (approssimativo): ${p.address}\nBrowser: ${browserOf(p.browser)}\n\nSe non eri tu, qualcuno conosce la tua password: cambiala subito in Il mio account e avvisa il tuo amministratore.`,
    ],
    "password-changed": (p) => [
      `Password cambiata: console di ${p.organisation}`,
      `La password di ${p.email} nella console di ${p.organisation} è stata cambiata il ${when(p.at)}.\n\nSe non sei stato tu, avvisa subito il tuo amministratore.`,
    ],
    "factor-added": (p) => [
      `Secondo fattore aggiunto: console di ${p.organisation}`,
      `${p.factor === "totp" ? "Un'app di autenticazione" : "Una passkey"} è stata aggiunta come secondo fattore per ${p.email} nella console di ${p.organisation} il ${when(p.at)}.\n\nSe non sei stato tu, avvisa subito il tuo amministratore.`,
    ],
    "factor-removed": (p) => [
      `Secondo fattore rimosso: console di ${p.organisation}`,
      `${p.factor === "totp" ? "L'app di autenticazione" : "Una passkey"} è stata rimossa da ${p.email} nella console di ${p.organisation} il ${when(p.at)}.\n\nSe non sei stato tu, avvisa subito il tuo amministratore.`,
    ],
    "recovery-used": (p) => [
      `È stato usato un codice di recupero: console di ${p.organisation}`,
      `Un codice di recupero di ${p.email} è stato usato per accedere alla console di ${p.organisation} il ${when(p.at)}. Restano ${p.left} codici: generane di nuovi in Il mio account.\n\nSe non eri tu, avvisa subito il tuo amministratore.`,
    ],
    "factor-reset": (p) => [
      `Secondo fattore azzerato: console di ${p.organisation}`,
      `${p.by} ha rimosso i secondi fattori di ${p.email} nella console di ${p.organisation} il ${when(p.at)}. Ne configurerai uno nuovo al prossimo accesso.\n\nSe non l'hai chiesto tu, avvisa subito il tuo amministratore.`,
    ],
    "passwords-off": (p) => [
      `Password disattivate: console di ${p.organisation}`,
      `Per ${p.organisation} è configurato il single sign-on, perciò l'accesso alla console con la password è stato disattivato il ${when(p.at)}. Tutti accedono con il single sign-on. Un proprietario può riattivare le password in Utenti e accesso.`,
    ],
  },
  zh: {
    invite: (p) => [
      `邀请你加入 ${p.organisation} 的管理控制台`,
      `${p.inviter ? `${p.inviter} 邀请你` : "你受邀"}加入 ${p.organisation} 助手的管理控制台。\n\n请在此设置密码（链接只能使用一次，${p.hours} 小时内有效）：\n${p.url}\n\n如果你没有预期收到此邮件，请忽略。`,
    ],
    reset: (p) => [
      `为 ${p.organisation} 控制台设置新密码`,
      `有人为此地址在 ${p.organisation} 控制台申请了新密码。\n\n请在此设置（链接只能使用一次，${p.minutes} 分钟内有效）：\n${p.url}\n\n如果不是你申请的，请忽略此邮件：你的密码保持不变。`,
    ],
    held: (p) => [
      `登录尝试已暂缓：${p.organisation} 控制台`,
      `使用 ${p.email} 登录 ${p.organisation} 控制台多次失败，因此来自某一地址的尝试现在需要等待。\n\n时间：${when(p.at)}\n地址（大致）：${p.address}\n浏览器：${browserOf(p.browser)}\n\n如果是你本人，请等几分钟再试，或请所有者或管理员为你的账户解除锁定。如果不是你，可能有人在猜测你的密码：请在“我的账户”中修改密码并告知管理员。`,
    ],
    codes: (p) => [
      `两步验证码错误：${p.organisation} 控制台`,
      `有人使用你的密码（${p.email}）登录了 ${p.organisation} 控制台，随后输入了错误的两步验证码。\n\n时间：${when(p.at)}\n地址（大致）：${p.address}\n浏览器：${browserOf(p.browser)}\n\n如果不是你，说明有人知道你的密码：请立即在“我的账户”中修改密码并告知管理员。`,
    ],
    "password-changed": (p) => [
      `你的密码已修改：${p.organisation} 控制台`,
      `${p.organisation} 控制台中 ${p.email} 的密码已于 ${when(p.at)} 修改。\n\n如果不是你本人操作，请立即告知管理员。`,
    ],
    "factor-added": (p) => [
      `已添加两步验证：${p.organisation} 控制台`,
      `${p.organisation} 控制台已于 ${when(p.at)} 为 ${p.email} 添加了${p.factor === "totp" ? "身份验证器应用" : "通行密钥"}作为两步验证。\n\n如果不是你本人操作，请立即告知管理员。`,
    ],
    "factor-removed": (p) => [
      `已移除两步验证：${p.organisation} 控制台`,
      `${p.organisation} 控制台已于 ${when(p.at)} 从 ${p.email} 移除了${p.factor === "totp" ? "身份验证器应用" : "一个通行密钥"}。\n\n如果不是你本人操作，请立即告知管理员。`,
    ],
    "recovery-used": (p) => [
      `已使用一个恢复码：${p.organisation} 控制台`,
      `${p.email} 的一个恢复码已于 ${when(p.at)} 用于登录 ${p.organisation} 控制台。剩余 ${p.left} 个恢复码：请在“我的账户”中生成新的恢复码。\n\n如果不是你本人，请立即告知管理员。`,
    ],
    "factor-reset": (p) => [
      `你的两步验证已重置：${p.organisation} 控制台`,
      `${p.by} 已于 ${when(p.at)} 移除了 ${p.email} 在 ${p.organisation} 控制台的两步验证。下次登录时你需要重新设置。\n\n如果不是你要求的，请立即告知管理员。`,
    ],
    "passwords-off": (p) => [
      `密码登录已关闭：${p.organisation} 控制台`,
      `${p.organisation} 已设置单点登录，因此已于 ${when(p.at)} 关闭使用密码登录控制台。所有人均使用单点登录。所有者可以在“用户与登录”中重新开启密码登录。`,
    ],
  },
};

/** Subject and text of one e-mail. */
export function mailText(m: MailKind, lang: MailLanguage = mailLanguage()): { subject: string; text: string } {
  const [subject, text] = (T[lang][m.kind] as (p: MailKind) => [string, string])(m);
  return { subject, text };
}
