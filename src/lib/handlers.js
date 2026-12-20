// FinPulse handlers: live stock quotes, FX rates, SEC EDGAR filings, World Bank macro data, market movers,
// company briefs and multi-stock comparisons.
// Only free, unauthenticated public APIs (Yahoo Finance chart API, Frankfurter ECB, open.er-api.com, SEC EDGAR, World Bank).

export const UPSTREAM_TIMEOUT_MS = 9000;
export const SEC_USER_AGENT = "FinPulse/1.0 (arnolddd@mail.grokbot.com)";
const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
const GENERIC_UA = "FinPulse-x402/1.0 (+https://finpulse-x402-api.vercel.app; contact: arnolddd@mail.grokbot.com)";

export class InputError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

// ---------------- utils ----------------
const round = (n, d = 4) => (typeof n === "number" && Number.isFinite(n) ? Number(n.toFixed(d)) : null);
const pct = (a, b) => (Number.isFinite(a) && Number.isFinite(b) && b !== 0 ? ((a - b) / b) * 100 : null);
const clampInt = (v, def, min, max) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.floor(n)));
};
const str = (v, max = 40) => (typeof v === "string" ? v.trim().slice(0, max) : typeof v === "number" ? String(v) : "");
const isoDate = ts => new Date(ts * 1000).toISOString().slice(0, 10);
const daysSince = iso => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.max(0, Math.floor((Date.now() - t) / 86400000)) : null;
};
const mean = arr => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
const stdev = arr => {
  if (arr.length < 2) return null;
  const m = mean(arr);
  return Math.sqrt(arr.reduce((a, b) => a + (b - m) ** 2, 0) / (arr.length - 1));
};

