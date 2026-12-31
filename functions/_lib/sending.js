/**
 * LME Autopilot — sendemodul (SES), kopi av plattformens
 * functions/_lib/sending.js i lme-platform, begrenset til SES-utgangen.
 *
 * Appen kan ikke importere fra lme-platform-repoet, saa SES-logikken
 * ligger her som en egen kopi. Den speiler plattformen noeyaktig:
 * samme KV-noekler, samme region-validering, samme SigV4-signering
 * mot SES v2, og samme MIME-bygging (Content.Raw) naar meldingen har
 * egne headere.
 *
 * Konfigurasjonen leses fra den DELTE KV-en: appens binding heter
 * ACCOUNTS_KV, men det er det samme navnerommet som plattformens
 * BUILDER_KV (se functions/_lib/forbrukslogg.js). Noeklene er satt av
 * eieren paa plattformen (/ses-nokkel) og deles av begge appene:
 *   cfg:ses_region            f.eks. eu-north-1
 *   cfg:ses_access_key_id     IAM-noekkel kun for SES-sending
 *   cfg:ses_secret_access_key hemmeligheten til noekkelen
 *   cfg:ses_aktiv             maa vaere "1" for at utgangen er paa
 *
 * Mangler noe av dette, goeres ingen kall i det hele tatt, og svaret
 * er { ok: false, via: "ses", feil: "ses_ikke_aktiv" }. Det finnes
 * ingen stille reservevei til en annen leverandoer: feiler SES,
 * feiler sendingen synlig.
 *
 * Meldinger uten egne headere sendes med Content.Simple. Har
 * meldingen egne headere (headers), bygges i stedet en komplett
 * MIME-melding som sendes med Content.Raw, slik at blant annet
 * List-Unsubscribe og List-Unsubscribe-Post (RFC 8058) kommer med.
 *
 * Bruk:
 *   import { sendEpost } from "../_lib/sending.js";
 *   const r = await sendEpost(env, {
 *     to: "kunde@example.com",
 *     from: "noreply@lmexplorers.com", fromName: "LME Autopilot",
 *     subject: "Emne", html: "<p>...</p>", text: "...",
 *     // valgfrie: replyTo, replyToName, tag, headers
 *   });
 *   // r = { ok, via: "ses", status } eller { ok: false, via: "ses", feil }
 *
 * Loggene sier bare hvilken utgang som ble brukt og om det gikk bra.
 * Aldri mottaker, emne eller innhold: emnet paa en kodemail inneholder
 * selve koden, og den skal ikke i noen logg.
 */

const STANDARD_AVSENDER = "noreply@lmexplorers.com";
const STANDARD_AVSENDER_NAVN = "LME Autopilot";

function loggLinje(via, ok, status) {
  try {
    console.log("[sending] via=" + via + " ok=" + (ok ? "true" : "false") + (status ? " status=" + status : ""));
  } catch (e) { /* logging skal aldri velte en utsending */ }
}

/* Den delte KV-en: ACCOUNTS_KV i denne appen, BUILDER_KV paa
   plattformen, samme navnerom. */
function deltKv(env) {
  if (!env) return null;
  return env.ACCOUNTS_KV || env.BUILDER_KV || null;
}

/* Leser SES-konfigurasjonen fra KV. Returnerer null til alt er paa
   plass, saa en halvferdig konfigurasjon aldri kan sende noe. */
async function sesKonfig(env) {
  const kv = deltKv(env);
  if (!kv) return null;
  let region, accessKeyId, secretAccessKey, aktiv;
  try {
    region = await kv.get("cfg:ses_region");
    accessKeyId = await kv.get("cfg:ses_access_key_id");
    secretAccessKey = await kv.get("cfg:ses_secret_access_key");
    aktiv = await kv.get("cfg:ses_aktiv");
  } catch (e) { return null; }
  if (!region || !accessKeyId || !secretAccessKey || String(aktiv || "").trim() !== "1") return null;
  region = String(region).trim();
  /* Region skal vaere et AWS-regionsnavn (eu-central-1, us-east-1 osv.),
     ikke en URL eller fri tekst: den gaar inn i vertsnavnet. */
  if (!/^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(region)) return null;
  return {
    region,
    accessKeyId: String(accessKeyId).trim(),
    secretAccessKey: String(secretAccessKey).trim(),
  };
}

/* --- AWS Signature Version 4, ren WebCrypto (Workers-kompatibel) --- */

const tekstKoder = new TextEncoder();

function tilHex(buffer) {
  const bytes = new Uint8Array(buffer);
  let ut = "";
  for (let i = 0; i < bytes.length; i++) ut += bytes[i].toString(16).padStart(2, "0");
  return ut;
}

async function sha256Hex(tekst) {
  return tilHex(await crypto.subtle.digest("SHA-256", tekstKoder.encode(tekst)));
}

