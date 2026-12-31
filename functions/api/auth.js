/**
 * LME Autopilot — konto + passordløs innlogging + kreditter.
 *
 * POST /api/auth  { action: "request", email }
 *   -> sender en 6-sifret engangskode på e-post (Amazon SES, via den delte
 *      sendemodulen i functions/_lib/sending.js). Returnerer devCode kun hvis DEV_AUTH=1.
 * POST /api/auth  { action: "verify", email, code }
 *   -> { token, account }  (oppretter konto ved første innlogging)
 * POST /api/auth  { action: "me", token }
 *   -> { account }
 *
 * Krever KV-binding ACCOUNTS_KV. Hemmeligheter: AUTH_SECRET (signering) og
 * EMAIL_FROM (avsender). E-post sendes via Amazon SES; nøklene ligger i den
 * delte KV-en (cfg:ses_*, satt av eieren på plattformens /ses-nokkel).
 * DEV_AUTH=1 returnerer koden i svaret for testing.
 *
 * Kreditter gjelder video + bilde. Tildeling skjer (senere) automatisk via abonnement-webhook.
 */

import { erEierEpost } from "../_lib/eier.js";
import { sendEpost } from "../_lib/sending.js";

function json(o, s) {
  return new Response(JSON.stringify(o), {
    status: s || 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlDecode(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const a = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
  return a;
}
async function hmac(secret, data) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(data));
  return b64url(new Uint8Array(sig));
}
function secret(env) { return env.AUTH_SECRET || "lme-dev-secret-change-me"; }

async function makeToken(env, email) {
  const payload = b64url(enc.encode(JSON.stringify({ email, exp: Date.now() + 30 * 24 * 3600 * 1000 })));
  return payload + "." + (await hmac(secret(env), payload));
}
async function verifyToken(env, token) {
  if (!token || token.indexOf(".") < 0) return null;
  const [payload, sig] = token.split(".");
  if (sig !== (await hmac(secret(env), payload))) return null;
  try {
    const o = JSON.parse(dec.decode(b64urlDecode(payload)));
    if (o.exp && o.exp < Date.now()) return null;
    return o.email;
  } catch (e) { return null; }
}

function normEmail(e) { return String(e || "").trim().toLowerCase(); }
function validEmail(e) { return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e); }

/* ---- Grense for hvor mange kodemailer som sendes (31. desember 2026)
   Samme grense som plattformen fikk samme dag, av samme grunn: et skript
   bestilte innloggingskoder om og om igjen med Renates adresser, og denne
   appens innlogging hadde ingen grense i det hele tatt. Hoeyst 3 koder per
   e-postadresse per time og hoeyst 10 per IP-adresse per time, i vinduer
   paa en klokketime. Noekkelmoensteret er det samme som i plattformens
   auth, og ACCOUNTS_KV er samme navnerom som plattformens BUILDER_KV,
   saa tellerne deles der noekkelen er lik.

   Plus-adressering (navn+tag@...) skal ikke gi nytt budsjett, saa
   grensen telles paa adressen uten +tag. Selve koden sendes fortsatt
   til adressen akkurat slik den ble skrevet.

   Telleren er fail-open, som paa plattformen: svarer ikke KV, slipper
   sendingen gjennom. En teller skal aldri bli grunnen til at Renate
   ikke kommer inn i sin egen app.

   Naar grensen er naadd, svarer endepunktet NOEYTRALT, noeyaktig som
   naar koden gikk ut ({ ok: true, sent: true }), men ingen kode lages
   og ingen e-post sendes. */