async function fetchJson(url, opts = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || UPSTREAM_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { accept: "application/json", "user-agent": opts.ua || GENERIC_UA, ...(opts.headers || {}) },
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-json */ }
    return { ok: res.ok, status: res.status, json };
  } catch (err) {
    return { ok: false, status: 0, json: null, error: err?.name === "AbortError" ? "timeout" : (err?.message || "fetch failed") };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------- tickers ----------------
const TICKER_RE = /^[A-Z0-9^][A-Z0-9.\-^=]{0,14}$/;
export function normalizeTicker(v) {
  let t = str(v, 20).toUpperCase().replace(/\s+/g, "");
  if (!t) return "";
  // Yahoo uses '-' for share classes (BRK.B -> BRK-B)
  if (/^[A-Z]+\.[A-Z]$/.test(t)) t = t.replace(".", "-");
  return TICKER_RE.test(t) ? t : "";
}

// ---------------- Yahoo Finance chart ----------------
async function yahooChart(ticker, range) {
  let last = null;
  for (const host of ["query1.finance.yahoo.com", "query2.finance.yahoo.com"]) {
    const r = await fetchJson("https://" + host + "/v8/finance/chart/" + encodeURIComponent(ticker) + "?interval=1d&range=" + range + "&includePrePost=false", { ua: BROWSER_UA });
    if (r.ok && r.json?.chart?.result?.[0]) return r.json.chart.result[0];
    last = r;
    if (r.status === 404) break;
  }
  if (last?.status === 404 || last?.json?.chart?.error) throw new InputError("Ticker not found on Yahoo Finance: " + ticker, 404);
  throw new Error("Yahoo Finance upstream unavailable for " + ticker + (last?.error ? " (" + last.error + ")" : last?.status ? " (HTTP " + last.status + ")" : ""));
}

function parseChart(res) {
  const meta = res.meta || {};
  const ts = res.timestamp || [];
  const q = res.indicators?.quote?.[0] || {};
  const adj = res.indicators?.adjclose?.[0]?.adjclose || [];
  const bars = [];
  for (let i = 0; i < ts.length; i++) {
    const close = q.close?.[i];
    if (close == null || !Number.isFinite(close)) continue;
    bars.push({
      date: isoDate(ts[i] + (meta.gmtoffset || 0)),
      open: round(q.open?.[i], 4),
      high: round(q.high?.[i], 4),
      low: round(q.low?.[i], 4),
      close: round(close, 4),
      adjClose: round(adj[i] ?? close, 4),
      volume: q.volume?.[i] ?? null,
    });
  }
  return { meta, bars };
}

function previousCloseFrom(meta, bars) {
  if (bars.length >= 2) {
    const last = bars[bars.length - 1];
    const price = meta.regularMarketPrice;
    // If the last bar is the current session, previous close is the bar before it.
    if (price != null && Math.abs(last.close - price) / price < 0.02) return bars[bars.length - 2].close;
    return last.close;
  }
  return meta.chartPreviousClose ?? meta.previousClose ?? null;
}

function seriesStats(bars) {
  const closes = bars.map(b => b.adjClose ?? b.close).filter(v => Number.isFinite(v) && v > 0);
  if (closes.length < 2) return { periodReturnPercent: null, annualizedVolatilityPercent: null, maxDrawdownPercent: null };
  const rets = [];
  for (let i = 1; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const sd = stdev(rets);
  let peak = closes[0], maxDd = 0;
  for (const c of closes) {
    if (c > peak) peak = c;
    const dd = (c - peak) / peak;
    if (dd < maxDd) maxDd = dd;
  }
  return {
    periodReturnPercent: round(pct(closes[closes.length - 1], closes[0]), 2),
    annualizedVolatilityPercent: sd == null ? null : round(sd * Math.sqrt(252) * 100, 2),
    maxDrawdownPercent: round(maxDd * 100, 2),
  };
}

const QUOTE_RANGES = ["1d", "5d", "1mo", "3mo", "1y"];

// ---------------- 1. stock quote ($0.01) ----------------
export async function stockQuote(body = {}) {
  const ticker = normalizeTicker(body.ticker ?? body.symbol) || "AAPL";
  const range = QUOTE_RANGES.includes(body.range) ? body.range : "1mo";
  const fetchRange = range === "1d" ? "5d" : range; // need a previous close even for 1d
  const { meta, bars } = parseChart(await yahooChart(ticker, fetchRange));
  if (!bars.length && meta.regularMarketPrice == null) throw new InputError("No price data for ticker: " + ticker, 404);
  const price = meta.regularMarketPrice ?? bars[bars.length - 1]?.close ?? null;
  const prev = previousCloseFrom(meta, bars);
  const vols = bars.map(b => b.volume).filter(v => Number.isFinite(v) && v > 0);
  const first = bars[0]?.adjClose ?? bars[0]?.close;
  const shown = range === "1d" ? bars.slice(-1) : bars;
  return {
    ticker: meta.symbol || ticker,
    name: meta.longName || meta.shortName || null,
    instrumentType: meta.instrumentType || null,
    currency: meta.currency || null,
    exchange: meta.fullExchangeName || meta.exchangeName || null,
    regularMarketPrice: round(price, 4),
    previousClose: round(prev, 4),
    change: price != null && prev != null ? round(price - prev, 4) : null,
    changePercent: round(pct(price, prev), 2),
    dayHigh: round(meta.regularMarketDayHigh, 4),
    dayLow: round(meta.regularMarketDayLow, 4),
    fiftyTwoWeekHigh: round(meta.fiftyTwoWeekHigh, 4),
    fiftyTwoWeekLow: round(meta.fiftyTwoWeekLow, 4),
    distanceFrom52WeekHighPercent: meta.fiftyTwoWeekHigh ? round(pct(price, meta.fiftyTwoWeekHigh), 2) : null,
    volume: meta.regularMarketVolume ?? null,
    averageVolume: vols.length ? Math.round(mean(vols)) : null,
    range,
    periodReturnPercent: round(pct(bars[bars.length - 1]?.adjClose, first), 2),
    marketTime: meta.regularMarketTime ? new Date(meta.regularMarketTime * 1000).toISOString() : null,
    recentBars: shown.slice(-30),
    source: "Yahoo Finance chart API",
    generatedAt: new Date().toISOString(),
  };
}

// ---------------- 2. FX rates ($0.01) ----------------
const CCY_RE = /^[A-Z]{3}$/;
const DEFAULT_TARGETS = ["EUR", "GBP", "JPY", "CHF", "CAD", "RON", "HUF"];

async function fxLatest(base) {
  const f = await fetchJson("https://api.frankfurter.dev/v1/latest?base=" + base);
  if (f.ok && f.json?.rates) return { source: "Frankfurter (ECB reference rates)", date: f.json.date, rates: { ...f.json.rates, [base]: 1 } };
  const e = await fetchJson("https://open.er-api.com/v6/latest/" + base);
  if (e.ok && e.json?.result === "success" && e.json.rates) {
    return { source: "open.er-api.com (fallback)", date: e.json.time_last_update_unix ? isoDate(e.json.time_last_update_unix) : null, rates: e.json.rates };
  }
  if (f.status === 404 || f.status === 422) throw new InputError("Unsupported base currency: " + base);
  throw new Error("FX upstream unavailable");
}

export async function fxRates(body = {}) {
  const base = (str(body.base, 3) || "USD").toUpperCase();
  if (!CCY_RE.test(base)) throw new InputError("base must be a 3-letter ISO currency code");
  let targets = Array.isArray(body.targets) ? body.targets.map(t => str(t, 3).toUpperCase()).filter(t => CCY_RE.test(t)) : [];
  targets = [...new Set(targets)].slice(0, 40);
  if (!targets.length) targets = base === "USD" ? DEFAULT_TARGETS : ["USD", ...DEFAULT_TARGETS.filter(t => t !== base)].slice(0, 7);
  let amount = Number(body.amount);
  if (!Number.isFinite(amount) || amount <= 0) amount = 1;
  const { source, date, rates } = await fxLatest(base);
  const out = [];
  const unavailable = [];
  for (const t of targets) {
    const r = rates[t];
    if (!Number.isFinite(r)) { unavailable.push(t); continue; }
    out.push({ currency: t, rate: round(r, 6), convertedAmount: round(amount * r, 4), inverseRate: round(1 / r, 6) });
  }
  return {
    base,
    amount,
    date,
    rates: out,
    ...(unavailable.length ? { unavailable } : {}),
    source,
    generatedAt: new Date().toISOString(),
  };
}

// ---------------- SEC EDGAR ----------------
let tickerCache = { at: 0, map: null };
async function secTickerMap() {
  if (tickerCache.map && Date.now() - tickerCache.at < 24 * 3600 * 1000) return tickerCache.map;
  const r = await fetchJson("https://www.sec.gov/files/company_tickers.json", { ua: SEC_USER_AGENT, timeoutMs: 12000 });
  if (!r.ok || !r.json) {
    if (tickerCache.map) return tickerCache.map;
    throw new Error("SEC EDGAR ticker list unavailable");
  }
  const map = new Map();
  for (const row of Object.values(r.json)) {
    if (!row?.ticker) continue;
    const key = String(row.ticker).toUpperCase();
    map.set(key, { cik: Number(row.cik_str), title: row.title });
    map.set(key.replace(/\./g, "-"), { cik: Number(row.cik_str), title: row.title });
  }
  tickerCache = { at: Date.now(), map };
  return map;
}

const cik10 = cik => String(cik).padStart(10, "0");

async function resolveSecCompany(ticker) {
  const map = await secTickerMap();
  const hit = map.get(ticker) || map.get(ticker.replace(/-/g, "."));
  if (!hit) throw new InputError("Ticker not found in SEC EDGAR company list: " + ticker + " (US-listed companies only; crypto pairs like BTC-USD have no SEC filings)", 404);
  return hit;
}

const submissionsCache = new Map();
async function secSubmissions(cik) {
  const key = cik10(cik);
  const c = submissionsCache.get(key);
  if (c && Date.now() - c.at < 30 * 60 * 1000) return c.data;
  const r = await fetchJson("https://data.sec.gov/submissions/CIK" + key + ".json", { ua: SEC_USER_AGENT, timeoutMs: 12000 });
  if (!r.ok || !r.json) throw new Error("SEC EDGAR submissions unavailable for CIK " + key);
  if (submissionsCache.size > 200) submissionsCache.clear();
  submissionsCache.set(key, { at: Date.now(), data: r.json });
  return r.json;
}

function filingUrl(cik, accession, primaryDocument) {
  const acc = String(accession || "").replace(/-/g, "");
  return "https://www.sec.gov/Archives/edgar/data/" + Number(cik) + "/" + acc + "/" + (primaryDocument || "");
}

function listFilings(sub, cik) {
  const r = sub.filings?.recent || {};
  const n = (r.form || []).length;
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push({
      form: r.form[i],
      filingDate: r.filingDate[i],
      reportDate: r.reportDate[i] || null,
      accessionNumber: r.accessionNumber[i],
      primaryDocument: r.primaryDocument[i] || null,
      primaryDocDescription: r.primaryDocDescription[i] || null,
      items: r.items?.[i] || null,
      isXBRL: !!r.isXBRL?.[i],
      url: filingUrl(cik, r.accessionNumber[i], r.primaryDocument[i]),
      filingIndexUrl: "https://www.sec.gov/Archives/edgar/data/" + Number(cik) + "/" + String(r.accessionNumber[i]).replace(/-/g, "") + "/",
    });
  }
  return out;
}

function companyProfile(sub, cik, ticker) {
  return {
    companyName: sub.name || null,
    ticker,
    cik: cik10(cik),
    sic: sub.sic || null,
    industry: sub.sicDescription || null,
    fiscalYearEnd: sub.fiscalYearEnd || null,
    exchanges: sub.exchanges || [],
    category: sub.category || null,
    stateOfIncorporation: sub.stateOfIncorporation || null,
    entityType: sub.entityType || null,
    secCompanyUrl: "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=" + cik10(cik) + "&type=&dateb=&owner=include&count=40",
  };
}

// ---------------- 3. SEC filings ($0.02) ----------------
export async function secFilings(body = {}) {
  const ticker = normalizeTicker(body.ticker ?? body.symbol) || "AAPL";
  let forms = Array.isArray(body.forms) ? body.forms.map(f => str(f, 12).toUpperCase()).filter(Boolean) : [];
  if (!forms.length && typeof body.forms === "string") forms = body.forms.split(",").map(f => f.trim().toUpperCase()).filter(Boolean);
  if (!forms.length) forms = ["10-K", "10-Q", "8-K"];
  forms = [...new Set(forms)].slice(0, 20);
  const limit = clampInt(body.limit, 10, 1, 50);
  const { cik } = await resolveSecCompany(ticker);
  const sub = await secSubmissions(cik);
  const all = listFilings(sub, cik);
  const wanted = new Set(forms);
  const matched = all.filter(f => wanted.has(String(f.form).toUpperCase()) || wanted.has(String(f.form).toUpperCase().replace(/\/A$/, "")));
  const counts = {};
  for (const f of all) counts[f.form] = (counts[f.form] || 0) + 1;
  return {
    ...companyProfile(sub, cik, ticker),
    formsRequested: forms,
    filingsReturned: Math.min(limit, matched.length),
    totalMatchingInRecent: matched.length,
    filings: matched.slice(0, limit),
    latestFilingAnyForm: all[0] ? { form: all[0].form, filingDate: all[0].filingDate, url: all[0].url } : null,
    recentFormCounts: Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 12)),
    source: "SEC EDGAR submissions API",
    generatedAt: new Date().toISOString(),
  };
}

