// Handys (Pixel 10 Pro XL und vergleichbare Flaggschiffe) als eigene Kategorie – zum Selberkaufen,
// nicht zum Weiterverkauf: Schnäppchen = mindestens 15 % unter dem Marktpreis des Modells, ohne Gewinnrechnung.
//
// Läuft im eigenen Workflow handy.yml (alle 20 Minuten) mit eigenem Branch "handy" für Verlauf und
// gemeldete Angebote, damit er dem stündlichen GPU/RAM-Lauf nicht in die Quere kommt.
//
// Markt = Modell × Speichergröße (z. B. "Pixel 10 Pro XL 256 GB"); bei zu wenig Vergleich das ganze Modell.
// Referenz: Median der beobachteten Auktions-Endpreise des Modells (ab minSold), sonst Median der
// gebrauchten Sofort-Kaufen-Angebote. Neuware wird gegen den Median der neuen Angebote geprüft.
//
// ntfy-Meldungen: neue Sofortkauf-Schnäppchen sofort, Auktionen in der letzten Stunde vor Ende,
// wenn das aktuelle Gebot noch unter der Schnäppchen-Grenze liegt.

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { API, getToken, getItem, num, totalPrice, median, domestic } from "./lib.mjs";

const config = JSON.parse(await readFile(new URL("../handy.json", import.meta.url), "utf8"));
const stateDir = process.env.HANDY_STATE ?? "data/handy-state";
const outFile = new URL("../data/handy.json", import.meta.url);
const WINDOW = 30 * 864e5, MIN = 60e3, now = Date.now();
const round = (v) => (Number.isFinite(v) ? Math.round(v) : null);
const round2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
const euro = (v) => `${Math.round(v)} €`;
await mkdir(new URL("../data/", import.meta.url), { recursive: true });
await mkdir(stateDir, { recursive: true });

// Eigene Keys (EBAY_HANDY_*) schonen das Tageslimit der GPU/RAM-Läufe. Ohne sie läuft die Handy-Suche
// nur einmal pro Stunde (erster Lauf nach voller Stunde), damit der Schnellcheck sein Budget behält.
const ownKeys = Boolean(process.env.EBAY_HANDY_CLIENT_ID && process.env.EBAY_HANDY_CLIENT_SECRET);
const CLIENT_ID = process.env.EBAY_HANDY_CLIENT_ID || process.env.EBAY_CLIENT_ID;
const CLIENT_SECRET = process.env.EBAY_HANDY_CLIENT_SECRET || process.env.EBAY_CLIENT_SECRET;
const NTFY_TOPIC = process.env.NTFY_TOPIC_HANDY || process.env.NTFY_TOPIC;
const { NTFY_URL = "https://ntfy.sh", HANDY_FORCE, HANDY_DRY } = process.env;
if (!ownKeys && !HANDY_FORCE && new Date(now).getUTCMinutes() >= 20) {
  console.log("Keine eigenen Handy-Keys (EBAY_HANDY_CLIENT_ID) – mit den gemeinsamen Keys nur einmal pro Stunde. Übersprungen.");
  process.exit(0);
}

async function search(token, params) {
  const p = { category_ids: config.categoryIds, ...params };
  const res = await fetch(`${API}/buy/browse/v1/item_summary/search?` + new URLSearchParams(p), {
    headers: { Authorization: `Bearer ${token}`, "X-EBAY-C-MARKETPLACE-ID": config.marketplace, "Accept-Language": "de-DE" },
  });
  if (!res.ok) throw new Error(`Suche fehlgeschlagen (${params.q}): ${res.status} ${await res.text()}`);
  return (await res.json()).itemSummaries ?? [];
}

// ---- Titel auswerten ----

