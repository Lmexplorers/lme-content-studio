/**
 * LME Autopilot — publisering gjennom plattformens egen ko (ikke Blotato).
 *
 * Kontrollerbar publiserings-motor.
 * Klienten sender Blotato-nokkel + post-data hit; vi laster opp media til
 * Blotato og publiserer. Auto-deployes med Pages, sa den kan feilsokes/rettes.
 *
 * POST /api/publish
 *  {
 *    blotatoKey: "...",                 // brukerens Blotato API-nokkel (fra appens innstillinger)
 *    accountId: "123",                  // Blotato-konto-id for plattformen
 *    targetType: "instagram",           // instagram|facebook|tiktok|youtube|linkedin|pinterest|threads|twitter|bluesky
 *    text: "bildetekst ...",
 *    mediaUrls: ["https://offentlig-url-til-bilde-eller-video"],  // valgfritt, kilde-URLer Blotato henter og re-hoster
 *    target: { ... },                   // valgfrie ekstra plattform-felt (pageId, title, privacy ...)
 *    scheduledTime: "2026-07-01T09:00:00Z"  // valgfritt
 *  }
 *  -> { ok, postId?, blotato? } eller { error, detail, status }
 */

import {
  lesKobling, finnKonto, offentligMedia, planleggTil,
} from "../_lib/meta-publish.js";
import { erEierEpost } from "../_lib/eier.js";