async function hmacSha256(noekkelBytes, tekst) {
  const noekkel = await crypto.subtle.importKey("raw", noekkelBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", noekkel, tekstKoder.encode(tekst)));
}

/* Signerer en forespørsel mot SES v2 og returnerer headere pluss den
   kanoniske informasjonen testen trenger. Tidsstempelet kan gis inn
   (dato) for deterministiske tester; i drift brukes naa. */
async function sesSigner(konfig, kroppStreng, dato) {
  const vert = "email." + konfig.region + ".amazonaws.com";
  const sti = "/v2/email/outbound-emails";
  const naa = dato || new Date();
  const amzDato = naa.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const datoStempel = amzDato.slice(0, 8);
  const nyttelastHash = await sha256Hex(kroppStreng);
  const signerteHeadere = "content-type;host;x-amz-date";
  const kanoniskeHeadere =
    "content-type:application/json\n" +
    "host:" + vert + "\n" +
    "x-amz-date:" + amzDato + "\n";
  const kanoniskForespoersel =
    "POST\n" + sti + "\n\n" + kanoniskeHeadere + "\n" + signerteHeadere + "\n" + nyttelastHash;
  const omfang = datoStempel + "/" + konfig.region + "/ses/aws4_request";
  const strengAaSigne =
    "AWS4-HMAC-SHA256\n" + amzDato + "\n" + omfang + "\n" + (await sha256Hex(kanoniskForespoersel));
  let k = await hmacSha256(tekstKoder.encode("AWS4" + konfig.secretAccessKey), datoStempel);
  k = await hmacSha256(k, konfig.region);
  k = await hmacSha256(k, "ses");
  k = await hmacSha256(k, "aws4_request");
  const signatur = tilHex(await hmacSha256(k, strengAaSigne));
  const authorization =
    "AWS4-HMAC-SHA256 Credential=" + konfig.accessKeyId + "/" + omfang +
    ", SignedHeaders=" + signerteHeadere + ", Signature=" + signatur;
  return {
    url: "https://" + vert + sti,
    headere: {
      Authorization: authorization,
      "Content-Type": "application/json",
      "X-Amz-Date": amzDato,
    },
  };
}

/* --- MIME-bygging for SES Content.Raw ---
   Content.Simple i SES v2 tar ikke egne headere. Meldinger som har
   headere (minst List-Unsubscribe og List-Unsubscribe-Post, RFC 8058),
   sendes derfor som en komplett MIME-melding i Content.Raw i stedet. */

function base64AvBytes(bytes) {
  let bin = "";
  const BIT = 0x8000;
  for (let i = 0; i < bytes.length; i += BIT) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + BIT));
  }
  return btoa(bin);
}

function base64AvTekst(s) {
  return base64AvBytes(tekstKoder.encode(String(s == null ? "" : s)));
}

/* Fjerner linjeskift fra en headerverdi, saa ingen kan smugle inn egne
   headere via emne, navn eller en headerverdi. */
function rensHeaderVerdi(v) {
  return String(v == null ? "" : v).replace(/[\r\n]+/g, " ").trim();
}

/* RFC 2047: verdier med ikke-ASCII (norske bokstaver, emoji) kodes som
   B-kodede ord. Rene ASCII-verdier gaar uroert. Lange verdier deles i
   flere kodede ord, aldri midt i en UTF-8-sekvens. */
function kodHeaderVerdi(v) {
  const s = rensHeaderVerdi(v);
  if (/^[\x20-\x7E]*$/.test(s)) return s;
  const bytes = tekstKoder.encode(s);
  const ord = [];
  let start = 0;
  while (start < bytes.length) {
    let slutt = Math.min(start + 30, bytes.length);
    while (slutt > start && slutt < bytes.length && (bytes[slutt] & 0xC0) === 0x80) slutt--;
    ord.push("=?UTF-8?B?" + base64AvBytes(bytes.slice(start, slutt)) + "?=");
    start = slutt;
  }
  return ord.join("\r\n ");
}

function formaterAdresse(navn, epost) {
  const e = rensHeaderVerdi(epost);
  if (!navn) return e;
  return kodHeaderVerdi(navn) + " <" + e + ">";
}

/* Headere modulen setter selv, eller som ikke skal kunne overstyres
   utenfra. Droppes fra m.headers naar MIME-meldingen bygges. */
const RESERVERTE_HEADERE = new Set([
  "from", "to", "cc", "bcc", "subject", "reply-to", "date", "message-id",
  "content-type", "content-transfer-encoding", "mime-version",
]);

function harEgnaHeadere(m) {
  if (!m.headers || typeof m.headers !== "object") return false;
  return Object.keys(m.headers).some((k) => {
    const navn = String(k).trim().toLowerCase();
    return navn && !RESERVERTE_HEADERE.has(navn) && rensHeaderVerdi(m.headers[k]) !== "";
  });
}

/* Bygger en komplett MIME-melding (multipart/alternative, tekst + HTML,
   alt UTF-8) fra modulens vanlige meldingsform, med m.headers som egne
   headere. Returnerer meldingen som streng med CRLF-linjeskift. */