const KODEGRENSE_PER_EPOST = 3;
const KODEGRENSE_PER_IP = 10;
function kodeGrenseVindu() { return Math.floor(Date.now() / 3600000); }
function klientIp(request) {
  const ip = request.headers.get("CF-Connecting-IP") ||
             request.headers.get("X-Forwarded-For") || "";
  return String(ip).split(",")[0].trim() || "ukjent";
}
function grenseEpost(email) {
  const at = email.lastIndexOf("@");
  if (at < 0) return email;
  return email.slice(0, at).split("+")[0] + email.slice(at);
}
function kodeGrenseNokkel(slag, hvem) {
  return "auth:kodegrense:" + slag + ":" + hvem + ":" + kodeGrenseVindu();
}
async function kodeGrenseTeller(env, nokkel) {
  try {
    const raw = await env.ACCOUNTS_KV.get(nokkel);
    const n = raw ? parseInt(raw, 10) : 0;
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch (e) { return 0; }
}
async function kodeGrenseOpp(env, nokkel) {
  try {
    const n = await kodeGrenseTeller(env, nokkel);
    await env.ACCOUNTS_KV.put(nokkel, String(n + 1), { expirationTtl: 3600 });
  } catch (e) { /* mistet en telling, ikke en bruker */ }
}
async function kodeGrenseNaaidd(env, request, email) {
  if (!env.ACCOUNTS_KV) return false;
  if ((await kodeGrenseTeller(env, kodeGrenseNokkel("epost", email))) >= KODEGRENSE_PER_EPOST) return true;
  if ((await kodeGrenseTeller(env, kodeGrenseNokkel("ip", klientIp(request)))) >= KODEGRENSE_PER_IP) return true;
  return false;
}
async function kodeGrenseRegistrer(env, request, email) {
  await kodeGrenseOpp(env, kodeGrenseNokkel("epost", email));
  await kodeGrenseOpp(env, kodeGrenseNokkel("ip", klientIp(request)));
}

/* ---- Botsjekk (Turnstile) på kodeforespørsler (31. desember 2026)
   Samme sjekk som plattformen fikk samme dag, av samme grunn: kode-
   grensen bremser volumet, men stopper ikke selve bankingen. Uten et
   gyldig token fra Cloudflares sjekk på innloggingssiden lages ingen
   kode og ingen e-post sendes, og svaret er det samme nøytrale
   ({ ok: true, sent: true }) som ved kodegrensen.
   Hemmeligheten er den samme som plattformens og ligger under samme
   nøkkelnavn i det delte KV-et (ACCOUNTS_KV er samme navnerom som
   plattformens BUILDER_KV), lagt inn av eieren på plattformens
   /turnstile-nokkel. Er den ikke lagt inn, er sjekken av og alt
   oppfører seg som før, så innloggingen aldri brekker på halvveien. */
const TURNSTILE_SECRET_KV = "cfg:turnstile_secret";
const TURNSTILE_SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
async function turnstileGyldig(env, request, token) {
  let secret = "";
  try { secret = String((await env.ACCOUNTS_KV.get(TURNSTILE_SECRET_KV)) || "").trim(); } catch (e) { secret = ""; }
  if (!secret) return true;
  const t = String(token || "").trim();
  if (!t) return false;
  try {
    const form = new URLSearchParams();
    form.append("secret", secret);
    form.append("response", t);
    const ip = klientIp(request);
    if (ip && ip !== "ukjent") form.append("remoteip", ip);
    const res = await fetch(TURNSTILE_SITEVERIFY, { method: "POST", body: form });
    const data = await res.json().catch(() => null);
    return !!(data && data.success === true);
  } catch (e) { return false; }
}

async function getUser(env, email) {
  const raw = await env.ACCOUNTS_KV.get("user:" + email);
  if (raw) { try { return JSON.parse(raw); } catch (e) {} }
  return null;
}
async function putUser(env, user) {
  await env.ACCOUNTS_KV.put("user:" + user.email, JSON.stringify(user));
  return user;
}
/* Abonnementet fra /oppgrader lagres som user.subscription ({plan, limits}),
   mens eldre kjop skrev user.plan. Leste vi bare user.plan, sa appen aldri
   hvilket abonnement kunden har, og kunne ikke skille Start fra Proff.
   Renate 5. september 2026. */
function publicAccount(u, ekstra) {
  const sub = (u && u.subscription) || null;
  const aktiv = sub && (!sub.status || sub.status === "active");
  return Object.assign(
    {
      email: u.email,
      plan: (aktiv && sub.plan) || u.plan || "free",
      credits: u.credits || { video: 0, image: 0 },
    },
    ekstra || {}
  );
}

/* Eieren skal aldri stoppes av en lås i sitt eget produkt (CLAUDE.md i
   lme-platform). Lista ligger i _lib/eier.js, felles for hele appen. */
function erEier(env, email) {
  return erEierEpost(email, env);
}

/* Har denne kontoen full tilgang til appen?
 *
 * Tre veier inn, og de er likeverdige:
 *   1. Eier.
 *   2. Engangskjøp av appen (appKjopt), satt av grantAutopilotApp i
 *      lme-platform sin purchase-links.js når kunden har betalt.
 *   3. Et aktivt abonnement, som før.
 *
 * Kjøpet står på member:<e-post>, samme post som abonnementet, og speiles
 * til user:<e-post> hvis kontoen fantes da kjøpet skjedde. Kjøper hun FØR
 * hun har logget inn i appen første gang, finnes ikke user-posten, og da
 * er member-posten det eneste stedet. Derfor leses begge. Det er den
 * vanligste rekkefølgen: hun kjøper, så logger hun inn. */
async function tilgangFor(env, email, user) {
  if (erEier(env, email)) return { harApp: true, appKjopt: false, eier: true };
  let appKjopt = !!(user && user.appKjopt);
  let abonnement = !!(user && user.subscription && user.subscription.status === "active");
  if (!appKjopt || !abonnement) {
    try {
      const raw = await env.ACCOUNTS_KV.get("member:" + String(email).trim().toLowerCase());
      if (raw) {
        const rec = JSON.parse(raw);
        if (rec && rec.appKjopt) appKjopt = true;
        if (rec && rec.plan && rec.status === "active") abonnement = true;
      }
    } catch (e) { /* ingen member-post, eller ulesbar. Da står det vi alt vet. */ }
  }
  return { harApp: appKjopt || abonnement, appKjopt: appKjopt, eier: false };
}

/* Avsenderen kommer fra EMAIL_FROM, som før: enten "Navn <adresse>"
   eller en ren adresse. Uten EMAIL_FROM brukes appens standard. */
function avsenderFra(env) {
  const standard = { from: "noreply@lmexplorers.com", fromName: "LME Autopilot" };
  const raa = String((env && env.EMAIL_FROM) || "").trim();
  if (!raa) return standard;
  const m = raa.match(/^(.*?)\s*<([^>]+)>$/);
  if (m) return { from: m[2].trim(), fromName: m[1].trim() || standard.fromName };
  return { from: raa, fromName: standard.fromName };
}

async function sendCodeEmail(env, email, code) {
  const avs = avsenderFra(env);
  try {
    const r = await sendEpost(env, {
      to: email,
      from: avs.from,
      fromName: avs.fromName,
      subject: "Innloggingskode: " + code,
      html: `<div style="font-family:sans-serif;font-size:15px;color:#1A1A1A;">
          <p>Hei!</p><p>Koden din til LME Autopilot er:</p>
          <p style="font-size:30px;font-weight:800;letter-spacing:4px;color:#C81860;">${code}</p>
          <p style="color:#666;">Koden varer i 10 minutter. Hvis du ikke ba om den, kan du se bort fra denne e-posten.</p></div>`,
    });
    return !!(r && r.ok);
  } catch (e) { return false; }
}

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!env.ACCOUNTS_KV) return json({ error: "ACCOUNTS_KV ikke bundet i Cloudflare. Legg til KV-bindingen for å aktivere innlogging." }, 200);

  let body = {};
  try { body = await request.json(); } catch (e) { return json({ error: "bad_json" }, 400); }
  const action = body.action;

  if (action === "request") {
    const email = normEmail(body.email);
    if (!validEmail(email)) return json({ error: "Ugyldig e-postadresse." }, 200);
    /* Botsjekk foerst: er Turnstile aktivert og tokenet mangler eller
       er ugyldig, svarer vi noeytralt, noeyaktig som om koden gikk ut,
       men ingen kode lages og ingen e-post sendes. */
    if (!(await turnstileGyldig(env, request, body.turnstileToken || body["cf-turnstile-response"]))) return json({ ok: true, sent: true });
    /* Kodegrensen foerst: er den naadd, svarer vi noeytralt, noeyaktig
       som om koden gikk ut, men ingen kode lages og ingen e-post sendes. */
    const gEpost = grenseEpost(email);
    if (await kodeGrenseNaaidd(env, request, gEpost)) return json({ ok: true, sent: true });
    await kodeGrenseRegistrer(env, request, gEpost);
    const code = String(Math.floor(100000 + Math.random() * 900000));
    await env.ACCOUNTS_KV.put("code:" + email, JSON.stringify({ code, ts: Date.now() }), { expirationTtl: 600 });
    const sent = await sendCodeEmail(env, email, code);
    const out = { ok: true, sent };
    if (env.DEV_AUTH === "1") out.devCode = code; // kun for testing
    if (!sent && env.DEV_AUTH !== "1") out.note = "E-postutsending er ikke konfigurert (SES er ikke skrudd på).";
    return json(out);
  }

  if (action === "verify") {
    const email = normEmail(body.email);
    const code = String(body.code || "").trim();
    const raw = await env.ACCOUNTS_KV.get("code:" + email);
    if (!raw) return json({ error: "Koden er utløpt. Be om en ny." }, 200);
    let rec; try { rec = JSON.parse(raw); } catch (e) { rec = null; }
    if (!rec || rec.code !== code) return json({ error: "Feil kode." }, 200);
    await env.ACCOUNTS_KV.delete("code:" + email);
    let user = await getUser(env, email);
    if (!user) {
      user = { email, plan: "free", credits: { video: 0, image: 0 }, createdAt: Date.now() };
      await putUser(env, user);
    }
    const token = await makeToken(env, email);
    /* Samme tilgangsinfo som "me". Uten den ville appen staatt laast helt
       til neste gang den spurte, altsaa rett etter at kunden nettopp har
       logget inn for aa bruke det hun har kjoept. */
    const tilgang = await tilgangFor(env, email, user);
    return json({ token, account: publicAccount(user, tilgang) });
  }

  if (action === "me") {
    const email = await verifyToken(env, body.token);
    if (!email) return json({ error: "not_authenticated" }, 200);
    const user = await getUser(env, email);
    if (!user) return json({ error: "not_authenticated" }, 200);
    /* harApp forteller appen om de laaste delene skal aapnes: eier,
       engangskjoep eller abonnement. Uten dette maatte hver del ha spurt
       serveren selv. */
    const tilgang = await tilgangFor(env, email, user);
    return json({ account: publicAccount(user, tilgang) });
  }

  return json({ error: "ukjent action" }, 400);
}