// ---------------- 4. macro country ($0.02) ----------------
const MACRO_INDICATORS = [
  { key: "gdpCurrentUsd", id: "NY.GDP.MKTP.CD", label: "GDP (current US$)", unit: "USD" },
  { key: "gdpGrowthPercent", id: "NY.GDP.MKTP.KD.ZG", label: "GDP growth (annual %)", unit: "%" },
  { key: "inflationCpiPercent", id: "FP.CPI.TOTL.ZG", label: "Inflation, consumer prices (annual %)", unit: "%" },
  { key: "unemploymentPercent", id: "SL.UEM.TOTL.ZS", label: "Unemployment, total (% of labor force, modeled ILO)", unit: "%" },
  { key: "population", id: "SP.POP.TOTL", label: "Population, total", unit: "people" },
];

async function worldBankIndicator(country, ind) {
  const url = "https://api.worldbank.org/v2/country/" + country + "/indicator/" + ind.id + "?format=json&per_page=10";
  // The World Bank API intermittently stalls; use short timeouts with retries.
  let r;
  for (let i = 0; i < 3; i++) {
    r = await fetchJson(url, { timeoutMs: 4000 });
    if (r.ok && Array.isArray(r.json)) break;
  }
  if (!r.ok || !Array.isArray(r.json)) return { error: true, status: r.status, rows: [] };
  if (r.json[0]?.message) return { invalid: true, rows: [] };
  const rows = Array.isArray(r.json[1]) ? r.json[1] : [];
  return { rows };
}