function byggMime(m) {
  const fraNavn = m.fromName || STANDARD_AVSENDER_NAVN;
  const fra = m.from || STANDARD_AVSENDER;
  const grense = "lme-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12);
  const linjer = [];
  linjer.push("From: " + formaterAdresse(fraNavn, fra));
  linjer.push("To: " + formaterAdresse(m.toName, m.to));
  if (m.replyTo) linjer.push("Reply-To: " + formaterAdresse(m.replyToName, m.replyTo));
  linjer.push("Subject: " + kodHeaderVerdi(m.subject));
  const headere = (m.headers && typeof m.headers === "object") ? m.headers : {};
  for (const navn of Object.keys(headere)) {
    const rentNavn = String(navn).replace(/[^A-Za-z0-9-]/g, "");
    if (!rentNavn || RESERVERTE_HEADERE.has(rentNavn.toLowerCase())) continue;
    const verdi = rensHeaderVerdi(headere[navn]);
    if (!verdi) continue;
    linjer.push(rentNavn + ": " + verdi);
  }
  linjer.push("MIME-Version: 1.0");
  linjer.push("Content-Type: multipart/alternative; boundary=\"" + grense + "\"");
  let ut = linjer.join("\r\n") + "\r\n\r\n";
  const deler = [];
  if (m.text || !m.html) deler.push(["text/plain", m.text || ""]);
  if (m.html) deler.push(["text/html", m.html]);
  for (const del of deler) {
    ut += "--" + grense + "\r\n";
    ut += "Content-Type: " + del[0] + "; charset=UTF-8\r\n";
    ut += "Content-Transfer-Encoding: base64\r\n\r\n";
    const b64 = base64AvTekst(del[1]);
    for (let i = 0; i < b64.length; i += 76) ut += b64.slice(i, i + 76) + "\r\n";
  }
  ut += "--" + grense + "--\r\n";
  return ut;
}

async function sendViaSes(env, m) {
  const konfig = await sesKonfig(env);
  if (!konfig) {
    /* Av eller ufullstendig konfigurert: ingen kall, ingen sending. */
    loggLinje("ses", false, null);
    return { ok: false, via: "ses", feil: "ses_ikke_aktiv" };
  }
  const fraNavn = m.fromName || STANDARD_AVSENDER_NAVN;
  const fra = m.from || STANDARD_AVSENDER;
  let kropp;
  if (harEgnaHeadere(m)) {
    /* Egne headere (f.eks. List-Unsubscribe) krever Content.Raw med en
       komplett MIME-melding; Content.Simple tar dem ikke. */
    kropp = {
      FromEmailAddress: fraNavn + " <" + fra + ">",
      Destination: { ToAddresses: [m.to] },
      Content: { Raw: { Data: base64AvTekst(byggMime(m)) } },
    };
  } else {
    const enkel = {
      Subject: { Data: m.subject, Charset: "UTF-8" },
      Body: {},
    };
    if (m.html) enkel.Body.Html = { Data: m.html, Charset: "UTF-8" };
    if (m.text) enkel.Body.Text = { Data: m.text, Charset: "UTF-8" };
    kropp = {
      FromEmailAddress: fraNavn + " <" + fra + ">",
      Destination: { ToAddresses: [m.to] },
      Content: { Simple: enkel },
    };
  }
  if (m.replyTo) kropp.ReplyToAddresses = [m.replyTo];
  if (m.tag) kropp.EmailTags = [{ Name: "tag", Value: String(m.tag) }];
  const kroppStreng = JSON.stringify(kropp);
  let signert;
  try {
    signert = await sesSigner(konfig, kroppStreng);
  } catch (e) {
    loggLinje("ses", false, null);
    return { ok: false, via: "ses", feil: "signering" };
  }
  let res;
  try {
    res = await fetch(signert.url, {
      method: "POST",
      headers: signert.headere,
      body: kroppStreng,
    });
  } catch (e) {
    loggLinje("ses", false, null);
    return { ok: false, via: "ses", feil: "nettverk" };
  }
  loggLinje("ses", res.ok, res.status);
  return { ok: res.ok, via: "ses", status: res.status };
}

/**
 * Sender en e-post via Amazon SES, den eneste utgangen i denne appen.
 * Utgangen er helt av til de fire SES-noeklene er satt i den delte
 * KV-en og cfg:ses_aktiv er "1". Returnerer
 * { ok, via: "ses", status?, feil? } og kaster aldri.
 */
export async function sendEpost(env, melding) {
  const m = melding || {};
  if (!m.to || !m.subject) return { ok: false, via: "ses", feil: "mangler_mottaker_eller_emne" };
  if (m.via && m.via !== "ses") return { ok: false, via: m.via, feil: "utgang_finnes_ikke_i_autopilot" };
  return sendViaSes(env, m);
}

/* Er SES-utgangen fullt konfigurert og paa? Brukes av kode som vil
   vite status uten aa sende noe. */
export async function sesErAktiv(env) {
  return (await sesKonfig(env)) !== null;
}
