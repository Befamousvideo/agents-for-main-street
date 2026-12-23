#!/usr/bin/env node
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, extname } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("..", import.meta.url));
const {
  HIGGSFIELD_AFFILIATE_URL,
  AFFILIATE_DISCLOSURE,
  isAffiliateUrl,
  externalRel,
  tokenizeLinks
} = require("../app/affiliates.js");
const ga = require("../app/ga.js");
const siteMetadata = require("../app/site-metadata.js");
const {
  DISCLAIMER,
  NOT_COVERED_TEXT,
  CONFIRM_AMBIGUOUS,
  FARMWORKERS_NOTE,
  NEXT_OUTSIDE_LABEL,
  LIKELY_CLOSED_LIST_SUFFIX,
  SOURCE_LINKS,
  COUNTIES,
  checkCourtDay,
  holidaysInWindow,
  nextBusinessDay,
  outputHasForbidden
} = require("../app/tools/ca-court-holidays/holidays.js");
const site = require("../content/site.json");
const courtHolidays = require("../content/ca-court-holidays.json");
const tax = require("../content/taxonomy.json");
const llms = require("../app/llms-lib.js");

const args = new Set(process.argv.slice(2));
const lintOnly = args.has("--lint");
const typecheckOnly = args.has("--typecheck");
const piiBuildOnly = args.has("--pii-build");
let failed = 0;
function ok(msg) { console.log("ok  " + msg); }
function fail(msg) { failed++; console.error("FAIL  " + msg); }

function walk(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".next" || name === ".git") continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, acc);
    else acc.push(p);
  }
  return acc;
}

function syntaxCheck() {
  const files = walk(root).filter(p => [".js", ".mjs"].includes(extname(p)) && !p.includes("/scripts/check.mjs"));
  for (const f of files) {
    try { execFileSync(process.execPath, ["--check", f], { stdio: "pipe" }); }
    catch (e) { fail("syntax " + f.replace(root, "") + " " + (e.stderr || e.message).toString().trim()); continue; }
  }
  ok(`syntax-check ${files.length} js files`);
}

