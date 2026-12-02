/**
 * Beaumont West Solutions: free website check.
 *
 * A Cloudflare Worker. The website's check form posts here; this runs the checks
 * and returns the graded report as JSON, which the page shows on screen.
 *
 * Settings (Cloudflare dashboard -> this Worker -> Settings -> Variables and Secrets):
 *   GOOGLE_API_KEY    secret  Google Cloud key with "Places API (New)" and "PageSpeed Insights API" enabled
 *   TURNSTILE_SECRET  secret  Cloudflare Turnstile secret key (stops bots running up the Google bill)
 *   ALLOWED_ORIGINS   text    optional extra sites allowed to use the check (beaumontwest.com and
 *                             www.beaumontwest.com are always allowed)
 *   DAILY_PLACES_LIMIT text   optional, Google listing lookups allowed per day (default 30)
 *
 * Bindings (Settings -> Bindings):
 *   CHECK_COUNTS      KV namespace that holds the daily lookup count. Without it there is no daily cap.
 *
 * The form also sends two of the visitor's own answers, scored as the last two rows:
 *   reply_speed      "Within an hour" | "The same day" | "The next day or later" | "Honestly, not sure"
 *   review_replies   "Most of them" | "Some of them" | "Rarely or never" | "We don't have reviews yet"
 */

// Eight checks, 100 points in all. Must match the "How the score works" table on the website.
const WEIGHTS = { google: 15, website: 15, phones: 10, speed: 10, contact: 10, booking: 15, reviews: 15, replies: 10 };
// The site that runs the check. Extra origins can be added with ALLOWED_ORIGINS.
const SITE_ORIGINS = ["https://beaumontwest.com", "https://www.beaumontwest.com"];
const UA = "Mozilla/5.0 (compatible; BeaumontWestSiteCheck/1.0; +https://beaumontwest.com)";

// The answers the form offers. Anything else is treated as "not answered".
const SPEED_ANSWERS = ["Within an hour", "The same day", "The next day or later", "Honestly, not sure"];
const REVIEW_ANSWERS = ["Most of them", "Some of them", "Rarely or never", "We don't have reviews yet"];

// Signs of online booking or quote requests in a page's HTML.
const BOOKING_HINTS = [
  "calendly.com", "acuityscheduling.com", "squareup.com/appointments", "square.site", "setmore.com",
  "getjobber.com", "clienthub.getjobber.com", "housecallpro.com", "book.housecallpro.com",
  "servicetitan.com", "vagaro.com", "booksy.com", "mindbodyonline.com", "simplybook.me",
  "zocdoc.com", "opentable.com", "resy.com", "schedulicity.com", "fresha.com", "glossgenius.com",
  "book online", "book now", "book an appointment", "schedule online", "request a quote",
  "get a quote", "free quote", "request an estimate", "free estimate",
];

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "POST") return json({ error: "Use POST." }, 405, cors);
    if (!cors["Access-Control-Allow-Origin"]) {
      console.log("Refused a request from " + (request.headers.get("Origin") || "(no origin)") + ". Add it to ALLOWED_ORIGINS if it's yours.");
      return json({ error: "Origin not allowed." }, 403, cors);
    }

    let body;
    try { body = await request.json(); } catch { return json({ error: "Bad request." }, 400, cors); }

    const business = clean(body.business, 120);
    const town = clean(body.town, 80);
    const noWebsite = body.no_website === "Yes" || body.no_website === true;
    if (!business) return json({ error: "Enter your business name." }, 400, cors);

    const human = await verifyTurnstile(body.turnstile, request.headers.get("CF-Connecting-IP"), env);
    if (!human) return json({ error: "We couldn't confirm you're not a bot. Reload the page and try again." }, 403, cors);

    try {
      const report = await runCheck({
        business, town, website: noWebsite ? "" : clean(body.website, 200),
        replySpeed: pick(body.reply_speed, SPEED_ANSWERS),
        reviewReplies: pick(body.review_replies, REVIEW_ANSWERS),
      }, env);
      return json(report, 200, cors);
    } catch (err) {
      console.log("Check failed: " + (err && err.stack || err));
      return json({ error: "The check didn't finish. Try again in a minute." }, 502, cors);
    }
  },
};

/* ------------------------------------------------------------------ checks */