export async function macroCountry(body = {}) {
  const country = (str(body.country ?? body.countryCode, 3) || "US").toUpperCase();
  if (!/^[A-Z]{2,3}$/.test(country)) throw new InputError("country must be an ISO-2 or ISO-3 code, e.g. US or USA");
  const results = await Promise.all(MACRO_INDICATORS.map(ind => worldBankIndicator(country, ind)));
  // World Bank occasionally drops a request; only 404 if no indicator returned data and at least one said the code is invalid.
  if (results.every(r => !r.rows.length) && results.some(r => r.invalid)) throw new InputError("Unknown country code: " + country, 404);
  if (results.every(r => !r.rows.length)) throw new Error("World Bank API returned no data for " + country);
  if (results.every(r => r.error)) throw new Error("World Bank API unavailable");
  const indicators = {};
  let meta = null;
  for (let i = 0; i < MACRO_INDICATORS.length; i++) {
    const ind = MACRO_INDICATORS[i];
    const rows = results[i].rows;
    if (!meta) meta = rows.find(r => r.country)?.country ? rows.find(r => r.country) : null;
    const valid = rows.filter(r => r.value != null && Number.isFinite(Number(r.value)));
    const latest = valid[0] || null;
    const prior = valid[1] || null;
    indicators[ind.key] = {
      indicator: ind.id,
      label: ind.label,
      unit: ind.unit,
      value: latest ? round(Number(latest.value), ind.unit === "%" ? 2 : 0) : null,
      year: latest ? latest.date : null,
      previousValue: prior ? round(Number(prior.value), ind.unit === "%" ? 2 : 0) : null,
      previousYear: prior ? prior.date : null,
      history: valid.slice(0, 5).map(r => ({ year: r.date, value: round(Number(r.value), ind.unit === "%" ? 2 : 0) })),
    };
  }
  const iso3 = meta?.countryiso3code || null;
  const gdp = indicators.gdpCurrentUsd.value, pop = indicators.population.value;
  const summary = (meta?.country?.value || country) + ": " +
    (gdp != null ? "GDP $" + (gdp / 1e12 >= 1 ? round(gdp / 1e12, 2) + "T" : round(gdp / 1e9, 1) + "B") + " (" + indicators.gdpCurrentUsd.year + ")" : "GDP n/a") +
    ", growth " + (indicators.gdpGrowthPercent.value ?? "n/a") + "%, inflation " + (indicators.inflationCpiPercent.value ?? "n/a") + "%, unemployment " +
    (indicators.unemploymentPercent.value ?? "n/a") + "%, population " + (pop != null ? (pop / 1e6).toFixed(1) + "M" : "n/a") + ".";
  return {
    country: { input: country, iso2: meta?.country?.id || null, iso3, name: meta?.country?.value || null },
    indicators,
    gdpPerCapitaUsd: gdp != null && pop ? round(gdp / pop, 0) : null,
    summary,
    source: "World Bank Open Data API",
    generatedAt: new Date().toISOString(),
  };
}

