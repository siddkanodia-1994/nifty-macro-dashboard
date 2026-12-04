import { NextResponse } from "next/server";
import { Redis } from "@upstash/redis";
import { isMarketOpen } from "@/lib/marketHours";
import type { IndexKey } from "@/lib/types";

// Dhan security IDs for the NSE indices (segment IDX_I), from Dhan's instrument master.
const DHAN_INDEX_IDS: Record<IndexKey, number> = {
  NIFTY_50:              13,
  NIFTY_BANK:            25,
  NIFTY_500:             19,
  NIFTY_IT:              29,
  NIFTY_MIDCAP_150:      1,
  NIFTY_PSU_BANK:        33,
  NIFTY_PVT_BANK:        15,
  NIFTY_MICROCAP_250:    444,
  NIFTY_SMALLCAP_250:    3,
  NIFTY_AUTO:            14,
  NIFTY_FIN_SERVICE:     27,
  NIFTY_REALTY:          34,
  NIFTY_METAL:           31,
  NIFTY_CAPITAL_MARKETS: 803,
  NIFTY_INDIA_DEFENCE:   493,
};

const DHAN_LTP_URL = "https://api.dhan.co/v2/marketfeed/ltp";

const redis = Redis.fromEnv();

/** Current value for a Trading Economics ticker, read from the page's chart metadata. */
async function fetchTradingEconomics(path: string, symbol: string): Promise<number | null> {
  try {
    const res = await fetch(`https://tradingeconomics.com/${path}`, {
      signal: AbortSignal.timeout(8000),
      next: { revalidate: 0 },
    });
    if (!res.ok) return null;
    const html = await res.text();
    // Anchor on the ticker so another "value" earlier on the page can't be picked up.
    const match = html.match(new RegExp(`TEChartsMeta\\s*=\\s*\\[\\{"value":([0-9.]+)[^}]*?"symbol":"${symbol}"`));
    return match ? parseFloat(match[1]) : null;
  } catch {
    return null;
  }
}

/**
 * Dhan credentials, read from the Bajaj app's Supabase row (that app renews the token daily).
 */
async function getDhanCredentials(): Promise<{ token: string; clientId: string }> {
  const url = process.env.DHAN_TOKEN_SUPABASE_URL;
  const key = process.env.DHAN_TOKEN_SUPABASE_KEY;
  if (!url || !key) throw new Error("Dhan credentials not configured");
  const res = await fetch(`${url}/rest/v1/dhan_tokens?id=eq.1&select=access_token,client_id`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`Dhan token lookup failed: ${res.status}`);
  const row = ((await res.json()) as { access_token?: string; client_id?: string }[])[0];
  if (!row?.access_token || !row?.client_id) throw new Error("Dhan credentials not configured");
  return { token: row.access_token, clientId: row.client_id };
}

/**
 * Live index levels from Dhan's market-data LTP API (official NSE index values).
 * Dhan allows about one LTP request per second per account and the Bajaj app polls the
 * same account, so a 429 is retried once.
 */
async function fetchDhanIndexPrices(): Promise<Partial<Record<IndexKey, number | null>>> {
  const { token, clientId } = await getDhanCredentials();
  const request = () =>
    fetch(DHAN_LTP_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "access-token": token, "client-id": clientId },
      body: JSON.stringify({ IDX_I: Object.values(DHAN_INDEX_IDS) }),
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });

  let res = await request();
  if (res.status === 429) {
    await new Promise((r) => setTimeout(r, 1500));
    res = await request();
  }
  if (res.status === 401 || res.status === 403) {
    throw new Error(`Dhan token rejected (${res.status}) — renew it in the Bajaj app`);
  }
  if (!res.ok) throw new Error(`Dhan LTP failed: ${res.status}`);

  const json = await res.json();
  const quotes = (json?.data?.IDX_I ?? {}) as Record<string, { last_price?: number }>;
  const prices: Partial<Record<IndexKey, number | null>> = {};
  for (const [key, id] of Object.entries(DHAN_INDEX_IDS) as [IndexKey, number][]) {
    const p = quotes[String(id)]?.last_price;
    prices[key] = typeof p === "number" && p > 0 ? p : null;
  }
  return prices;
}

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  const auth = request.headers.get("authorization") ?? "";
  // Header only — a ?token= query string would leak the secret into request logs.
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : null;

  if (!secret || token !== secret) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const now = new Date();
  if (!isMarketOpen(now)) {
    return NextResponse.json({ skipped: true, reason: "market closed" });
  }

  try {
    const prices = await fetchDhanIndexPrices();

    const anyValid = Object.values(prices).some((p) => p !== null);
    if (!anyValid) {
      return NextResponse.json({ skipped: true, reason: "all prices null" });
    }

    // Live India 10Y G-Sec yield and USD/INR from Trading Economics (null on failure)
    const yieldPct = await fetchTradingEconomics("india/government-bond-yield", "GIND10YR:IND");
    // Sanity check: India 10Y yield should be between 1% and 25%
    const bondYield = yieldPct != null && yieldPct > 1 && yieldPct < 25
      ? Math.round(yieldPct * 10000) / 1000000 // e.g. 6.871 → 0.068710
      : null;
    const rate = await fetchTradingEconomics("india/currency", "USDINR:CUR");
    // Sanity check: USD/INR should be between 50 and 150
    const usdInr = rate != null && rate > 50 && rate < 150
      ? Math.round(rate * 100) / 100 // e.g. 84.2543 → 84.25
      : null;

    await redis.set("live-prices", { ...prices, bondYield, usdInr, marketOpen: true, asOf: now.toISOString() });

    return NextResponse.json({ ok: true, asOf: now.toISOString(), prices });
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 502 });
  }
}