export async function runCheck({ business, town, website, replySpeed = "", reviewReplies = "" }, env, fetcher = fetch) {
  const capped = !(await underDailyLimit(env));
  const found = capped ? { place: null, closest: null } : await findPlace(business, town, env, fetcher);
  const place = found.place;

  // No website given but the Google listing has one: check that.
  let url = normaliseUrl(website);
  let siteFromListing = false;
  if (!url && place && place.websiteUri) { url = normaliseUrl(place.websiteUri); siteFromListing = true; }

  const [page, speed] = url
    ? await Promise.all([loadPage(url, fetcher), pageSpeed(url, env, fetcher)])
    : [null, null];

  const items = [
    gradeGoogle(place, business, town),
    gradeWebsite(url, page, siteFromListing),
    gradePhones(url, page, speed),
    gradeSpeed(url, page, speed),
    gradeContact(page),
    gradeBooking(page),
    gradeReviewReplies(reviewReplies),
    gradeReplySpeed(replySpeed),
  ];
  const report = summarise(items, !!(page && page.ok));
  // For the lead email only: the detail behind each result, plus suggested lines for the follow-up.
  const facts = siteFacts(page);
  report.details = leadDetails({ place, closest: found.closest, capped, url, siteFromListing, page, speed, facts });
  report.talking = talkingPoints({ items, place, speed, facts, url, page, replySpeed, reviewReplies });
  return report;
}

async function findPlace(business, town, env, fetcher) {
  try {
    const res = await fetcher("https://places.googleapis.com/v1/places:searchText", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": env.GOOGLE_API_KEY,
        "X-Goog-FieldMask": "places.displayName,places.formattedAddress,places.rating,places.userRatingCount,places.regularOpeningHours,places.photos,places.websiteUri,places.googleMapsUri",
      },
      body: JSON.stringify({ textQuery: [business, town].filter(Boolean).join(" "), pageSize: 1 }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) { console.log("Google listing lookup failed: " + res.status + " " + (await googleError(res))); return { place: null, closest: null }; }
    const data = await res.json();
    const p = data.places && data.places[0];
    if (!p) { console.log("Google listing lookup: no results for \"" + business + (town ? " " + town : "") + "\""); return { place: null, closest: null }; }
    // Only count it if the listing's name looks like the business asked about.
    if (!similarName(business, (p.displayName && p.displayName.text) || "")) {
      console.log("Google listing lookup: closest match was \"" + ((p.displayName && p.displayName.text) || "?") + "\", not counted as the same business");
      return { place: null, closest: p };
    }
    return { place: p, closest: null };
  } catch (err) { console.log("Google listing lookup failed: " + err); return { place: null, closest: null }; }
}

/* Counts Google listing lookups per day (UTC) and stops at the limit, so Places can't run up a bill. */
export async function underDailyLimit(env) {
  if (!env.CHECK_COUNTS) return true;
  const limit = parseInt(env.DAILY_PLACES_LIMIT || "30", 10) || 30;
  const key = "places:" + new Date().toISOString().slice(0, 10);
  try {
    const used = parseInt((await env.CHECK_COUNTS.get(key)) || "0", 10);
    if (used >= limit) return false;
    await env.CHECK_COUNTS.put(key, String(used + 1), { expirationTtl: 172800 });
    return true;
  } catch { return true; }
}

async function loadPage(url, fetcher) {
  try {
    const res = await fetcher(url, { headers: { "User-Agent": UA, "Accept": "text/html" }, redirect: "follow", signal: AbortSignal.timeout(10000) });
    if (!res.ok) return { ok: false, status: res.status };
    const html = (await res.text()).slice(0, 600000);
    return { ok: true, finalUrl: res.url || url, html, lower: html.toLowerCase() };
  } catch { return { ok: false, status: 0 }; }
}

