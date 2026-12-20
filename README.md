# FinPulse: Stocks, FX Rates, SEC Filings & Macro Data

Built by **[Rolenod](https://rolenod.com)** — production financial intelligence tools for AI agents, analysts, and trading workflows.

## What it does

Fetch structured financial and macroeconomic data in one run — **zero API keys required**, using 100% public unauthenticated data sources (ECB/Frankfurter, Yahoo Finance, SEC EDGAR, World Bank):

- **`fx-rates`**: Live ECB reference foreign exchange rates for any ISO currency base (default: `USD`).
- **`stock-quote`**: Stock & ETF price quote, performance metrics, and historical summary for any ticker.
- **`sec-filings`**: Recent SEC EDGAR filings (10-K, 10-Q, 8-K, etc.) with direct document links.
- **`macro-country`**: World Bank macroeconomic indicators (GDP, inflation, unemployment, interest rates) by ISO country code.
- **`market-movers`**: Snapshot of top liquid equities or a custom ticker watchlist.
- **`company-brief`**: Consolidated price + SEC filings company brief.
- **`stocks-compare`**: Side-by-side comparison of 2–5 stocks or ETFs.

## Input example

```json
{
  "mode": "fx-rates",
  "targets": ["USD", "EUR"],
  "maxItems": 25
}
```

Works out of the box with empty input `{}` (defaults to `fx-rates` for `USD`).

## Output

One clean JSON item per target pushed to the default Apify Dataset with `mode`, `target`, `ok`, and full structured `result`. Failed targets are recorded with `"ok": false` and are **not charged**.

## Also available as an API & MCP server

- **RapidAPI Hub (credit card, free tier + paid plans):** [https://rapidapi.com/rolenod/api/finpulse](https://rapidapi.com/rolenod/api/finpulse)
- **Full API Catalog, x402 Pay-Per-Call & MCP Server:** [https://rolenod.com](https://rolenod.com)