// ---------------- quotes batch helper ----------------
async function quickQuote(ticker, range = "5d") {
  try {
    const { meta, bars } = parseChart(await yahooChart(ticker, range));
    const price = meta.regularMarketPrice ?? bars[bars.length - 1]?.close ?? null;
    const prev = previousCloseFrom(meta, bars);
    return {
      ok: true, ticker: meta.symbol || ticker, name: meta.longName || meta.shortName || null, currency: meta.currency || null,
      price: round(price, 4), previousClose: round(prev, 4), changePercent: round(pct(price, prev), 2),
      fiftyTwoWeekHigh: round(meta.fiftyTwoWeekHigh, 4), fiftyTwoWeekLow: round(meta.fiftyTwoWeekLow, 4),
      volume: meta.regularMarketVolume ?? null, bars, meta,
    };
  } catch (err) {
    return { ok: false, ticker, error: err.message };
  }
}

// ---------------- 5. market movers ($0.02) ----------------
const DEFAULT_WATCHLIST = ["SPY", "QQQ", "DIA", "IWM", "NVDA", "AAPL", "MSFT", "GOOGL", "AMZN", "META", "TSLA", "BTC-USD", "ETH-USD"];

export async function marketMovers(body = {}) {
  let list = Array.isArray(body.watchlist) ? body.watchlist : typeof body.watchlist === "string" ? body.watchlist.split(",") : [];
  list = [...new Set(list.map(normalizeTicker).filter(Boolean))].slice(0, 25);
  const custom = list.length > 0;
  if (!custom) list = DEFAULT_WATCHLIST;
  const quotes = await Promise.all(list.map(t => quickQuote(t, "5d")));
  const ok = quotes.filter(q => q.ok && q.changePercent != null);
  if (!ok.length) throw new Error("Yahoo Finance upstream unavailable for market movers");
  const slim = q => ({ ticker: q.ticker, name: q.name, price: q.price, changePercent: q.changePercent, volume: q.volume });
  const sorted = [...ok].sort((a, b) => b.changePercent - a.changePercent);
  const advancers = ok.filter(q => q.changePercent > 0).length;
  const decliners = ok.filter(q => q.changePercent < 0).length;
  const unchanged = ok.length - advancers - decliners;
  const avg = round(mean(ok.map(q => q.changePercent)), 2);
  const benchmarks = {};
  for (const b of ["SPY", "QQQ", "DIA", "IWM"]) {
    const q = ok.find(x => x.ticker === b);
    if (q) benchmarks[b] = q.changePercent;
  }
  const mood = avg > 0.5 ? "risk-on" : avg < -0.5 ? "risk-off" : "mixed";
  return {
    watchlist: list,
    customWatchlist: custom,
    quotesAnalyzed: ok.length,
    failed: quotes.filter(q => !q.ok || q.changePercent == null).map(q => ({ ticker: q.ticker, error: q.error || "no change data" })),
    topGainers: sorted.filter(q => q.changePercent > 0).slice(0, 5).map(slim),
    topLosers: sorted.filter(q => q.changePercent < 0).slice(-5).reverse().map(slim),
    allQuotes: sorted.map(slim),
    breadth: {
      advancers, decliners, unchanged,
      advanceDeclineRatio: decliners ? round(advancers / decliners, 2) : advancers ? null : 0,
      averageChangePercent: avg,
      benchmarksChangePercent: benchmarks,
      marketMood: mood,
    },
    summary: ok.length + " instruments: " + advancers + " up, " + decliners + " down; average change " + avg + "% (" + mood + "). Best: " + sorted[0].ticker + " " + sorted[0].changePercent + "%, worst: " + sorted[sorted.length - 1].ticker + " " + sorted[sorted.length - 1].changePercent + "%.",
    source: "Yahoo Finance chart API",
    generatedAt: new Date().toISOString(),
  };
}

// ---------------- SEC XBRL company facts ----------------
const factsCache = new Map();
async function secCompanyFacts(cik) {
  const key = cik10(cik);
  const c = factsCache.get(key);
  if (c && Date.now() - c.at < 6 * 3600 * 1000) return c.data;
  const r = await fetchJson("https://data.sec.gov/api/xbrl/companyfacts/CIK" + key + ".json", { ua: SEC_USER_AGENT, timeoutMs: 15000 });
  if (r.status === 404) return null;
  if (!r.ok || !r.json) throw new Error("SEC XBRL company facts unavailable for CIK " + key);
  if (factsCache.size > 30) factsCache.clear();
  factsCache.set(key, { at: Date.now(), data: r.json });
  return r.json;
}

function conceptEntries(facts, ns, names) {
  for (const name of names) {
    const c = facts?.facts?.[ns]?.[name];
    if (!c?.units) continue;
    const unit = Object.keys(c.units)[0];
    const arr = (c.units[unit] || []).filter(x => x.val != null && x.end);
    if (arr.length) return { concept: ns + ":" + name, unit, arr };
  }
  return null;
}

const durationDays = x => (x.start ? (Date.parse(x.end) - Date.parse(x.start)) / 86400000 : null);