async function pageSpeed(url, env, fetcher) {
  try {
    const api = "https://www.googleapis.com/pagespeedonline/v5/runPagespeed?strategy=mobile&category=performance&category=seo"
      + "&url=" + encodeURIComponent(url) + "&key=" + encodeURIComponent(env.GOOGLE_API_KEY);
    const res = await fetcher(api, { signal: AbortSignal.timeout(50000) });
    if (!res.ok) { console.log("Google speed test failed: " + res.status + " " + (await googleError(res))); return null; }
    const data = await res.json();
    const a = (data.lighthouseResult && data.lighthouseResult.audits) || {};
    const lcp = a["largest-contentful-paint"] && a["largest-contentful-paint"].numericValue;
    const cats = (data.lighthouseResult && data.lighthouseResult.categories) || {};
    const num = (k) => (a[k] && typeof a[k].numericValue === "number" ? a[k].numericValue : null);
    // Google's suggestions, biggest time savings first
    const slow = Object.values(a)
      .map((x) => ({ title: x.title, value: x.displayValue || "", ms: Math.max((x.details && x.details.overallSavingsMs) || 0, (x.metricSavings && x.metricSavings.LCP) || 0) }))
      .filter((x) => x.ms >= 150 && x.title)
      .sort((p, q) => q.ms - p.ms).slice(0, 4);
    return {
      lcpSeconds: typeof lcp === "number" ? Math.round(lcp / 100) / 10 : null,
      viewport: a["viewport"] ? a["viewport"].score === 1 : null,
      fontSize: a["font-size"] && a["font-size"].score !== null ? a["font-size"].score >= 0.9 : null,
      perfScore: cats.performance && typeof cats.performance.score === "number" ? Math.round(cats.performance.score * 100) : null,
      seoScore: cats.seo && typeof cats.seo.score === "number" ? Math.round(cats.seo.score * 100) : null,
      fcpSeconds: num("first-contentful-paint") !== null ? Math.round(num("first-contentful-paint") / 100) / 10 : null,
      cls: num("cumulative-layout-shift") !== null ? Math.round(num("cumulative-layout-shift") * 1000) / 1000 : null,
      bytes: num("total-byte-weight"),
      slow,
    };
  } catch (err) { console.log("Google speed test failed: " + (err && err.name === "TimeoutError" ? "took longer than 50 seconds" : err)); return null; }
}

async function verifyTurnstile(token, ip, env) {
  const secret = String(env.TURNSTILE_SECRET || "").trim();
  if (!secret) { console.log("Turnstile check failed: TURNSTILE_SECRET isn't set on this Worker (check Settings -> Variables and Secrets, not Build)."); return false; }
  if (!token) { console.log("Turnstile check failed: the page didn't send a Turnstile token."); return false; }
  const form = new FormData();
  form.append("secret", secret);
  form.append("response", token);
  if (ip) form.append("remoteip", ip);
  try {
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
    const out = await res.json();
    if (out.success === true) return true;
    // Cloudflare's reason, e.g. invalid-input-secret (wrong secret key) or timeout-or-duplicate (token reused or too old)
    console.log("Turnstile check failed: " + (out["error-codes"] || []).join(", ") + (out.hostname ? " (hostname " + out.hostname + ")" : ""));
    return false;
  } catch (err) { console.log("Turnstile check failed: couldn't reach Cloudflare's verify service."); return false; }
}

/* ------------------------------------------------------- lead email detail */

const PLATFORMS = [
  ["Wix", ["static.wixstatic.com", "wix.com", "_wixcssimports"]],
  ["Squarespace", ["squarespace.com", "static1.squarespace.com", "sqs-"]],
  ["Shopify", ["cdn.shopify.com", "shopify"]],
  ["Webflow", ["webflow.com", "w-webflow-badge", "data-wf-site"]],
  ["GoDaddy Website Builder", ["img1.wsimg.com", "godaddy"]],
  ["Weebly", ["weebly.com", "editmysite.com"]],
  ["Duda", ["multiscreensite.com", "dudaone"]],
  ["WordPress", ["wp-content", "wp-includes"]],
];

