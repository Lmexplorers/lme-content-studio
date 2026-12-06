// Versjonsnummeret står fire steder, og de MÅ være like.
// Renate 6. desember 2026: "Det står hent ny utgave, men når jeg trykker
// skjer ingenting". version.json var byttet 29. september, men LME_VERSJON i
// no.html og en.html sto igjen på 5. september. Knappen hentet den nyeste
// siden, men den hadde det gamle nummeret, så meldingen kom tilbake hver gang.
// Kjør: node scripts/sjekk-versjon.mjs  (feiler hvis de ikke er like)
import { readFileSync } from "node:fs";
const les = (f) => readFileSync(new URL("../" + f, import.meta.url), "utf8");
const funn = {
  "version.json": JSON.parse(les("version.json")).versjon,
  "no.html": (les("no.html").match(/window\.LME_VERSJON = '([^']+)'/) || [])[1],
  "en.html": (les("en.html").match(/window\.LME_VERSJON = '([^']+)'/) || [])[1],
  "sw.js": (les("sw.js").match(/CACHE_VERSION = 'lme-([^']+)'/) || [])[1],
};
const verdier = new Set(Object.values(funn));
for (const [f, v] of Object.entries(funn)) console.log(f.padEnd(13), v);
if (verdier.size !== 1 || verdier.has(undefined)) {
  console.error("FEIL: versjonsnummeret er ikke likt overalt. Bytt alle fire samtidig.");
  process.exit(1);
}
console.log("OK: likt overalt.");