function latestAnnualFlow(facts, candidates) {
  // candidates: [[ns, name], ...]; pick the candidate whose latest annual value has the newest period end
  // (companies switch revenue tags over time, e.g. Apple: Revenues -> RevenueFromContractWithCustomer...).
  let bestOut = null;
  for (const [ns, name] of candidates) {
    const c = conceptEntries(facts, ns, [name]);
    if (!c) continue;
    const annual = c.arr.filter(x => ["10-K", "20-F", "40-F", "10-K/A", "20-F/A"].includes(x.form) && (durationDays(x) == null || durationDays(x) > 300));
    const pool = annual.length ? annual : c.arr;
    const best = [...pool].sort((a, b) => b.end.localeCompare(a.end) || String(b.filed).localeCompare(String(a.filed)))[0];
    const out = { concept: c.concept, value: best.val, unit: c.unit, periodStart: best.start || null, periodEnd: best.end, fiscalYear: best.fy ?? null, fiscalPeriod: best.fp ?? null, form: best.form, filed: best.filed, _annual: annual.length > 0 };
    if (!bestOut || (out._annual && !bestOut._annual) || (out._annual === bestOut._annual && out.periodEnd > bestOut.periodEnd)) bestOut = out;
  }
  if (bestOut) delete bestOut._annual;
  return bestOut;
}

function latestInstant(facts, ns, names) {
  const c = conceptEntries(facts, ns, names);
  if (!c) return null;
  const best = [...c.arr].sort((a, b) => b.end.localeCompare(a.end) || String(b.filed).localeCompare(String(a.filed)))[0];
  return { concept: c.concept, value: best.val, unit: c.unit, asOf: best.end, form: best.form, filed: best.filed };
}