// Speicher: 128/256/512 GB oder 1 TB. RAM-Angaben (12/16 GB) zählen nicht; Variantenangebote
// ("128GB/256GB") sind nicht eindeutig → null.
export function parseStorage(title) {
  const t = title.toLowerCase();
  if (/\b(128|256|512)\s*gb?\s*\/\s*(128|256|512|1\s*tb)/.test(t)) return null;
  const tb = /\b1\s*tb\b/.test(t);
  const gb = [...t.matchAll(/\b(128|256|512)\s*gb\b/g)].map((m) => Number(m[1]));
  if (tb && !gb.length) return 1024;
  return gb.length ? gb[0] : null;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function excludedTerm(title, terms) {
  const t = title.toLowerCase();
  return terms.find((term) => new RegExp(`(^|[^a-z0-9äöü])${escapeRe(term)}([^a-z0-9äöü]|$)`).test(t));
}

function trusted(i) {
  const score = Number(i.seller?.feedbackScore), positive = Number(i.seller?.feedbackPercentage);
  if (Number.isFinite(score) && score < config.minSellerFeedback) return false;
  if (Number.isFinite(positive) && positive > 0 && positive < config.minSellerPositive) return false; // 0.0 = unbekannt
  return true;
}

function rejectReason(i, s, pattern) {
  if (i.conditionId === "7000") return "Zustand: defekt";
  if (!domestic(i)) return "nicht auf ebay.de in Euro oder Standort nicht Deutschland";
  if (!trusted(i)) return `Verkäufer: ${i.seller?.feedbackScore ?? "?"} Bewertungen, ${i.seller?.feedbackPercentage ?? "?"} % positiv`;
  if (!pattern.test(i.title ?? "")) return "Modell nicht eindeutig im Titel";
  const term = excludedTerm(i.title ?? "", [...config.exclude, ...(s.exclude ?? [])]);
  if (term) return `Ausschlusswort „${term}“`;
  if (s.minPrice && totalPrice(i) < s.minPrice && !i.buyingOptions?.includes("AUCTION")) return `unter Mindestpreis ${s.minPrice} € (Zubehör?)`;
  return null;
}

// ---- Hauptlauf ----

const result = { updatedAt: new Date(now).toISOString(), dealThreshold: config.dealThreshold, ownKeys, models: [], markets: [], deals: [], rejected: [], errors: [] };
const histFile = join(stateDir, "handy-history.json"), notifiedFile = join(stateDir, "handy-notified.json");

if (!CLIENT_ID || !CLIENT_SECRET) {
  result.errors.push("Keine eBay-API-Keys hinterlegt.");
} else {
  const token = await getToken(CLIENT_ID, CLIENT_SECRET);
  const hist = await readFile(histFile, "utf8").then(JSON.parse).catch(() => ({}));
  hist.auctions ??= {}; hist.ended ??= []; hist.snapshots ??= {};
  const where = `priceCurrency:${config.currency},itemLocationCountry:DE,conditionIds:{${config.conditionIds}}`;

  const offers = new Map(), rejected = [], reasons = {};
  let calls = 0;
  for (const s of config.searches) {
    const pattern = new RegExp(s.pattern, "i");
    try {
      const [fixed, auctions] = await Promise.all([
        search(token, { q: s.query, filter: `${where},buyingOptions:{FIXED_PRICE}`, sort: "newlyListed", limit: "200" }),
        search(token, { q: s.query, filter: `${where},buyingOptions:{AUCTION}`, sort: "endingSoonest", limit: "100" }),
      ]);
      calls += 2;
      for (const i of [...fixed, ...auctions]) {
        if (offers.has(i.itemId)) continue;
        const reason = rejectReason(i, s, pattern);
        if (reason) {
          const kind = reason.replace(/„.*“|: .*Bewertungen.*|\d+ €.*/g, "").trim();
          reasons[kind] = (reasons[kind] ?? 0) + 1;
          if (!/Modell/.test(reason) && !i.buyingOptions?.includes("AUCTION") && totalPrice(i) >= (s.minPrice ?? 0)) {
            rejected.push({ model: s.label, price: round2(totalPrice(i)), title: i.title, url: i.itemWebUrl, reason });
          }
          continue;
        }
        const storage = parseStorage(i.title);
        offers.set(i.itemId, { item: i, s, storage, total: totalPrice(i), auction: i.buyingOptions?.includes("AUCTION") ?? false,
          isNew: ["1000", "1500"].includes(i.conditionId) });
      }
    } catch (e) {
      result.errors.push(e.message);
    }
  }
  console.log(`${offers.size} Handy-Angebote ausgewertet (${calls} Suchen) – verworfen: ` + Object.entries(reasons).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(", "));

  // ---- Beendete Auktionen: echter Endpreis per getItem ----
  for (const o of offers.values()) {
    if (!o.auction) continue;
    const i = o.item;
    hist.auctions[i.itemId] = { title: i.title, url: i.itemWebUrl, model: o.s.label, storage: o.storage, endsAt: i.itemEndDate ?? null, bid: round2(o.total), bids: i.bidCount ?? 0 };
  }
  let settled = 0, sold = 0;
  for (const [id, a] of Object.entries(hist.auctions)) {
    const end = a.endsAt ? Date.parse(a.endsAt) : NaN;
    if (offers.has(id) || !(end < now - 5 * MIN)) continue;
    if (settled >= config.maxSettlePerRun) break;
    settled++;
    const r = await getItem(token, id).catch(() => null);
    if (!r) continue;
    let price = a.bid, bids = a.bids, res = "unknown";
    if (!r.gone) {
      const it = r.item, ship = num(it.shippingOptions?.[0]?.shippingCost);
      bids = it.bidCount ?? 0;
      price = round2(num(it.currentBidPrice ?? it.price) + (Number.isFinite(ship) ? ship : 0));
      res = it.reservePriceMet === false ? "reserve" : bids > 0 ? "sold" : "nobids";
    }
    if (res === "sold") sold++;
    hist.ended.unshift({ at: end, id, title: a.title, url: a.url, model: a.model, storage: a.storage, price, bids, result: res });
    delete hist.auctions[id];
  }
  for (const [id, a] of Object.entries(hist.auctions)) if (!a.endsAt || Date.parse(a.endsAt) < now - 7 * 864e5) delete hist.auctions[id];
  hist.ended = hist.ended.filter((x) => x.at > now - WINDOW);

  // ---- Märkte ----
  const groups = new Map();
  const add = (key, o) => { const l = groups.get(key) ?? []; l.push(o); groups.set(key, l); };
  for (const o of offers.values()) { add(o.s.label, o); if (o.storage) add(`${o.s.label}|${o.storage}`, o); }
  const marketOf = new Map();
  function makeMarket(key, list, s, storage) {
    const bins = list.filter((o) => !o.auction).sort((a, c) => a.total - c.total);
    const used = bins.filter((o) => !o.isNew), fresh = bins.filter((o) => o.isNew);
    const soldPrices = hist.ended.filter((x) => x.model === s.label && x.result === "sold" && (!storage || x.storage === storage)).map((x) => x.price);
    const soldMedian = soldPrices.length ? median(soldPrices) : NaN;
    // Ausreißer nach unten (Lockangebote, Zubehör) und oben (Fantasiepreise) nicht mitzählen
    const trim = (l) => { const m = median(l.map((o) => o.total)); return l.filter((o) => o.total >= m * 0.6 && o.total <= m * 1.6); };
    const usedMed = used.length >= config.minOffers ? median(trim(used).map((o) => o.total)) : NaN;
    const newMed = fresh.length >= 3 ? median(trim(fresh).map((o) => o.total)) : NaN;
    const refUsed = soldPrices.length >= config.minSold ? soldMedian : usedMed;
    return {
      key, model: s.label, storage, offers: bins.length, used: used.length, auctions: list.length - bins.length,
      referenceUsed: round(refUsed), referenceNew: round(Number.isFinite(newMed) ? newMed : refUsed),
      basis: soldPrices.length >= config.minSold ? "sold" : "offers", offersMedian: round(usedMed),
      soldMedian: round(soldMedian), soldCount: soldPrices.length, maxPrice: s.maxPrice ?? null,
      cheapestBin: bins[0] ? { id: bins[0].item.itemId, price: round2(bins[0].total), url: bins[0].item.itemWebUrl, title: bins[0].item.title } : null,
    };
  }
  for (const s of config.searches) {
    const all = groups.get(s.label) ?? [];
    const base = makeMarket(s.label, all, s, null);
    result.models.push(base);
    (hist.snapshots[s.label] ??= []).push([now, base.cheapestBin?.price ?? null, base.offersMedian, base.offers]);
    for (const storage of [128, 256, 512, 1024]) {
      const list = groups.get(`${s.label}|${storage}`);
      if (!list) continue;
      const m = makeMarket(`${s.label} ${storage === 1024 ? "1 TB" : storage + " GB"}`, list, s, storage);
      // Zu wenig Vergleich in der Speichergröße → Referenz des ganzen Modells
      if (m.referenceUsed == null) { m.referenceUsed = base.referenceUsed; m.referenceNew = base.referenceNew; m.basis = base.basis + "-modell"; }
      result.markets.push(m);
      marketOf.set(`${s.label}|${storage}`, m);
    }
    marketOf.set(s.label, base);
  }
  for (const key of Object.keys(hist.snapshots)) {
    hist.snapshots[key] = hist.snapshots[key].filter((x) => x[0] > now - WINDOW);
    if (!hist.snapshots[key].length) delete hist.snapshots[key];
  }

  // ---- Schnäppchen ----
  const all = [];
  for (const o of offers.values()) {
    const m = (o.storage && marketOf.get(`${o.s.label}|${o.storage}`)) || marketOf.get(o.s.label);
    const refRaw = o.isNew ? m.referenceNew : m.referenceUsed;
    const caps = [refRaw ? refRaw * config.dealThreshold : null, o.s.maxPrice ?? null].filter((v) => v != null);
    const limit = caps.length ? Math.min(...caps) : null;
    const i = o.item;
    const entry = {
      id: i.itemId, title: i.title, url: i.itemWebUrl, image: i.image?.imageUrl ?? i.thumbnailImages?.[0]?.imageUrl ?? null,
      model: o.s.label, storage: o.storage, market: m.key, condition: i.condition ?? null, isNew: o.isNew,
      auction: o.auction, bids: o.auction ? i.bidCount ?? 0 : null, endsAt: i.itemEndDate ?? null,
      startedAt: i.itemCreationDate ?? null, bestOffer: i.buyingOptions?.includes("BEST_OFFER") ?? false,
      seller: i.seller ? { name: i.seller.username ?? null, score: i.seller.feedbackScore ?? null, positive: i.seller.feedbackPercentage ?? null } : null,
      price: round2(o.total), shipping: round2(num(i.shippingOptions?.[0]?.shippingCost)),
      reference: refRaw ?? null, basis: m.basis, limit: round(limit),
      discount: refRaw ? Math.round((1 - o.total / refRaw) * 100) : null,
    };
    all.push(entry);
    if (limit == null || o.total > limit) continue;
    // Auktionen erst im letzten Tag zeigen; der Rabatt beim aktuellen Gebot sagt erst kurz vor Ende etwas
    if (o.auction) {
      const left = (Date.parse(i.itemEndDate) - now) / MIN;
      if (!(left <= 24 * 60)) continue;
      if (left > 120) entry.discount = null;
    }
    if (refRaw && o.total < refRaw * config.floorRatio && !o.auction) continue;
    result.deals.push(entry);
  }
  result.deals.sort((a, c) => (c.discount ?? -1e9) - (a.discount ?? -1e9));
  result.offers = all.map(({ image, startedAt, ...x }) => x);
  result.rejected = rejected.sort((a, c) => a.price - c.price).slice(0, 20);
  result.offerCount = offers.size;

  // ---- ntfy ----
  const notifiedRaw = await readFile(notifiedFile, "utf8").then(JSON.parse).catch(() => null);
  const firstRun = notifiedRaw == null;
  const notified = notifiedRaw ?? {};
  const toSend = [];
  for (const d of result.deals) {
    if (d.auction) {
      const left = (Date.parse(d.endsAt) - now) / MIN;
      if (left > 0 && left <= config.notify.auctionMinutes && !notified[`${d.id}:a`]) toSend.push([`${d.id}:a`, d]);
    } else if (!notified[`${d.id}:b`]) {
      toSend.push([`${d.id}:b`, d]);
    }
  }
  const page = process.env.PAGE_URL ? `${process.env.PAGE_URL.replace(/\/$/, "")}/#handy` : null;
  async function ntfy(body) {
    if (HANDY_DRY || !NTFY_TOPIC) { console.log(`  [ntfy${NTFY_TOPIC ? " – Testlauf" : " – kein NTFY_TOPIC"}] ${body.title}\n    ${body.message.replace(/\n/g, "\n    ")}`); return true; }
    const res = await fetch(NTFY_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ topic: NTFY_TOPIC, ...body }) });
    if (!res.ok) console.warn(`  ntfy fehlgeschlagen: ${res.status} ${await res.text()}`);
    return res.ok;
  }
  const sellerLine = (d) => d.seller ? `Verkäufer: ${d.seller.name ?? "?"} (${d.seller.score ?? "?"} Bew., ${d.seller.positive ?? "?"} %)` : null;
  if (firstRun && toSend.filter(([, d]) => !d.auction).length > 3) {
    // Erster Lauf: eine Übersicht statt Dutzender Einzelmeldungen; alles Bisherige gilt als gemeldet
    const bins = toSend.filter(([, d]) => !d.auction).map(([, d]) => d).sort((a, c) => a.price - c.price);
    await ntfy({ title: `📱 ${bins.length} Handy-Schnäppchen (Sofortkauf)`, tags: ["iphone"], priority: 3, click: page ?? bins[0].url,
      message: bins.slice(0, 8).map((d) => `${euro(d.price)} · ${d.market} · −${d.discount ?? "?"} %`).join("\n") + "\nAb jetzt nur noch neue Angebote einzeln." });
    for (const [k, d] of toSend) if (!d.auction) notified[k] = now;
  }
  for (const [k, d] of toSend) {
    if (notified[k]) continue;
    // Uralt-Angebote, die nur neu im Filter auftauchen, nicht mehr laut melden
    if (!d.auction && d.startedAt && Date.parse(d.startedAt) < now - config.notify.maxAgeMinutes * MIN && !firstRun && d.discount < 25) { notified[k] = now; continue; }
    const left = d.auction ? Math.round((Date.parse(d.endsAt) - now) / MIN) : null;
    const lines = [
      d.title,
      d.auction ? `Aktuelles Gebot ${euro(d.price)} inkl. Versand (${d.bids} Gebote), endet in ${left} min`
        : `${euro(d.price)} inkl. Versand${d.bestOffer ? " · Preisvorschlag möglich" : ""}`,
      d.reference ? `Marktpreis ${d.market}: ${euro(d.reference)} (${d.basis.startsWith("sold") ? "Verkäufe" : "Angebote"}) → −${d.discount} %` : `Obergrenze ${euro(d.limit)}`,
      d.auction ? `Höchstgebot bis zur Schnäppchen-Grenze: ${euro(d.limit - (d.shipping ?? 0))}${d.shipping ? ` + ${euro(d.shipping)} Versand` : ""}` : null,
      d.condition, sellerLine(d),
    ].filter(Boolean);
    const ok = await ntfy({
      title: `${d.auction ? "🔨" : "🛒"} ${d.model}${d.storage ? ` ${d.storage === 1024 ? "1 TB" : d.storage + " GB"}` : ""} für ${euro(d.price)}`,
      message: lines.join("\n"), click: d.url, tags: ["iphone"],
      priority: d.auction ? 4 : (d.discount ?? 0) >= 25 ? 5 : 4,
      ...(d.image ? { attach: d.image } : {}),
    });
    if (ok) notified[k] = now;
  }
  for (const [k, t] of Object.entries(notified)) if (t < now - 14 * 864e5) delete notified[k];

  result.calls = calls + settled;
  if (!HANDY_DRY) {
    await writeFile(histFile, JSON.stringify(hist));
    await writeFile(notifiedFile, JSON.stringify(notified));
  }
  await writeFile(join(stateDir, "handy-stats.json"), JSON.stringify({ updatedAt: result.updatedAt, ended: hist.ended, series: hist.snapshots }));
  console.log(`Statistik: ${Object.keys(hist.auctions).length} Auktionen beobachtet, ${settled} beendet geprüft (${sold} verkauft), ${hist.ended.length} beendete in 30 Tagen.`);
  console.log(`${result.deals.length} Schnäppchen, ${toSend.length} neu zu melden${firstRun ? " (erster Lauf)" : ""}.`);
  for (const m of result.models) {
    console.log(`  ${m.model}: ${m.offers} Sofortkäufe (${m.used} gebr.), ${m.auctions} Auktionen, Referenz gebr. ${m.referenceUsed ?? "–"} € / neu ${m.referenceNew ?? "–"} €${m.maxPrice ? `, max. ${m.maxPrice} €` : ""}, günstigster ${m.cheapestBin?.price ?? "–"} €`);
  }
}

const json = JSON.stringify(result, null, 2);
await writeFile(outFile, json);
await writeFile(join(stateDir, "handy.json"), json); // für die Seite (deals.yml holt sie aus dem Branch handy)
for (const e of result.errors) console.warn("  " + e);
