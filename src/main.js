// FinPulse Apify Actor: Stocks, ECB FX rates, SEC EDGAR filings, World Bank macro indicators & company briefs.
// 100% public unauthenticated APIs, Pay-Per-Event charging via Actor.charge().
import { Actor, log } from "apify";
import {
  stockQuote,
  fxRates,
  secFilings,
  macroCountry,
  marketMovers,
  companyBrief,
  stocksCompare,
} from "./lib/handlers.js";

const EVENTS = {
  "fx-rates": "fx-rates",
  "stock-quote": "stock-quote",
  "sec-filings": "sec-filings",
  "macro-country": "macro-country",
  "market-movers": "market-movers",
  "company-brief": "company-brief",
  "stocks-compare": "stocks-compare",
};

const DEFAULT_TARGETS = {
  "fx-rates": ["USD"],
  "stock-quote": ["AAPL"],
  "sec-filings": ["AAPL"],
  "macro-country": ["US"],
  "company-brief": ["AAPL"],
};

function parseTarget(raw) {
  if (typeof raw === "string") {
    const t = raw.trim();
    return t ? { target: t } : null;
  }
  if (raw && typeof raw === "object") return raw;
  return null;
}

await Actor.init();
try {
  const input = (await Actor.getInput()) || {};
  const mode = Object.keys(EVENTS).includes(input.mode) ? input.mode : "fx-rates";
  const maxItems = Math.min(200, Math.max(1, Number(input.maxItems) || 25));
  const rawTargets = Array.isArray(input.targets) && input.targets.length > 0
    ? input.targets
    : (DEFAULT_TARGETS[mode] || []);
  const targets = rawTargets.map(parseTarget).filter(Boolean).slice(0, maxItems);

  await Actor.charge({ eventName: "apify-actor-start" }).catch(() => {});

  if (mode === "market-movers") {
    const watchlist = targets.map(t => t.ticker || t.symbol || t.target).filter(Boolean);
    try {
      const result = await marketMovers(watchlist.length ? { watchlist } : {});
      await Actor.charge({ eventName: EVENTS[mode] }).catch(err => log.warning("charge failed: " + err?.message));
      await Actor.pushData({ mode, target: watchlist.length ? watchlist.join(",") : "default-watchlist", ok: true, result });
      await Actor.setStatusMessage("Done: fetched market movers.", { isTerminal: true });
    } catch (err) {
      await Actor.pushData({ mode, target: "market-movers", ok: false, error: err?.message || String(err) });
      await Actor.setStatusMessage("Failed: " + (err?.message || String(err)), { isTerminal: true });
    }
    await Actor.exit();
  }

  if (mode === "stocks-compare") {
    const tickers = targets.map(t => t.ticker || t.symbol || t.target).filter(Boolean);
    const list = tickers.length >= 2 ? tickers.slice(0, 5) : ["AAPL", "MSFT", "NVDA"];
    try {
      const result = await stocksCompare({ tickers: list });
      await Actor.charge({ eventName: EVENTS[mode] }).catch(err => log.warning("charge failed: " + err?.message));
      await Actor.pushData({ mode, target: list.join(","), ok: true, result });
      await Actor.setStatusMessage(`Done: compared ${list.join(", ")}.`, { isTerminal: true });
    } catch (err) {
      await Actor.pushData({ mode, target: list.join(","), ok: false, error: err?.message || String(err) });
      await Actor.setStatusMessage("Failed: " + (err?.message || String(err)), { isTerminal: true });
    }
    await Actor.exit();
  }

  let ok = 0;
  let failed = 0;
  let limitHit = false;

  for (const item of targets) {
    if (limitHit) break;
    const label = item.target || item.ticker || item.symbol || item.base || item.country || JSON.stringify(item);
    const row = { mode, target: label, ok: false };
    try {
      let result;
      if (mode === "fx-rates") {
        result = await fxRates({ base: item.base || item.target || "USD", targets: item.targets });
      } else if (mode === "stock-quote") {
        result = await stockQuote({ ticker: item.ticker || item.symbol || item.target || "AAPL", range: item.range || input.range || "1mo" });
      } else if (mode === "sec-filings") {
        result = await secFilings({ ticker: item.ticker || item.symbol || item.target || "AAPL", forms: item.forms });
      } else if (mode === "macro-country") {
        result = await macroCountry({ country: item.country || item.target || "US" });
      } else if (mode === "company-brief") {
        result = await companyBrief({ ticker: item.ticker || item.symbol || item.target || "AAPL" });
      }
      row.result = result;
      row.ok = true;
      const charge = await Actor.charge({ eventName: EVENTS[mode] }).catch(err => {
        log.warning("charge failed: " + err?.message);
        return null;
      });
      if (charge && charge.eventChargeLimitReached) limitHit = true;
    } catch (err) {
      row.error = err?.message || String(err);
    }
    row.ok ? ok++ : failed++;
    await Actor.pushData(row);
  }

  await Actor.setStatusMessage(
    `Done: ${ok} ok, ${failed} failed${limitHit ? " (stopped: spending limit reached)" : ""}.`,
    { isTerminal: true }
  );
} finally {
  await Actor.exit();
}