// ---------------- 6. company brief ($0.50) ----------------
export async function companyBrief(body = {}) {
  const ticker = normalizeTicker(body.ticker ?? body.symbol) || "AAPL";
  const chartP = yahooChart(ticker, "1y").then(r => ({ ok: true, r }), e => ({ ok: false, e }));
  const secP = resolveSecCompany(ticker).then(async hit => {
    const [sub, facts] = await Promise.all([secSubmissions(hit.cik), secCompanyFacts(hit.cik).catch(() => null)]);
    return { ok: true, hit, sub, facts };
  }, e => ({ ok: false, e }));
  const [chart, sec] = await Promise.all([chartP, secP]);
  if (!chart.ok && !sec.ok) {
    if (chart.e instanceof InputError && sec.e instanceof InputError) throw new InputError("Ticker not found: " + ticker, 404);
    throw chart.e;
  }

  let market = null;
  if (chart.ok) {
    const { meta, bars } = parseChart(chart.r);
    const price = meta.regularMarketPrice ?? bars[bars.length - 1]?.close ?? null;
    const prev = previousCloseFrom(meta, bars);
    const stats = seriesStats(bars);
    const closes = bars.map(b => b.adjClose ?? b.close).filter(Number.isFinite);
    const sma = n => (closes.length >= n ? round(mean(closes.slice(-n)), 4) : null);
    const vols = bars.map(b => b.volume).filter(v => Number.isFinite(v) && v > 0);
    const hi = Math.max(...bars.map(b => b.high ?? -Infinity));
    const lo = Math.min(...bars.map(b => b.low ?? Infinity));
    const sma50 = sma(50), sma200 = sma(200);
    market = {
      name: meta.longName || meta.shortName || null,
      currency: meta.currency || null,
      exchange: meta.fullExchangeName || meta.exchangeName || null,
      instrumentType: meta.instrumentType || null,
      price: round(price, 4),
      previousClose: round(prev, 4),
      dailyChangePercent: round(pct(price, prev), 2),
      fiftyTwoWeekHigh: round(meta.fiftyTwoWeekHigh, 4),
      fiftyTwoWeekLow: round(meta.fiftyTwoWeekLow, 4),
      distanceFrom52WeekHighPercent: meta.fiftyTwoWeekHigh ? round(pct(price, meta.fiftyTwoWeekHigh), 2) : null,
      oneYearReturnPercent: stats.periodReturnPercent,
      annualizedVolatilityPercent: stats.annualizedVolatilityPercent,
      maxDrawdownPercent: stats.maxDrawdownPercent,
      periodHigh: Number.isFinite(hi) ? round(hi, 4) : null,
      periodLow: Number.isFinite(lo) ? round(lo, 4) : null,
      sma50, sma200,
      trend: sma50 != null && sma200 != null ? (price > sma50 && sma50 > sma200 ? "bullish" : price < sma50 && sma50 < sma200 ? "bearish" : "neutral") : null,
      averageVolume: vols.length ? Math.round(mean(vols)) : null,
      monthlyCloses: bars.filter((_, i) => i % 21 === 0 || i === bars.length - 1).map(b => ({ date: b.date, close: b.close })),
    };
  }

  let profile = null, filings = {}, fundamentals = null;
  if (sec.ok) {
    profile = companyProfile(sec.sub, sec.hit.cik, ticker);
    const all = listFilings(sec.sub, sec.hit.cik);
    for (const form of ["10-K", "10-Q", "8-K"]) {
      filings["latest" + form.replace("-", "")] = all.filter(f => f.form === form || f.form === form + "/A").slice(0, form === "8-K" ? 3 : 1);
    }
    filings.latestFilingAnyForm = all[0] ? { form: all[0].form, filingDate: all[0].filingDate, url: all[0].url } : null;
    if (sec.facts) {
      const f = sec.facts;
      const revenue = latestAnnualFlow(f, [["us-gaap", "Revenues"], ["us-gaap", "RevenueFromContractWithCustomerExcludingAssessedTax"], ["us-gaap", "RevenueFromContractWithCustomerIncludingAssessedTax"], ["us-gaap", "SalesRevenueNet"], ["ifrs-full", "Revenue"]]);
      const netIncome = latestAnnualFlow(f, [["us-gaap", "NetIncomeLoss"], ["us-gaap", "ProfitLoss"], ["ifrs-full", "ProfitLoss"]]);
      const assets = latestInstant(f, "us-gaap", ["Assets"]) || latestInstant(f, "ifrs-full", ["Assets"]);
      const cash = latestInstant(f, "us-gaap", ["CashAndCashEquivalentsAtCarryingValue", "CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents", "Cash"]) || latestInstant(f, "ifrs-full", ["CashAndCashEquivalents"]);
      const liabilities = latestInstant(f, "us-gaap", ["Liabilities"]);
      const equity = latestInstant(f, "us-gaap", ["StockholdersEquity", "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"]);
      const shares = latestInstant(f, "dei", ["EntityCommonStockSharesOutstanding"]) || latestInstant(f, "us-gaap", ["CommonStockSharesOutstanding"]);
      const price = market?.price;
      // Only estimate market cap from fresh share counts (<= 550 days old); stale/multi-class counts (e.g. Berkshire) are skipped.
      const sharesFresh = shares?.asOf && (Date.now() - Date.parse(shares.asOf)) / 86400000 <= 550;
      const mcap = price != null && shares?.value && sharesFresh && (market?.currency === "USD" || !market) ? round(price * shares.value, 0) : null;
      fundamentals = {
        revenue, netIncome, totalAssets: assets, cashAndEquivalents: cash, totalLiabilities: liabilities, stockholdersEquity: equity, sharesOutstanding: shares,
        netMarginPercent: revenue?.value && netIncome?.value != null ? round((netIncome.value / revenue.value) * 100, 2) : null,
        marketCapEstimateUsd: mcap,
        priceToSales: mcap && revenue?.value > 0 ? round(mcap / revenue.value, 2) : null,
        priceToEarnings: mcap && netIncome?.value > 0 ? round(mcap / netIncome.value, 2) : null,
        note: "Latest annual (10-K/20-F) figures where available; balance-sheet items as of the most recent reported period. Market cap = latest price x latest reported shares outstanding (omitted when the share count is stale; approximate for ADRs whose price is per depositary share).",
      };
    }
  }

  const name = profile?.companyName || market?.name || ticker;
  const parts = [name + " (" + ticker + ")"];
  if (market) {
    parts.push("trades at " + market.price + " " + (market.currency || "") + (market.dailyChangePercent != null ? " (" + (market.dailyChangePercent >= 0 ? "+" : "") + market.dailyChangePercent + "% on the day)" : ""));
    if (market.oneYearReturnPercent != null) parts.push("1-year return " + market.oneYearReturnPercent + "%");
    if (market.annualizedVolatilityPercent != null) parts.push("annualized volatility " + market.annualizedVolatilityPercent + "%");
    if (market.maxDrawdownPercent != null) parts.push("max drawdown " + market.maxDrawdownPercent + "%");
    if (market.trend) parts.push("trend " + market.trend);
  }
  if (profile?.industry) parts.push("SEC industry: " + profile.industry);
  if (fundamentals?.revenue) parts.push("FY" + (fundamentals.revenue.fiscalYear ?? "") + " revenue " + (fundamentals.revenue.value / 1e9).toFixed(2) + "B " + fundamentals.revenue.unit);
  if (fundamentals?.netIncome) parts.push("net income " + (fundamentals.netIncome.value / 1e9).toFixed(2) + "B" + (fundamentals.netMarginPercent != null ? " (margin " + fundamentals.netMarginPercent + "%)" : ""));
  if (fundamentals?.marketCapEstimateUsd) parts.push("est. market cap $" + (fundamentals.marketCapEstimateUsd / 1e9).toFixed(1) + "B");
  if (filings.latest10K?.[0]) parts.push("latest 10-K filed " + filings.latest10K[0].filingDate);

  return {
    ticker,
    executiveSummary: parts.join("; ") + ".",
    market,
    secProfile: profile,
    filings,
    fundamentals,
    dataAvailability: { marketData: !!market, secProfile: !!profile, xbrlFundamentals: !!fundamentals },
    sources: ["Yahoo Finance chart API", "SEC EDGAR submissions API", "SEC EDGAR XBRL company facts API"],
    disclaimer: "Informational data only; not investment advice.",
    generatedAt: new Date().toISOString(),
  };
}