function json(o, s) {
  return new Response(JSON.stringify(o), {
    status: s || 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/* ─────────────────── Hvem far lov til a autopublisere ───────────────────
 *
 * Autopublisering folger med engangskjopet av appen (1490 kr) og med
 * abonnementet, ikke med en gratis konto. Sjekken ligger HER, pa serveren,
 * og ikke bare i knappen: en las som bare finnes i nettleseren er ingen las.
 *
 * Kunden bruker sin EGEN Blotato-nokkel uansett, sa dette koster ikke LME
 * noe. Det er nettopp derfor det kan folge med et engangskjop.
 *
 * Er ikke innloggingen satt opp i det hele tatt (ACCOUNTS_KV eller
 * AUTH_SECRET mangler), slipper vi gjennom. Da er dette et oppsett uten
 * kontoer, og a lase alle ute ville vaert verre enn a la alle publisere.
 */
/* Eierlista ligger i _lib/eier.js, felles for auth, generate og publish. */

async function harPubliseringstilgang(env, token) {
  if (!env || !env.ACCOUNTS_KV || !env.AUTH_SECRET) return { ok: true };

  const LOGG_INN = {
    ok: false, code: "login_required",
    error: "Logg inn for a publisere. Autopublisering folger med appen (engangskjop) eller et abonnement.",
  };
  if (!token) return LOGG_INN;

  // Samme tokenformat som /api/auth lager: base64url(payload).hmac
  let email = null;
  try {
    const [payload, sig] = String(token).split(".");
    if (!payload || !sig) return LOGG_INN;
    const enc = new TextEncoder();
    const k = await crypto.subtle.importKey("raw", enc.encode(env.AUTH_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = await crypto.subtle.sign("HMAC", k, enc.encode(payload));
    let bin = ""; const bytes = new Uint8Array(mac);
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    const ventet = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    if (sig !== ventet) return LOGG_INN;
    let s = payload.replace(/-/g, "+").replace(/_/g, "/");
    while (s.length % 4) s += "=";
    const o = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0))));
    if (o.exp && o.exp < Date.now()) return LOGG_INN;
    email = String(o.email || "").trim().toLowerCase();
  } catch (e) { return LOGG_INN; }
  if (!email) return LOGG_INN;

  // Eieren skal aldri stoppes av en las i sitt eget produkt.
  if (erEierEpost(email, env)) {
    return { ok: true, email: email };
  }

  // Kjopet star pa member:<e-post>, speilet til user:<e-post> nar kontoen
  // fantes da kjopet skjedde. Kjoper hun for forste innlogging, finnes bare
  // member-posten. Derfor leses begge.
  let harApp = false;
  try {
    const raw = await env.ACCOUNTS_KV.get("member:" + email);
    if (raw) {
      const rec = JSON.parse(raw);
      if (rec && (rec.appKjopt || (rec.plan && rec.status === "active"))) harApp = true;
    }
  } catch (e) {}
  if (!harApp) {
    try {
      const raw = await env.ACCOUNTS_KV.get("user:" + email);
      if (raw) {
        const u = JSON.parse(raw);
        if (u && (u.appKjopt || (u.subscription && u.subscription.status === "active"))) harApp = true;
      }
    } catch (e) {}
  }
  if (harApp) return { ok: true, email: email };

  return {
    ok: false, code: "app_required",
    error: "Autopublisering folger med appen. Kjop den en gang pa " +
           "lmexplorers.com/autopilot-app, eller velg et abonnement.",
  };
}

export async function onRequestPost(context) {
  const { request, env } = context;
  let b = {};
  try { b = await request.json(); } catch (e) { return json({ error: "bad_json" }, 400); }

  const tilgang = await harPubliseringstilgang(env, b.token);
  if (!tilgang.ok) return json({ error: tilgang.error, code: tilgang.code }, 200);


  // Bygg konto-liste. Ny vei: b.accounts = [{id, platform}] (flervalg).
  // Bakoverkomp.: enkelt b.accountId + b.targetType.
  let accounts = Array.isArray(b.accounts)
    ? b.accounts.filter((a) => a && a.id).map((a) => ({ id: String(a.id), platform: a.platform || a.targetType || b.targetType || "instagram", pageId: a.pageId, boardId: a.boardId, src: a.src }))
    : [];
  if (!accounts.length && b.accountId) accounts = [{ id: String(b.accountId), platform: b.targetType || "instagram" }];
  if (!accounts.length) return json({ error: "Mangler konto. Velg minst en profil du vil poste til." }, 200);

  /* Siste skanse: samme konto to ganger i listen skal aldri gi to innlegg,
     uansett hva klienten sender. */
  const settIder = new Set();
  accounts = accounts.filter((a) => {
    const n = (a.platform || "") + "|" + String(a.id);
    if (settIder.has(n)) return false;
    settIder.add(n);
    return true;
  });

  const contentKind = b.contentKind || ""; // 'story' | 'reel' | 'post'

  /* Blotato er tatt ut av Autopilot (Renate 12. desember 2026: "LME Autopilot.
     Posting derfra maa fikses, der staar nok fortsatt Blotato", og "Ja sa jo
     det!" til aa ta Blotato helt ut; ingen kunder bruker Autopilot).
     Alt gaar gjennom plattformens egen ko (splan:<e-post>), som
     /api/cron/social i lme-platform publiserer hvert femte minutt:
     Instagram og Facebook via kontoene koblet til paa
     lmexplorers.com/planlegger (karusell ogsaa), TikTok og Bluesky fra
     plattformen. Andre plattformer gaar ikke fra Autopilot lenger. */
  const avvist = [];
  const mal = [];
  for (const a of accounts) {
    if (a.src === "lme") { mal.push({ a: a, key: String(a.id) }); continue; }
    if (a.platform === "tiktok") { mal.push({ a: a, key: "tt" }); continue; }
    if (a.platform === "bluesky") { mal.push({ a: a, key: "bsky" }); continue; }
    avvist.push({
      accountId: a.id, platform: a.platform, ok: false,
      error: a.platform === "instagram" || a.platform === "facebook"
        ? "Blotato er tatt ut. Velg kontoen som er koblet til via LME (lmexplorers.com/planlegger)."
        : "Blotato er tatt ut, og " + a.platform + " gaar ikke fra Autopilot lenger.",
    });
  }
  if (!mal.length) return oppsummer(avvist, !!b.scheduledTime);
  const ut = await leggIPlattformensKo(env, tilgang.email, mal, b, contentKind);
  return oppsummer(avvist.concat(ut), !!b.scheduledTime);
}

async function leggIPlattformensKo(env, email, mal, b, contentKind) {
  const feilAlle = (error) => mal.map((m) => ({ accountId: m.a.id, platform: m.a.platform, ok: false, error }));
  if (!email || !env.ACCOUNTS_KV) return feilAlle("Logg inn for aa publisere.");
  const lmeMal = mal.filter((m) => m.a.src === "lme");
  if (lmeMal.length) {
    const kobling = await lesKobling(env, email);
    if (!kobling) return feilAlle("Du har ikke koblet til Instagram eller Facebook enda. Gjor det en gang paa lmexplorers.com/planlegger.");
    const borte = lmeMal.filter((m) => !finnKonto(kobling, m.key));
    if (borte.length) return feilAlle("Kontoen er ikke koblet til lenger. Koble til paa nytt paa lmexplorers.com/planlegger.");
  }
  const kilder = (b.mediaUrls || []).filter(Boolean);
  const erVideo = kilder.length > 0 && (contentKind === "reel" || kilder.every((u) => /^data:video\//i.test(u) || /\.(mp4|mov|m4v)(\?|$)/i.test(u)));
  const urls = [];
  for (const k of kilder) {
    const m = await offentligMedia(env, k);
    if (!m.ok) return feilAlle(m.error);
    urls.push(m.url);
    if (erVideo) break;
  }
  try {
    await planleggTil(env, email, {
      nar: b.scheduledTime || new Date().toISOString(),
      mal: mal.map((m) => m.key),
      tekst: b.text || "", mediaUrl: urls[0] || "", erVideo: erVideo,
      kind: contentKind || "post", bilder: urls,
    });
  } catch (e) { return feilAlle("Klarte ikke aa legge innlegget i koen."); }
  return mal.map((m) => ({ accountId: m.a.id, platform: m.a.platform, ok: true, planlagt: true }));
}

/* Samme oppsummering uansett hvilken vei innlegget gikk. */
/* "Gikk ut paa" var feil ord for et planlagt innlegg. Det er lagt i koe hos
   publiseringstjenesten, og gaar ut paa tidspunktet du valgte. Hun trodde
   Instagram og Threads hadde feilet, naar de bare ikke hadde gaatt ut enda.
   Renate 4. september 2026. */
function oppsummer(alle, planlagt) {
  const okCount = alle.filter((r) => r.ok).length;
  if (okCount === alle.length && okCount > 0) return json({ ok: true, results: alle });
  const failed = alle.filter((r) => !r.ok).map((r) => (r.platform || r.accountId) + (r.error ? " (" + r.error + ")" : "")).join(", ");
  /* "Sendt til 1 av 9" sa ikke hvilken av dem. Da gikk innlegget ut ett sted
     uten at hun visste hvor, og hun lette forgjeves paa de andre.
     Renate 4. september 2026. */
  const sendtTil = alle.filter((r) => r.ok).map((r) => r.platform || r.accountId).join(", ");
  const msg = okCount > 0
    ? (planlagt ? "Lagt i koe til planlagt tid for: " : "Gikk ut paa: ") + sendtTil + ". Feilet: " + failed
    : "Publisering feilet for alle. " + failed;
  return json({ ok: false, error: msg, okCount: okCount, total: alle.length, results: alle }, 200);
}
