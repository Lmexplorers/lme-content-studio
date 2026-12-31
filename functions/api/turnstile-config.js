/**
 * Offentlig Turnstile-oppsett for appens innloggingssider.
 *
 *   GET /api/turnstile-config -> { ok: true, sitekey: "..." | null }
 *
 * Site key-en er offentlig av design og kan trygt deles ut. Den legges
 * inn av eieren på plattformens /turnstile-nokkel og lagres som
 * cfg:turnstile_sitekey i det delte KV-et (ACCOUNTS_KV er samme
 * navnerom som plattformens BUILDER_KV). Er den ikke lagt inn ennå,
 * svarer endepunktet sitekey: null, og sidene viser ingen botsjekk og
 * oppfører seg som før. Hemmeligheten deles ALDRI ut her.
 */
function json(o, s) {
  return new Response(JSON.stringify(o), {
    status: s || 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export async function onRequestGet(context) {
  const { env } = context;
  let sitekey = "";
  if (env.ACCOUNTS_KV) {
    try { sitekey = String((await env.ACCOUNTS_KV.get("cfg:turnstile_sitekey")) || "").trim(); } catch (e) { sitekey = ""; }
  }
  return json({ ok: true, sitekey: sitekey || null });
}