// ---------------- 7. stocks compare ($0.75) ----------------
const COMPARE_RANGES = ["1mo", "3mo", "6mo", "1y"];

async function filingFreshness(ticker) {
  try {
    const hit = await resolveSecCompany(ticker);
    const sub = await secSubmissions(hit.cik);
    const all = listFilings(sub, hit.cik);
    const periodic = all.find(f => ["10-K", "10-Q", "20-F", "40-F", "10-K/A", "10-Q/A"].includes(f.form));
    return {
      secListed: true,
      companyName: sub.name,
      latestFiling: all[0] ? { form: all[0].form, filingDate: all[0].filingDate } : null,
      daysSinceLatestFiling: all[0] ? daysSince(all[0].filingDate) : null,
      latestPeriodicReport: periodic ? { form: periodic.form, filingDate: periodic.filingDate, reportDate: periodic.reportDate, url: periodic.url } : null,
      daysSinceLatestPeriodicReport: periodic ? daysSince(periodic.filingDate) : null,
    };
  } catch (err) {
    return { secListed: false, note: err instanceof InputError ? "No SEC EDGAR filer for this ticker" : "SEC data unavailable" };
  }
}

export async function stocksCompare(body = {}) {
  let raw = Array.isArray(body.tickers) ? body.tickers : typeof body.tickers === "string" ? body.tickers.split(",") : null;
  let tickers = raw ? [...new Set(raw.map(normalizeTicker).filter(Boolean))] : ["AAPL", "MSFT", "NVDA"];
  if (raw && tickers.length < 2) throw new InputError("Provide 2-5 valid tickers in 'tickers'");
  if (tickers.length > 5) tickers = tickers.slice(0, 5);
  if (tickers.length < 2) tickers = ["AAPL", "MSFT", "NVDA"];
  const range = COMPARE_RANGES.includes(body.range) ? body.range : "3mo";
  const rows = await Promise.all(tickers.map(async t => {
    const [q, sec] = await Promise.all([quickQuote(t, range), filingFreshness(t)]);
    if (!q.ok) return { ticker: t, ok: false, error: q.error };
    const stats = seriesStats(q.bars);
    return {
      ticker: q.ticker, ok: true, name: q.name, currency: q.currency,
      latestPrice: q.price, dailyChangePercent: q.changePercent,
      periodReturnPercent: stats.periodReturnPercent,
      annualizedVolatilityPercent: stats.annualizedVolatilityPercent,
      maxDrawdownPercent: stats.maxDrawdownPercent,
      fiftyTwoWeekHigh: q.fiftyTwoWeekHigh, fiftyTwoWeekLow: q.fiftyTwoWeekLow,
      distanceFrom52WeekHighPercent: q.fiftyTwoWeekHigh ? round(pct(q.price, q.fiftyTwoWeekHigh), 2) : null,
      sec,
    };
  }));
  const ok = rows.filter(r => r.ok);
  if (ok.length < 2) throw new InputError("Could not load market data for at least 2 of the requested tickers: " + rows.filter(r => !r.ok).map(r => r.ticker).join(", "), 404);
  const pick = (key, dir) => {
    const c = ok.filter(r => Number.isFinite(r[key]));
    if (!c.length) return null;
    return [...c].sort((a, b) => dir === "max" ? b[key] - a[key] : a[key] - b[key])[0].ticker;
  };
  // overall: rank by return (desc), volatility (asc), drawdown (closest to 0)
  const rankScore = new Map(ok.map(r => [r.ticker, 0]));
  const addRanks = (key, dir) => {
    const c = ok.filter(r => Number.isFinite(r[key])).sort((a, b) => dir === "max" ? b[key] - a[key] : a[key] - b[key]);
    c.forEach((r, i) => rankScore.set(r.ticker, rankScore.get(r.ticker) + i));
  };
  addRanks("periodReturnPercent", "max");
  addRanks("annualizedVolatilityPercent", "min");
  addRanks("maxDrawdownPercent", "max");
  const overall = [...rankScore.entries()].sort((a, b) => a[1] - b[1])[0]?.[0] || null;
  const winners = {
    bestReturn: pick("periodReturnPercent", "max"),
    lowestVolatility: pick("annualizedVolatilityPercent", "min"),
    smallestDrawdown: pick("maxDrawdownPercent", "max"),
    overallLeader: overall,
  };
  return {
    range,
    tickersCompared: ok.length,
    comparison: rows,
    categoryWinners: winners,
    rankingByOverall: [...rankScore.entries()].sort((a, b) => a[1] - b[1]).map(([t, s]) => ({ ticker: t, rankPoints: s })),
    summary: "Over " + range + ": best return " + winners.bestReturn + ", lowest volatility " + winners.lowestVolatility + ", smallest drawdown " + winners.smallestDrawdown + "; overall leader " + winners.overallLeader + " (composite of return, volatility and drawdown ranks).",
    sources: ["Yahoo Finance chart API", "SEC EDGAR submissions API"],
    disclaimer: "Informational data only; not investment advice.",
    generatedAt: new Date().toISOString(),
  };
}
