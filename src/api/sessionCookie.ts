export function sessionCookie(header: string | undefined) {
  const cookies = header?.split(";").map(s => s.trim()).filter(s => s.startsWith("tg_session=")) ?? [];
  try { return cookies.length === 1 ? decodeURIComponent(cookies[0]!.slice(11)) : ""; }
  catch { return ""; }
}