function unitAffiliate() {
  if (!isAffiliateUrl(HIGGSFIELD_AFFILIATE_URL)) fail("affiliate URL should be detected");
  else ok("affiliate URL detected");
  if (isAffiliateUrl("https://higgsfield.ai/")) fail("citation URL must not be marked affiliate");
  else ok("citation URL is not affiliate");
  if (externalRel(HIGGSFIELD_AFFILIATE_URL) !== "sponsored nofollow noopener") fail("affiliate rel");
  else ok("affiliate rel is sponsored nofollow noopener");
  if (externalRel("https://higgsfield.ai/") !== "noopener") fail("citation rel");
  else ok("citation rel is noopener");
  const md = tokenizeLinks("Try [Higgsfield](https://higgsfield.ai?fpr=vincent-116c2b) today.");
  const link = md.find(t => t.type === "link");
  if (!link || link.text !== "Higgsfield" || link.href !== HIGGSFIELD_AFFILIATE_URL) fail("markdown tokenize " + JSON.stringify(md));
  else ok("markdown affiliate link tokenized");
  const bare = tokenizeLinks("See https://higgsfield.ai/ for the source.");
  if (!bare.some(t => t.type === "link" && t.href === "https://higgsfield.ai/" && !isAffiliateUrl(t.href))) fail("bare citation tokenize");
  else ok("bare citation URL tokenized");
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE = /(?:\+1[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?)\d{3}[\s.-]\d{4}/g;
const CARD_RE = /\b(?:\d[ -]*?){13,19}\b/g;
const ALLOWED_EMAIL_RE = /@(?:example|agentsformainstreet|storentech)\.com$/i;
const ALLOWED_PHONE = new Set(["(949) 555-1234"]);
const B64_RE = /[A-Za-z0-9+/]{16,}={0,2}/g;
const HEX_RE = /\b(?:[0-9a-fA-F]{2}){8,64}\b/g;
const FROM_CHAR_RE = /(?:String\.)?fromCharCode\s*\(([\d\s,]+)\)/g;

function allowedEmail(e) {
  return ALLOWED_EMAIL_RE.test(String(e || "").trim());
}

function emailsInDecoded(raw) {
  const s = String(raw || "").replace(/[\u0000-\u001f]+/g, "").trim();
  if (!s || s.length > 80 || !/^[ -~]+$/.test(s)) return [];
  const m = s.match(/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/);
  return m ? [m[0]] : [];
}

function encodedEmails(text) {
  const found = [];
  for (const tok of text.match(B64_RE) || []) {
    if (tok.length % 4) continue;
    try { found.push(...emailsInDecoded(Buffer.from(tok, "base64").toString("utf8"))); }
    catch {}
  }
  for (const tok of text.match(HEX_RE) || []) {
    if (tok.length % 2) continue;
    try { found.push(...emailsInDecoded(Buffer.from(tok, "hex").toString("utf8"))); }
    catch {}
  }
  for (const m of text.matchAll(FROM_CHAR_RE)) {
    const codes = m[1].split(",").map(n => Number(n.trim())).filter(n => Number.isInteger(n) && n >= 0 && n <= 0x10ffff);
    if (!codes.length) continue;
    try { found.push(...emailsInDecoded(String.fromCharCode(...codes))); }
    catch {}
  }
  return [...new Set(found)];
}

function scanPii(label, text, { allowExisting = false } = {}) {
  const stripped = text.replace(/https?:\/\/[^\s"'<>]+/g, " ");
  const emails = [...new Set((stripped.match(EMAIL_RE) || []))];
  const phones = [...new Set((stripped.match(PHONE_RE) || []))];
  const cards = [...new Set((stripped.match(CARD_RE) || []))];
  const extraEmail = allowExisting ? emails.filter(e => !allowedEmail(e)) : emails;
  const extraPhone = allowExisting ? phones.filter(p => !ALLOWED_PHONE.has(p)) : phones;
  const extraCard = cards.filter(c => {
    const digits = c.replace(/\D/g, "");
    return digits.length >= 13 && digits.length <= 19 && !/^0+$/.test(digits);
  });
  const extraEncoded = encodedEmails(stripped);
  if (extraEmail.length) fail(`${label} emails: ${extraEmail.join(", ")}`);
  else ok(`${label} no unexpected emails`);
  if (extraEncoded.length) fail(`${label} encoded emails`);
  else ok(`${label} no encoded emails`);
  if (extraPhone.length) fail(`${label} phones: ${extraPhone.join(", ")}`);
  else ok(`${label} no unexpected phones`);
  if (extraCard.length) fail(`${label} card-like: ${extraCard.join(", ")}`);
  else ok(`${label} no payment PAN`);
}

function contentChecks() {
  const recipe = site.pages.find(p => p.path === "/industries/local-business/make-15-second-ai-video-ad");
  if (!recipe) { fail("recipe page missing"); return; }
  ok("recipe page exists");
  if (recipe.title !== "Make a 15-second AI video ad") fail("recipe title");
  else ok("recipe title");
  if (recipe.group !== "recipes" || !recipe.steps?.length) fail("recipe format");
  else ok("recipe has steps");
  const blob = JSON.stringify(recipe);
  if (!blob.includes(HIGGSFIELD_AFFILIATE_URL)) fail("recipe missing affiliate URL");
  else ok("recipe has affiliate URL");
  if (!blob.includes(AFFILIATE_DISCLOSURE)) fail("recipe missing disclosure");
  else ok("recipe has disclosure");
  const need = (recipe.blocks || []).find(b => b.h === "What you need");
  if (!need || need.p?.[0] !== AFFILIATE_DISCLOSURE) fail("disclosure must be What you need p[0]");
  else ok("disclosure is before the affiliate link");
  if (!need?.p?.[1]?.includes(HIGGSFIELD_AFFILIATE_URL)) fail("affiliate link must be What you need p[1]");
  else ok("affiliate link is What you need p[1]");
  if (/\b(coupon|discount|% off|promo code)\b/i.test(blob)) fail("recipe has coupon/discount wording");
  else ok("recipe has no coupon/discount wording");
  scanPii("new recipe", blob, { allowExisting: false });
}

function fakeDoc() {
  const nodes = [];
  return {
    getElementById: (id) => nodes.find(n => n.id === id) || null,
    createElement: () => ({ id: "", async: false, src: "" }),
    head: { appendChild(n) { nodes.push(n); return n; } },
    nodes
  };
}

function isArgs(x) {
  return x && !Array.isArray(x) && Object.prototype.toString.call(x) === "[object Arguments]";
}

function unitGtag() {
  const now = new Date("2026-11-13T00:00:00.000Z");
  const denied = {};
  const deniedDoc = fakeDoc();
  const deniedResult = ga.startGoogleAnalytics(denied, deniedDoc, { consent: ga.CONSENT_DENIED, id: "G-ECB8CXZGD7", now });
  if (deniedResult.started || denied.dataLayer || denied.gtag || deniedDoc.nodes.length) fail("gtag must not start without consent");
  else ok("gtag does not start when consent is denied");

  const unset = {};
  const unsetResult = ga.startGoogleAnalytics(unset, fakeDoc(), { consent: "unset", id: "G-ECB8CXZGD7", now });
  if (unsetResult.started || unset.dataLayer) fail("gtag must not start before a consent choice");
  else ok("gtag does not start before consent");

  const win = {};
  const doc = fakeDoc();
  const result = ga.startGoogleAnalytics(win, doc, { consent: ga.CONSENT_GRANTED, id: "G-ECB8CXZGD7", now });
  if (!result.started) fail("gtag should start after consent");
  else ok("gtag starts after consent");

  const layer = result.dataLayer;
  if (!layer || layer.length < 3) fail("gtag dataLayer missing consent/js/config");
  else {
    const [consentCmd, jsCmd, configCmd] = layer;
    if (!isArgs(consentCmd) || !isArgs(jsCmd) || !isArgs(configCmd)) fail("gtag pushes must be Arguments objects");
    else ok("gtag consent/js/config pushes are Arguments objects");
    const flags = consentCmd[2] || {};
    if (consentCmd[0] !== "consent" || consentCmd[1] !== "default"
      || flags.ad_storage !== "denied" || flags.ad_user_data !== "denied"
      || flags.ad_personalization !== "denied" || flags.analytics_storage !== "granted") fail("gtag consent default values");
    else ok("gtag consent default precedes js/config with denied ads and granted analytics");
    if (jsCmd[0] !== "js" || !(jsCmd[1] instanceof Date) || jsCmd[1] !== now) fail("gtag js command shape");
    else ok("gtag js command then Date");
    const cfg = configCmd[2] || {};
    if (configCmd[0] !== "config" || configCmd[1] !== "G-ECB8CXZGD7") fail("gtag config command shape");
    else ok("gtag config command then measurement ID");
    if (cfg.allow_google_signals !== false || cfg.allow_ad_personalization_signals !== false) fail("gtag config must deny Google signals and ad personalization");
    else ok("gtag config sets allow_google_signals and allow_ad_personalization_signals false");
  }

  const gtagSrc = doc.nodes.find(n => n.src && n.src.includes("googletagmanager.com/gtag/js"));
  if (!gtagSrc || !gtagSrc.src.includes("G-ECB8CXZGD7")) fail("gtag.js script not loaded after consent");
  else ok("gtag.js script loads after consent");

  if (ga.measurementId({}) !== "G-ECB8CXZGD7") fail("GA fallback ID");
  else ok("GA fallback ID is G-ECB8CXZGD7");
  if (ga.measurementId({ NEXT_PUBLIC_GA_ID: "G-CUSTOM" }) !== "G-CUSTOM") fail("GA env override");
  else ok("NEXT_PUBLIC_GA_ID overrides fallback");

  const beforeDeny = layer.length;
  const deniedLater = ga.denyAnalytics(win);
  const updateCmd = layer[layer.length - 1];
  if (!deniedLater.updated || layer.length !== beforeDeny + 1) fail("Decline after Allow must update gtag consent");
  else if (!isArgs(updateCmd) || updateCmd[0] !== "consent" || updateCmd[1] !== "update" || updateCmd[2]?.analytics_storage !== "denied") fail("gtag consent update must deny analytics_storage");
  else ok("Decline after Allow calls gtag consent update with analytics_storage denied");
  if (ga.denyAnalytics({}).updated) fail("denyAnalytics must no-op when gtag is missing");
  else ok("denyAnalytics is a no-op when gtag does not exist");
}

function memoryStore() {
  const data = Object.create(null);
  return {
    getItem: k => Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null,
    setItem: (k, v) => { data[k] = String(v); },
    removeItem: k => { delete data[k]; }
  };
}

function unitCookieSettings() {
  const store = memoryStore();
  ga.writeConsent(store, ga.CONSENT_GRANTED);
  if (ga.readConsent(store) !== ga.CONSENT_GRANTED) fail("consent store write");
  const events = [];
  const target = { dispatchEvent(e) { events.push(e.type); return true; } };
  ga.reopenConsentBar(store, target);
  if (ga.readConsent(store) !== null) fail("Cookie settings must clear the saved choice");
  else ok("Cookie settings clears the saved choice");
  if (!events.includes(ga.CONSENT_RESET_EVENT)) fail("Cookie settings must emit the reset event to re-show the bar");
  else ok("Cookie settings re-shows the bar");

  const boom = {
    getItem() { throw new Error("blocked"); },
    setItem() { throw new Error("blocked"); },
    removeItem() { throw new Error("blocked"); }
  };
  try {
    ga.writeConsent(boom, ga.CONSENT_GRANTED);
    ga.readConsent(boom);
    ga.clearConsent(boom);
    ok("consent storage errors are caught");
  } catch {
    fail("consent storage must not throw");
  }

  const layout = readFileSync(join(root, "app/layout.js"), "utf8");
  if (!layout.includes("<CookieSettings />") || !layout.includes("RSS</a> · <CookieSettings")) fail("footer must include Cookie settings button");
  else ok("footer Cookie settings button is next to the footer links");
  const bar = readFileSync(join(root, "app/AnalyticsConsent.js"), "utf8");
  if (!bar.includes('role="region"')) fail("consent bar must use role=region");
  else ok("consent bar uses role=region");
  if (!bar.includes(">Analytics<") && !/cookie-title">Analytics</.test(bar)) fail("consent bar title must be Analytics");
  else ok("consent bar title is Analytics");
  if (!bar.includes("Vercel") || !bar.includes("cookieless, aggregated analytics and performance measurement run on every page")) fail("consent bar must mention ungated Vercel analytics");
  else ok("consent bar mentions Vercel cookieless analytics");
  if (!bar.includes("ga.denyAnalytics(window)")) fail("decide() must call denyAnalytics on Decline");
  else ok("decide() denies analytics_storage when gtag exists");
}

function unitVerification() {
  const absent = siteMetadata.googleVerification({});
  const absentMeta = siteMetadata.googleVerificationMeta({});
  if (absent !== undefined || absentMeta !== null) fail("verification meta must be absent when env is unset");
  else ok("verification meta absent when env is unset");

  const token = "test-gsc-token";
  const present = siteMetadata.googleVerification({ NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION: token });
  const presentMeta = siteMetadata.googleVerificationMeta({ NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION: token });
  if (!present || present.google !== token) fail("verification.google should use the env value");
  else ok("verification.google set from env");
  if (!presentMeta || presentMeta.name !== "google-site-verification" || presentMeta.content !== token) fail("verification meta should render when env is set");
  else ok("verification meta renders when env is set");

  const layout = readFileSync(join(root, "app/layout.js"), "utf8");
  if (!layout.includes("siteMetadata.googleVerification()") || !/verification \? \{ verification \}/.test(layout)) fail("layout must use metadata.verification.google only when set");
  else ok("layout wires Next.js metadata.verification.google");

  const privacy = site.static.find(p => p.path === "/privacy");
  const privacyText = JSON.stringify(privacy || {});
  if (!/Google Analytics/.test(privacyText)) fail("privacy page must mention Google Analytics");
  else ok("privacy page mentions Google Analytics");
  const cookies = (privacy?.blocks || []).find(b => b.h === "Cookies, analytics, Do Not Track, and other tracking");
  const p = cookies?.p || [];
  if (!p[1]?.includes("tool_result") || !p[1]?.includes("ca-court-holidays")) fail("privacy must disclose the court-checker tool_result event");
  else ok("privacy discloses the court-checker tool_result event");
  if (!p[2]?.includes("_ga") || !p[2]?.includes("_ga_<ID>") || !p[2]?.includes("afms-analytics-consent") || !p[2]?.includes("https://www.google.com/policies/privacy/partners/") || /`/.test(p[2])) fail("privacy B2 cookies/partners wording");
  else ok("privacy names _ga cookies, localStorage key, and Google partners link");
  if (p[3] !== "Advertising-related signals (ad_storage, ad_user_data and ad_personalization) stay denied, even after you allow analytics, and we do not turn on Google Analytics advertising features.") fail("privacy B3 advertising-signals sentence");
  else ok("privacy discloses advertising signals stay denied");
  if (p[4] !== "To change your choice later, use Cookie settings in the footer. If you switch to Decline, Google Analytics stops loading on later page views; cookies Google already set stay until you clear them in your browser.") fail("privacy B4 Cookie settings sentence");
  else ok("privacy explains Cookie settings");
  if (!p[7]?.includes("runs with advertising features and Google signals turned off") || /aside from Google Analytics/.test(p[7] || "")) fail("privacy B5 cross-site sentence");
  else ok("privacy cross-site sentence matches Lexy B5");
}

function walkHtml(dir, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walkHtml(p, acc);
    else if (name.endsWith(".html")) acc.push(p);
  }
  return acc;
}

function builtPii() {
  const nextDir = join(root, ".next");
  if (!existsSync(nextDir)) {
    fail("built pii: .next missing; run next build first");
    return;
  }
  const htmlFiles = walkHtml(join(nextDir, "server"));
  if (!htmlFiles.length) {
    fail("built pii: no HTML in .next/server");
    return;
  }
  ok(`built pii scanning ${htmlFiles.length} HTML files`);
  let combined = "";
  for (const f of htmlFiles) {
    const text = readFileSync(f, "utf8");
    combined += text + "\n";
    scanPii("built " + f.slice(root.length), text, { allowExisting: true });
  }
  if (/google-site-verification/i.test(combined) && !process.env.NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION) fail("built HTML must omit google-site-verification when env is unset");
  else ok("built HTML omits google-site-verification when env is unset");

  const privacyHtmlPath = join(nextDir, "server/app/privacy.html");
  if (!existsSync(privacyHtmlPath)) fail("built pii: privacy.html missing");
  else {
    const privacyHtml = readFileSync(privacyHtmlPath, "utf8");
    if (!privacyHtml.includes("_ga") || !privacyHtml.includes("afms-analytics-consent")) fail("built /privacy must name _ga cookies and the consent key");
    else if (privacyHtml.includes("`_ga") || privacyHtml.includes("`afms-analytics-consent") || /`_ga_/.test(privacyHtml)) fail("built /privacy must not show literal backticks around cookie names");
    else ok("built /privacy has no literal backticks around _ga / afms-analytics-consent");
  }
}

function unitCourtHolidays() {
  const xmas = checkCourtDay("2026-12-25", courtHolidays);
  if (!xmas.ok || !xmas.closed) fail("2026-12-25 should be closed");
  else ok("2026-12-25 is closed");
  if (xmas.nextBusinessDay !== "2026-12-28") fail("2026-12-25 next business day " + xmas.nextBusinessDay);
  else ok("2026-12-25 next business day is 2026-12-28");
  if (xmas.holidayName !== "Christmas Day") fail("2026-12-25 holiday name");
  else ok("2026-12-25 is Christmas Day");
  const xmasNear = (xmas.nearby || []).map(h => h.date).sort();
  const expectXmasNear = ["2026-12-25", "2027-01-01"];
  if (xmasNear.join(",") !== expectXmasNear.join(",")) fail("2026-12-25 nearby " + xmasNear.join(","));
  else ok("2026-12-25 +/-14 day holiday list");

  const sat = checkCourtDay("2026-12-26", courtHolidays);
  if (!sat.ok || !sat.closed || !sat.weekend) fail("weekend should be closed");
  else ok("weekend date is closed");
  if (sat.nextBusinessDay !== "2026-12-28") fail("weekend next business day " + sat.nextBusinessDay);
  else ok("weekend next business day is 2026-12-28");

  const open = checkCourtDay("2026-03-04", courtHolidays);
  if (!open.ok || open.closed || open.likelyClosed || open.notCovered) fail("ordinary weekday should not be a court holiday");
  else ok("ordinary weekday is not a court holiday");
  if (open.status !== "Not a court holiday: " + open.dateLabel) fail("ordinary weekday status " + open.status);
  else ok("ordinary weekday uses Not a court holiday label");
  if (open.reason !== "Not a weekend or a published statewide court holiday.") fail("ordinary weekday reason");
  else ok("ordinary weekday reason");
  if (open.nextBusinessDay !== "2026-03-05") fail("ordinary weekday next " + open.nextBusinessDay);
  else ok("ordinary weekday next business day");

  const around = holidaysInWindow("2026-11-20", courtHolidays, 14).map(h => h.date);
  const expectAround = ["2026-11-11", "2026-11-26", "2026-11-27"];
  if (around.join(",") !== expectAround.join(",")) fail("+/-14 list " + around.join(","));
  else ok("+/-14 day list around 2026-11-20");

  const empty = holidaysInWindow("2026-04-15", courtHolidays, 14);
  if (empty.length) fail("2026-04-15 should have no nearby holidays");
  else ok("empty +/-14 list on ordinary mid-April date");

  if (COUNTIES.length !== 58) fail("expected 58 CA counties, got " + COUNTIES.length);
  else ok("58 California counties for link-out");

  const withCounty = checkCourtDay("2026-03-04", courtHolidays, "Los Angeles");
  if (withCounty.county !== "Los Angeles" || withCounty.closed) fail("county should be display-only");
  else ok("county is display/link-out only");

  const amb = (courtHolidays.ambiguous || []).some(a => a.date === "2027-12-31");
  const listed = (courtHolidays.holidays || []).some(h => h.date === "2027-12-31");
  if (!amb || listed) fail("2027-12-31 must be marked ambiguous, not a holiday");
  else ok("2027-12-31 is recorded as ambiguous, not a holiday");
  const nyeEve = checkCourtDay("2027-12-31", courtHolidays);
  if (!nyeEve.ok || nyeEve.closed || nyeEve.holidayName) fail("2027-12-31 must not be a published statewide holiday");
  else ok("2027-12-31 is not in holidays[]");
  if (!nyeEve.likelyClosed || nyeEve.status !== "Likely closed: New Year's Day 2028 (observed)") fail("2027-12-31 status " + nyeEve.status);
  else ok("2027-12-31 is Likely closed: New Year's Day 2028 (observed)");
  if (nyeEve.reason !== courtHolidays.ambiguous[0].detail) fail("2027-12-31 detail text");
  else ok("2027-12-31 uses Lexy detail text");
  if (nyeEve.confirmCaveat !== CONFIRM_AMBIGUOUS) fail("2027-12-31 confirm caveat");
  else ok("2027-12-31 confirm-with-court caveat");
  if (nextBusinessDay("2027-12-30", courtHolidays) === "2027-12-31") fail("next day after 2027-12-30 must skip ambiguous 12/31");
  else ok("nextBusinessDay skips 2027-12-31");
  const dec30 = checkCourtDay("2027-12-30", courtHolidays);
  if (dec30.nextBusinessDay === "2027-12-31") fail("2027-12-30 next should not be 12/31");
  else ok("2027-12-30 next is " + dec30.nextBusinessDay);
  if (!dec30.nextOutsideCoverage) fail("2027-12-30 next should be outside 2026–2027 coverage");
  else ok("2027-12-30 next is labeled as outside coverage");
  if (NEXT_OUTSIDE_LABEL !== "Next weekday that is not a weekend, a listed 2026–2027 holiday, or a date marked likely closed (2028 court holidays are not in this checker yet)") fail("NEXT_OUTSIDE_LABEL text");
  else ok("NEXT_OUTSIDE_LABEL is Lexy R2 wording");
  if (dec30.nextOutsideLabel !== NEXT_OUTSIDE_LABEL) fail("2027-12-30 next-outside label");
  else ok("2027-12-30 uses NEXT_OUTSIDE_LABEL");
  const likelyList = "Friday, December 31, 2027 — New Year's Day 2028 (observed)" + LIKELY_CLOSED_LIST_SUFFIX;
  if (!(dec30.nearby || []).some(h => h.listText === likelyList && h.likelyClosed)) fail("2027-12-30 nearby missing likely-closed 12/31: " + (dec30.nearby || []).map(h => h.listText).join(" | "));
  else ok("2027-12-30 ±14 list includes likely-closed 12/31");
  const dec20 = checkCourtDay("2027-12-20", courtHolidays);
  if (!(dec20.nearby || []).some(h => h.listText === likelyList && h.likelyClosed)) fail("2027-12-20 nearby missing likely-closed 12/31");
  else ok("2027-12-20 ±14 list includes likely-closed 12/31");

  const xmas25 = checkCourtDay("2025-12-25", courtHolidays);
  if (!xmas25.notCovered || xmas25.closed || xmas25.status !== "Not covered") fail("2025-12-25 should be Not covered, not Open");
  else ok("2025-12-25 is Not covered");
  if (xmas25.reason !== NOT_COVERED_TEXT) fail("2025-12-25 coverage text");
  else ok("2025-12-25 uses Lexy Not-covered text");
  if (xmas25.nextBusinessDay) fail("2025-12-25 should not show a next court business day");
  else ok("2025-12-25 does not invent a next court business day");

  const sat25 = checkCourtDay("2025-12-27", courtHolidays);
  if (!sat25.closed || !sat25.weekend) fail("Saturday outside coverage should still be closed");
  else ok("Saturday outside coverage is still closed");

  const fw = checkCourtDay("2027-04-09", courtHolidays);
  if (!fw.closed || fw.holidayName !== "Farmworkers Day (formerly Cesar Chavez Day)") fail("2027-04-09 Farmworkers Day");
  else ok("2027-04-09 remains Farmworkers Day");
  if (fw.farmworkersNote !== FARMWORKERS_NOTE) fail("Farmworkers note on 2027-04-09");
  else ok("Farmworkers note on 2027-04-09");
  const mar31 = checkCourtDay("2027-03-31", courtHolidays);
  if (mar31.closed || mar31.farmworkersNote !== FARMWORKERS_NOTE) fail("2027-03-31 should not be a holiday and should show Farmworkers note");
  else ok("2027-03-31 is not a statewide holiday, with Farmworkers note");

  const page = readFileSync(join(root, "app/tools/ca-court-holidays/page.js"), "utf8");
  const checker = readFileSync(join(root, "app/tools/ca-court-holidays/Checker.js"), "utf8");
  if (!page.includes("{DISCLAIMER}") && !page.includes(DISCLAIMER)) fail("disclaimer missing from page");
  else ok("disclaimer on page");
  if (page.includes("[CONFIRM: Lexy/Tony wording]") || checker.includes("[CONFIRM: Lexy/Tony wording]")) fail("CONFIRM comment must be removed");
  else ok("CONFIRM comment removed");
  if (DISCLAIMER.includes("CONFIRM")) fail("CONFIRM leaked into visible disclaimer");
  else ok("CONFIRM is not in visible disclaimer");
  if (DISCLAIMER !== "Information only, not legal advice. This page shows the statewide California judicial holidays published by the Judicial Branch for 2026 and 2027. It does not calculate filing deadlines or count court days. Federal courts follow a different holiday schedule. A court can also close for emergencies or local reasons, so check with that court's clerk before relying on a date. This site is not affiliated with the California courts.") fail("disclaimer text");
  else ok("disclaimer is Lexy's wording");
  const holidaySrc = readFileSync(join(root, "app/tools/ca-court-holidays/holidays.js"), "utf8");
  if (!page.includes("SOURCE_LINKS") || !holidaySrc.includes("Code of Civil Procedure section 135") || !holidaySrc.includes("California Rules of Court, rule 1.11")) fail("page sources line missing CCP 135 / CRC 1.11");
  else ok("page sources line links CCP 135 and CRC 1.11");
  if (!checker.includes("Get a weekly plain-English AI tip for professional services and law firms. Join the list.")) fail("CTA copy missing");
  else ok("CTA copy present");
  if (!checker.includes("NewsletterForm")) fail("CTA not wired to existing newsletter form");
  else ok("CTA uses existing NewsletterForm");
  if (!checker.includes("/api/subscribe") && !readFileSync(join(root, "app/NewsletterForm.js"), "utf8").includes("/api/subscribe")) fail("newsletter endpoint missing");
  else ok("newsletter uses existing /api/subscribe");
  if (!checker.includes("/industries/professional-services")) fail("professional-services recipes link missing");
  else ok("link to professional-services recipes");
  if (!checker.includes('track("tool_result"') && !checker.includes("track('tool_result'")) fail("tool_result analytics event missing");
  else ok("optional tool_result analytics event");
  if (!checker.includes('min="2026-01-01"') || !checker.includes('max="2027-12-31"')) fail("date picker min/max missing");
  else ok("date picker limited to 2026-01-01 through 2027-12-31");
  if (!nyeEve.confirmCaveat || !/Confirm with the court before relying on this date/.test(nyeEve.confirmCaveat)) fail("2027-12-31 confirm-with-court caveat missing");
  else ok("2027-12-31 still has confirm-with-court caveat");
  if (!/This site is not affiliated with the California courts/.test(DISCLAIMER)) fail("disclaimer affiliation line missing");
  else ok("disclaimer still says not affiliated with the California courts");
  if (site.nav.some(n => String(n.href).includes("ca-court-holidays"))) fail("tool must not be in nav");
  else ok("tool is not in nav");
  const homeBlob = JSON.stringify(site.home || {});
  if (homeBlob.includes("ca-court-holidays")) fail("tool must not be on homepage");
  else ok("tool is not on homepage");
  const resultBlob = JSON.stringify({ ...xmas, disclaimer: undefined });
  const holidaysCopy = [
    DISCLAIMER,
    NOT_COVERED_TEXT,
    CONFIRM_AMBIGUOUS,
    FARMWORKERS_NOTE,
    NEXT_OUTSIDE_LABEL,
    LIKELY_CLOSED_LIST_SUFFIX,
    "Enter a valid date as YYYY-MM-DD.",
    "Not a weekend or a published statewide court holiday.",
    ...(SOURCE_LINKS || []).map(s => s.label)
  ].join("\n");
  const renderedResults = JSON.stringify([dec30, nyeEve, xmas25]);
  if (
    outputHasForbidden(holidaysCopy) ||
    outputHasForbidden(renderedResults) ||
    outputHasForbidden(resultBlob) ||
    /you must file by|AI lawyer|last day to file|deadline is|you should/i.test(page + checker)
  ) fail("forbidden advice/deadline wording");
  else ok("no deadline, statute, or advice wording in holidays.js copy or rendered results");
  if (checker.includes("nextAmbiguous")) fail("dead nextAmbiguous display branch still present");
  else ok("nextAmbiguous display branch removed");
  if (!/does not calculate filing deadlines/.test(DISCLAIMER)) fail("disclaimer must say this tool does not calculate filing deadlines");
  else ok("disclaimer states the tool does not calculate filing deadlines");
  if (!checker.includes("Next court business day (statewide list)")) fail("next-day label missing statewide qualifier");
  else ok("next-day label includes statewide list");
  if (!checker.includes("This result uses the statewide holiday list. It does not reflect")) fail("county line missing Lexy wording");
  else ok("county line uses Lexy wording");
  const sources = (courtHolidays.sources || []).map(s => s.url);
  if (!sources.includes("https://courts.ca.gov/about/court-holidays")) fail("primary courts.ca.gov source missing");
  else ok("official courts.ca.gov source recorded");
  if (!sources.includes("https://leginfo.legislature.ca.gov/faces/billTextClient.xhtml?bill_id=202520260SB1394")) fail("SB 1394 source missing");
  else ok("SB 1394 source recorded");
  if (!String(courtHolidays.notes[1] || "").includes("Eid al-Fitr, Eid al-Adha, and Sylvia Mendez Day")) fail("2027 CCP 135 exclusions missing from notes");
  else ok("2027 CCP 135 exclusions noted in dataset");
}

function unitLlms() {
  if (llms.TEXT_PLAIN !== "text/plain; charset=utf-8") fail("llms content-type");
  else ok("llms content-type is text/plain; charset=utf-8");
  if (llms.SIZE_LIMIT !== 2 * 1024 * 1024) fail("llms size limit");
  else ok("llms-full size cap is 2 MB");

  if (llms.isIndexable({ path: "/x", draft: true })) fail("draft pages must not be indexable");
  else ok("draft pages are excluded");
  if (llms.isIndexable({ path: "/x", noindex: true }) || llms.isIndexable({ path: "/x", robots: "noindex" }) || llms.isIndexable({ path: "/x", robots: { index: false } })) fail("noindex pages must not be indexable");
  else ok("noindex pages are excluded");
  if (!llms.isIndexable({ path: "/x", title: "ok" })) fail("ordinary pages should be indexable");
  else ok("ordinary pages are indexable");

  const pages = llms.catalog();
  const paths = pages.map(p => p.path);
  const unique = new Set(paths);
  if (unique.size !== paths.length) fail("llms catalog has duplicate paths");
  else ok(`llms catalog has ${paths.length} unique pages`);
  if (!unique.has("/")) fail("llms catalog missing homepage");
  else ok("llms catalog includes homepage");
  if (unique.has("/advertise/thanks")) fail("llms catalog includes noindex thanks page");
  else ok("llms catalog excludes /advertise/thanks");

  for (const p of [...site.pages, ...site.static]) {
    if (llms.isIndexable(p) && !unique.has(p.path)) { fail("llms catalog missing " + p.path); return; }
    if (!llms.isIndexable(p) && unique.has(p.path)) { fail("llms catalog includes excluded " + p.path); return; }
  }
  ok("llms catalog matches indexable site.pages and site.static");

  const groupSlugs = new Set(llms.taxGroups().map(g => g.path));
  for (const g of tax.groups) {
    const path = `/industries/${g.slug}`;
    const hasRecipes = g.industries.some(i => site.pages.some(p => llms.isIndexable(p) && p.group === "recipes" && p.path.startsWith(`/industries/${i.slug}/`)));
    if (hasRecipes && !unique.has(path)) { fail("llms catalog missing group " + path); return; }
    if (hasRecipes && !groupSlugs.has(path)) { fail("taxGroups missing " + path); return; }
  }
  ok("llms catalog includes taxonomy group hubs");

  const index = llms.llmsTxt();
  const full = llms.llmsFullTxt();
  if (!index.startsWith("# " + site.name)) fail("llms.txt missing H1");
  else ok("llms.txt has H1");
  if (!index.includes(`> ${site.description}`)) fail("llms.txt missing summary blockquote");
  else ok("llms.txt has summary blockquote");
  if (!index.includes(`https://${site.domain}/llms-full.txt`)) fail("llms.txt does not link llms-full.txt");
  else ok("llms.txt links to /llms-full.txt");
  if (!index.includes("## Key pages") || !index.includes("## Tips") || !index.includes("## Industry groups") || !index.includes("## About")) fail("llms.txt missing sections");
  else ok("llms.txt has Key pages, Tips, Industry groups, About");

  if (!full.startsWith("# " + site.name)) fail("llms-full.txt missing H1");
  else ok("llms-full.txt has H1");
  if (!full.includes(`> ${site.description}`)) fail("llms-full.txt missing summary blockquote");
  else ok("llms-full.txt has summary blockquote");
  if (!full.includes(`https://${site.domain}/llms.txt`)) fail("llms-full.txt missing llms.txt link");
  else ok("llms-full.txt links back to /llms.txt");

  const recipe = site.pages.find(p => p.path === "/industries/hvac/missed-call-text-back");
  if (!recipe) { fail("hvac recipe missing for llms-full check"); return; }
  if (!full.includes(recipe.title) || !full.includes(`https://${site.domain}${recipe.path}`)) fail("llms-full missing recipe title/url");
  else ok("llms-full includes recipe title and URL");
  if (!full.includes(recipe.steps[0])) fail("llms-full missing recipe body text");
  else ok("llms-full includes recipe body text");
  if (!full.includes(site.home.h1) || !full.includes(site.home.faq[0].q)) fail("llms-full missing homepage body");
  else ok("llms-full includes homepage body");

  for (const p of pages) {
    const url = p.path === "/" ? `https://${site.domain}/` : `https://${site.domain}${p.path}`;
    if (!full.includes("\n" + url + "\n")) { fail("llms-full missing URL for " + p.path); return; }
  }
  ok("llms-full lists every catalog URL");

  const bytes = Buffer.byteLength(full, "utf8");
  if (bytes > llms.SIZE_LIMIT) fail(`llms-full is ${bytes} bytes, over 2 MB`);
  else ok(`llms-full is ${bytes} bytes (under 2 MB)`);
  if (full.includes("would exceed ~2 MB")) {
    if (!full.includes("core pages (home, about, industry hubs, and recipes)")) fail("truncated llms-full missing note");
    else ok("llms-full notes summary fallback");
  } else ok("llms-full keeps full text for all pages");

  const llmsRoute = readFileSync(join(root, "app/llms.txt/route.js"), "utf8");
  const fullRoute = readFileSync(join(root, "app/llms-full.txt/route.js"), "utf8");
  if (!llmsRoute.includes("llms.llmsTxt()") || !llmsRoute.includes("llms.TEXT_PLAIN")) fail("llms.txt route not wired to llms-lib");
  else ok("llms.txt route uses llms-lib");
  if (!fullRoute.includes("llms.llmsFullTxt()") || !fullRoute.includes("llms.TEXT_PLAIN")) fail("llms-full.txt route not wired to llms-lib");
  else ok("llms-full.txt route uses llms-lib");
  if (!fullRoute.includes('export const dynamic = "force-static"')) fail("llms-full.txt is not static");
  else ok("llms-full.txt is generated at build time");
}

function scanBuiltPii() {
  const dir = join(root, ".next");
  if (!existsSync(dir)) { ok("built PII scan skipped (no .next yet)"); return; }
  const serverDir = join(dir, "server");
  const targets = [];
  if (existsSync(serverDir)) {
    walk(serverDir).forEach(p => {
      if (p.includes("ca-court-holidays") && (p.endsWith(".html") || p.endsWith(".rsc") || p.endsWith(".js") || p.endsWith(".body"))) targets.push(p);
    });
  }
  const html = join(dir, "server/app/tools/ca-court-holidays.html");
  if (existsSync(html)) targets.push(html);
  const unique = [...new Set(targets)];
  if (!unique.length) { fail("built PII scan: no ca-court-holidays output in .next"); return; }
  let blob = "";
  for (const f of unique) blob += "\n" + readFileSync(f, "utf8");
  scanPii("built ca-court-holidays", blob, { allowExisting: true });
  if (!blob.includes(DISCLAIMER)) fail("built output missing disclaimer");
  else ok("built output includes disclaimer");
  let built = blob;
  if (!/Get a weekly plain-English AI tip|Join the list/.test(built)) {
    walk(dir).forEach(p => {
      if (/\.(js|rsc|html)$/.test(p) && statSync(p).size < 2_000_000) {
        const t = readFileSync(p, "utf8");
        if (t.includes("Get a weekly plain-English AI tip") || t.includes("ca-court-holidays")) built += "\n" + t;
      }
    });
  }
  if (!/Get a weekly plain-English AI tip|Join the list/.test(built)) fail("built output missing CTA");
  else ok("built output includes CTA");
}

if (piiBuildOnly) {
  builtPii();
} else if (lintOnly || typecheckOnly) {
  syntaxCheck();
} else {
  unitAffiliate();
  unitGtag();
  unitCookieSettings();
  unitVerification();
  contentChecks();
  unitCourtHolidays();
  unitLlms();
  syntaxCheck();
  const files = walk(root).filter(p => !p.includes("node_modules") && !p.includes(".next"));
  for (const f of files) {
    if ([".js", ".mjs", ".json", ".css", ".md"].includes(extname(f)) || f.endsWith("site.json")) {
      const rel = f.slice(root.length);
      if (rel.startsWith("app/") || rel.startsWith("content/") || rel.startsWith("scripts/")) {
        scanPii(rel, readFileSync(f, "utf8"), { allowExisting: true });
      }
    }
  }
  scanBuiltPii();
  const builtFull = join(root, ".next/server/app/llms-full.txt.body");
  const builtMeta = join(root, ".next/server/app/llms-full.txt.meta");
  if (!existsSync(builtFull)) ok("built llms-full skipped (no .next yet)");
  else {
    const bytes = statSync(builtFull).size;
    const text = readFileSync(builtFull, "utf8");
    if (bytes > llms.SIZE_LIMIT) fail("built llms-full over 2 MB: " + bytes);
    else ok(`built llms-full is ${bytes} bytes`);
    if (!text.startsWith("# " + site.name) || !text.includes(`https://${site.domain}/industries/hvac/missed-call-text-back`)) fail("built llms-full missing expected content");
    else ok("built llms-full has site H1 and a recipe URL");
    if (existsSync(builtMeta)) {
      const meta = JSON.parse(readFileSync(builtMeta, "utf8"));
      if (meta.headers?.["content-type"] !== llms.TEXT_PLAIN) fail("built llms-full content-type " + meta.headers?.["content-type"]);
      else ok("built llms-full content-type is text/plain; charset=utf-8");
    } else fail("built llms-full missing .meta");
  }
}

if (failed) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log("\nall checks passed");