export function siteFacts(page) {
  if (!page || !page.ok) return null;
  const h = page.html, low = page.lower;
  const text = (re) => { const m = h.match(re); return m ? m[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160) : ""; };
  const uniq = (arr) => [...new Set(arr)].slice(0, 3);
  const platform = (PLATFORMS.find(([, sig]) => sig.some((s) => low.includes(s))) || [""])[0];
  return {
    title: text(/<title[^>]*>([\s\S]*?)<\/title>/i),
    description: text(/<meta[^>]+name=["']description["'][^>]*content=["']([^"']*)["']/i) || text(/<meta[^>]+content=["']([^"']*)["'][^>]*name=["']description["']/i),
    h1: text(/<h1[^>]*>([\s\S]*?)<\/h1>/i),
    year: copyrightYear(h),
    secure: (page.finalUrl || "").startsWith("https://"),
    platform,
    phones: uniq([...h.matchAll(/href=["']tel:([^"']+)["']/gi)].map((m) => decodeURIComponent(m[1]).trim())),
    emails: uniq([...h.matchAll(/href=["']mailto:([^"'?]+)/gi)].map((m) => m[1].trim())),
    forms: (h.match(/<form[\s>]/gi) || []).length,
    booking: BOOKING_HINTS.find((x) => low.includes(x)) || "",
  };
}

export function leadDetails({ place, closest, capped, url, siteFromListing, page, speed, facts }) {
  const lines = (...xs) => xs.filter(Boolean).join("\n");
  const google = place
    ? lines(
        "Name: " + ((place.displayName && place.displayName.text) || ""),
        place.formattedAddress && "Address: " + place.formattedAddress,
        "Rating: " + (place.rating ? place.rating.toFixed(1) + " stars from " : "") + (place.userRatingCount || 0) + " reviews",
        "Hours set: " + (place.regularOpeningHours ? "yes" : "no"),
        "Photos: " + (place.photos || []).length + ((place.photos || []).length >= 10 ? "+" : ""),
        place.websiteUri && "Website on listing: " + place.websiteUri,
        place.googleMapsUri && "Maps: " + place.googleMapsUri)
    : capped ? "Not checked: today's lookup limit was reached."
    : closest ? "No listing found. Google's closest match was \"" + ((closest.displayName && closest.displayName.text) || "?") + "\"" + (closest.formattedAddress ? " (" + closest.formattedAddress + ")" : "") + ", which looks like a different business."
    : "No listing found.";
  const speedText = !url ? "No website to test."
    : !speed ? "Google's test couldn't finish on this site."
    : lines(
        "Google performance score: " + (speed.perfScore !== null ? speed.perfScore + "/100" : "n/a"),
        "Main content appears in: " + (speed.lcpSeconds !== null ? speed.lcpSeconds + "s" : "n/a") + (speed.fcpSeconds !== null ? " (first content " + speed.fcpSeconds + "s)" : ""),
        speed.cls !== null && "Layout shift: " + speed.cls + (speed.cls > 0.1 ? " (things jump around while loading)" : " (fine)"),
        speed.bytes && "Page size: " + (speed.bytes / 1048576).toFixed(1) + " MB",
        speed.seoScore !== null && "Google SEO score: " + speed.seoScore + "/100",
        speed.slow && speed.slow.length && "Slowing it down:\n" + speed.slow.map((x) => "  - " + x.title + (x.value ? " (" + x.value + ")" : "")).join("\n"));
  const site = !url ? "No website."
    : !facts ? "Couldn't load " + url + (page && page.status ? " (error " + page.status + ")" : "") + "."
    : lines(
        "Address: " + (page.finalUrl || url) + (siteFromListing ? " (taken from their Google listing)" : ""),
        "Built with: " + (facts.platform || "custom or unknown"),
        "Secure (https): " + (facts.secure ? "yes" : "no"),
        "Page title: " + (facts.title || "(none)"),
        "Search description: " + (facts.description || "(none)"),
        "Main heading: " + (facts.h1 || "(none)"),
        "Footer year: " + (facts.year || "(none found)"));
  const contact = !facts ? "Nothing to check."
    : lines(
        "Tap-to-call: " + (facts.phones.length ? facts.phones.join(", ") : "none"),
        "Contact forms: " + (facts.forms || "none"),
        facts.emails.length && "Email links: " + facts.emails.join(", "),
        "Online booking or quotes: " + (facts.booking ? "yes (found \"" + facts.booking + "\")" : "none found"));
  return { google, speed: speedText, site, contact };
}

export function talkingPoints({ items, place, speed, facts, url, page, replySpeed = "", reviewReplies = "" }) {
  const by = Object.fromEntries(items.map((it) => [it.k, it.s]));
  const out = [];
  if (!url || !page || !page.ok) out.push(url ? "Their website wouldn't load for us. If customers see the same, they're losing calls; a fresh site (Starter or Standard) fixes it." : "No website. Starter gets them a one-page site, a tidied Google profile and drafted replies to new reviews, typically live in two to four weeks.");
  if (replySpeed === "The next day or later") out.push("They said they reply to new inquiries the next day or later. Customers often go with whoever replies first; Standard's instant replies answer website inquiries within minutes.");
  else if (replySpeed === "The same day") out.push("They reply to inquiries the same day. Standard's instant replies would get that down to minutes, even while they're on a job.");
  if (reviewReplies === "Rarely or never") out.push("They rarely reply to Google reviews. Starter drafts a reply in their voice for every new review, and they approve it in one click.");
  if (by.google === "miss") out.push("No Google Business Profile, so they don't show on Maps or in \"near me\" searches. Every package includes setting one up.");
  if (place && by.google === "fix") {
    const miss = [!place.regularOpeningHours && "hours", !(place.photos || []).length && "photos", !place.userRatingCount && "reviews"].filter(Boolean);
    out.push("Their Google listing is missing " + listWords(miss) + ". Filling it in makes them look open for business; every package includes tidying it up.");
  }
  if (place && place.userRatingCount && place.userRatingCount < 10) out.push("Only " + place.userRatingCount + " Google review" + (place.userRatingCount === 1 ? "" : "s") + ". Premium sends an automatic review request after each job.");
  if (speed && speed.lcpSeconds !== null && speed.lcpSeconds >= 3) out.push("Their site takes " + speed.lcpSeconds + "s to show its main content on a phone (Google score " + (speed.perfScore !== null ? speed.perfScore : "?") + "/100). Aim for under 3s." + (speed.slow && speed.slow[0] ? " Google's top suggestion: “" + speed.slow[0].title + "”." : ""));
  if (facts && !facts.secure) out.push("Their site isn't secure (no https), so browsers show a \"Not secure\" warning.");
  if (facts && facts.year && facts.year < new Date().getUTCFullYear() - 2) out.push("The footer still says © " + facts.year + ", which makes the business look inactive.");
  if (by.phones === "fix") out.push("Their site isn't comfortable on phones, where most of their visitors are.");
  if (facts && !facts.forms) out.push("No contact form, so after-hours visitors have no way to reach them.");
  if (facts && !facts.booking) out.push("No online booking or quote request. Premium adds online booking, a chat assistant and missed-call text-back, so the site takes jobs while they work.");
  if (facts && facts.platform && /Wix|Squarespace|GoDaddy|Weebly|Duda/.test(facts.platform) && (by.speed !== "good" || by.phones !== "good")) out.push("Built on " + facts.platform + "; a custom site would fix the speed and phone issues the template can't.");
  if (!out.length) out.push("Everything checks out. Pitch an AI Quick Win for whatever still eats their week, or Premium if they want online booking.");
  return out.slice(0, 4);
}

/* ----------------------------------------------------------------- grading */

export function gradeGoogle(place, business, town) {
  const t = "Google Business Profile";
  if (!place) return item("google", "miss", t, `No listing found for “${business}”${town ? " in " + town : ""}. That listing is what shows on Maps and in “near me” searches.`);
  const hasHours = !!(place.regularOpeningHours && place.regularOpeningHours.weekdayDescriptions && place.regularOpeningHours.weekdayDescriptions.length);
  const photos = (place.photos || []).length;
  const reviews = place.userRatingCount || 0;
  const missing = [];
  if (!hasHours) missing.push("hours");
  if (!photos) missing.push("photos");
  if (!reviews) missing.push("reviews");
  if (!missing.length) {
    const rating = place.rating ? `, rated ${place.rating.toFixed(1)}` : "";
    return item("google", "good", t, `Listed with hours, photos and ${reviews} review${reviews === 1 ? "" : "s"}${rating}.`);
  }
  return item("google", "fix", t, `Listed, but missing ${listWords(missing)}. Customers check these before they call.`);
}

export function gradeWebsite(url, page, fromListing) {
  const t = "Website";
  if (!url) return item("website", "miss", t, "No website found. People who search your name only see the Google listing, if that.");
  const host = hostOf(url);
  const found = fromListing ? `Found ${host} on your Google listing.` : `Found ${host}.`;
  if (!page || !page.ok) return item("website", "miss", t, `We couldn't load ${host}. If customers can't either, it's costing you calls.`);
  const secure = (page.finalUrl || url).startsWith("https://");
  const year = copyrightYear(page.html);
  const now = new Date().getUTCFullYear();
  if (!secure) return item("website", "fix", t, `${found} It isn't secure (no https), so some browsers warn visitors away.`);
  if (year && year < now - 2) return item("website", "fix", t, `${found} The footer says © ${year}, so it may look out of date.`);
  return item("website", "good", t, `${found} Loads securely and looks current.`);
}

export function gradePhones(url, page, speed) {
  const t = "Works on phones";
  if (!url || !page || !page.ok) return item("phones", "miss", t, "Nothing to check yet.");
  const hasViewport = speed && speed.viewport !== null ? speed.viewport : /<meta[^>]+name=["']?viewport/i.test(page.html);
  if (!hasViewport) return item("phones", "fix", t, "The page isn't set up for phones, so visitors pinch and scroll sideways.");
  if (speed && speed.fontSize === false) return item("phones", "fix", t, "Text is too small to read comfortably on a phone.");
  return item("phones", "good", t, "Set up for phones, with readable text.");
}

export function gradeSpeed(url, page, speed) {
  const t = "Loads quickly";
  if (!url || !page || !page.ok) return item("speed", "miss", t, "Nothing to check yet.");
  if (!speed || speed.lcpSeconds === null) return item("speed", "fix", t, "Google's speed test couldn't finish on this site, which usually means it's slow or blocks testing.");
  const s = speed.lcpSeconds;
  if (s < 3) return item("speed", "good", t, `Loads in ${s.toFixed(1)} seconds on a phone connection.`);
  return item("speed", s < 6 ? "fix" : "miss", t, `Takes ${s.toFixed(1)} seconds to load on a phone connection. Aim for under 3.`);
}

export function gradeContact(page) {
  const t = "Easy to contact";
  if (!page || !page.ok) return item("contact", "fix", t, "Customers can only reach you by phone or through Google. There's no quote form for after-hours visitors.");
  const tel = /href=["']tel:/i.test(page.html);
  const form = /<form[\s>]/i.test(page.html);
  if (tel && form) return item("contact", "good", t, "Tap-to-call number and a contact form on the home page.");
  if (tel) return item("contact", "fix", t, "Tap-to-call works, but there's no contact form for after-hours visitors.");
  if (form) return item("contact", "fix", t, "There's a contact form, but no tap-to-call number, so phone visitors copy it by hand.");
  return item("contact", "miss", t, "No tap-to-call number or contact form on the home page.");
}

export function gradeBooking(page) {
  const t = "Bookings and quotes online";
  if (page && page.ok && BOOKING_HINTS.some((h) => page.lower.includes(h))) return item("booking", "good", t, "Customers can book or ask for a quote online.");
  return item("booking", "miss", t, "No way to book or ask for a quote online, so after-hours visitors leave.");
}

/* From the visitor's answer. Full marks for most, half for some, half for "no reviews yet"
   (a new business isn't penalised), none for rarely. Not answered also scores half. */
export function gradeReviewReplies(answer) {
  const t = "Review replies";
  if (answer === "Most of them") return item("reviews", "good", t, "You said you reply to most of your Google reviews. Customers read the replies too.");
  if (answer === "Some of them") return item("reviews", "fix", t, "You said you reply to some of your Google reviews. Customers read the replies too, so the unanswered ones stand out.");
  if (answer === "Rarely or never") return item("reviews", "miss", t, "You said you rarely reply to Google reviews. Customers read the replies too.");
  if (answer === "We don't have reviews yet") return item("reviews", "fix", t, "No Google reviews yet. Asking after each job is the quickest way to build them up.");
  return item("reviews", "fix", t, "Not answered. Customers read owner replies to reviews, so it's worth replying to every one.");
}

/* From the visitor's answer. Full marks within an hour, half for the same day, none for later.
   "Not sure" and not answered score half. */
export function gradeReplySpeed(answer) {
  const t = "Reply speed";
  if (answer === "Within an hour") return item("replies", "good", t, "You said you reply to new inquiries within an hour. That's what wins the job.");
  if (answer === "The same day") return item("replies", "fix", t, "You said you reply the same day. Customers often go with whoever replies first.");
  if (answer === "The next day or later") return item("replies", "miss", t, "You said you reply the next day or later. Customers often go with whoever replies first.");
  if (answer === "Honestly, not sure") return item("replies", "fix", t, "You weren't sure. Customers often go with whoever replies first, so it's worth timing.");
  return item("replies", "fix", t, "Not answered. Customers often go with whoever replies first.");
}

export function summarise(items, hasSite) {
  let score = 0;
  for (const it of items) score += it.s === "good" ? WEIGHTS[it.k] : it.s === "fix" ? WEIGHTS[it.k] / 2 : 0;
  score = Math.round(score);
  const by = Object.fromEntries(items.map((it) => [it.k, it.s]));
  let pk, why;
  if (!hasSite) {
    pk = "Starter";
    why = "A one-page site and a properly set-up Google profile get you found, and every new review gets a reply drafted in your voice.";
  } else if (by.website !== "good" || by.phones !== "good" || by.speed !== "good") {
    pk = "Standard";
    why = "A five-page rebuild fixes the phone and speed problems, with the words written for you and instant replies to new inquiries.";
  } else if (by.booking !== "good") {
    pk = "Premium";
    why = "Online booking, a chat assistant and missed-call text-back, so your site takes jobs while you work.";
  } else if (by.replies !== "good" || by.reviews !== "good") {
    pk = "AI Quick Win";
    why = "Your site is in good shape. An AI Quick Win adds the one system you're missing, like instant replies or review replies, without a rebuild.";
  } else {
    pk = "AI Quick Win";
    why = "Your site already does the basics well. If something still eats your week, an AI Quick Win can take it off your plate.";
  }
  // without a working site, phone and speed results are "nothing to check", not things to fix
  const fixes = items.filter((it) => it.s !== "good" && (hasSite || (it.k !== "phones" && it.k !== "speed"))).slice(0, 3).map((it) => it.t);
  if (fixes.length) why += " Fix first: " + fixes.join(", ") + ".";
  return {
    score,
    verdict: score < 40 ? "Hard to find" : score < 70 ? "Needs work" : "In good shape",
    items: items.map(({ s, t, d }) => ({ s, t, d })),
    pk, why,
  };
}

/* ----------------------------------------------------------------- helpers */

function item(k, s, t, d) { return { k, s, t, d }; }

function listWords(a) { return a.length < 2 ? a[0] : a.slice(0, -1).join(", ") + " and " + a[a.length - 1]; }

/* One of the form's own answers, or "" for anything else. */
function pick(v, allowed) { const s = clean(v, 60); return allowed.includes(s) ? s : ""; }

/* Google's error message, e.g. "API key not valid" or "...API has not been used in project... or it is disabled" */
async function googleError(res) {
  try { const j = await res.json(); return (j.error && (j.error.message || j.error.status)) || ""; }
  catch { return ""; }
}

function clean(v, max) { return String(v || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max); }

export function normaliseUrl(v) {
  let s = String(v || "").trim();
  if (!s) return "";
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  try {
    const u = new URL(s);
    if (!u.hostname.includes(".") || /^(localhost|\d+\.\d+\.\d+\.\d+)$/.test(u.hostname)) return "";
    return u.origin + u.pathname;
  } catch { return ""; }
}

function hostOf(url) { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return url; } }

export function copyrightYear(html) {
  const re = /(?:©|&copy;|&#169;|copyright)\s*(?:\d{4}\s*[-–]\s*)?((?:19|20)\d{2})/gi;
  let m, best = 0;
  while ((m = re.exec(html))) best = Math.max(best, parseInt(m[1], 10));
  return best || null;
}

export function similarName(a, b) {
  const words = (s) => s.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w.length > 2 && !["the", "and", "llc", "inc", "co"].includes(w));
  const wa = words(a), wb = new Set(words(b));
  if (!wa.length) return false;
  return wa.filter((w) => wb.has(w)).length / wa.length >= 0.5;
}

function corsHeaders(request, env) {
  const tidy = (s) => String(s).trim().replace(/^["']+|["']+$/g, "").replace(/\/+$/, "").toLowerCase();
  const origin = tidy(request.headers.get("Origin") || "");
  const allowed = SITE_ORIGINS.concat(String(env.ALLOWED_ORIGINS || "").split(",").map(tidy).filter(Boolean));
  const h = { "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type", "Vary": "Origin" };
  if (origin && allowed.includes(origin)) h["Access-Control-Allow-Origin"] = request.headers.get("Origin");
  return h;
}

function json(data, status, headers) {
  return new Response(JSON.stringify(data), { status, headers: { ...headers, "Content-Type": "application/json" } });
}
