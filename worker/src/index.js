
/**
 * ITALA Price API – Resilient Cloudflare Worker
 *
 * GOLD18K is the single source of truth.
 * Second-hand 18k = GOLD18K × 740 / 750 - 120000
 * Melted gold = GOLD18K × 0.99
 *
 * No stale price is returned when live fetching fails.
 */

const NERKH_BASE = "https://api.nerkh.io";
const SYMBOL_18K = "GOLD18K";

const HISTORY_KEY = "price_history";
const CURRENT_KEY = "current_price";

const MAX_HISTORY_DAYS = 365;
const CACHE_TTL_MS = 60 * 1000;

const UPSTREAM_TIMEOUT_MS = 6000;
const MAX_ATTEMPTS = 2;
const RETRY_DELAY_MS = 300;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "OPTIONS") {
      return cors(null, 204);
    }

    try {
      if (request.method !== "GET") {
        return cors({ error: "Method not allowed" }, 405);
      }

      if (path === "/" || path === "/health") {
        return cors({
          service: "itala-price-api",
          status: "ok",
          hasKV: !!env.PRICES_KV,
          hasToken: !!env.NERKH_IO_TOKEN,
          source: SYMBOL_18K,
          endpoints: ["/api/price", "/api/history"]
        });
      }

      if (path === "/api/price" || path === "/price") {
        return cors(await handlePrice(env, ctx));
      }

      if (path === "/api/history" || path === "/history") {
        return cors(await handleHistory(env));
      }

      return cors({ error: "Not found", path }, 404);

    } catch (err) {
      console.error("Worker error:", err);

      return cors({
        error: "Price service unavailable",
        message: String(err?.message || err)
      }, 503);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      updatePriceAndHistory(env).catch(err => {
        console.error("Cron update failed:", err);
      })
    );
  }
};


// --------------------------------------------------
// PRICE
// --------------------------------------------------

async function handlePrice(env, ctx) {

  // Return a recently fetched KV value.
  if (env.PRICES_KV) {
    try {
      const cached = await env.PRICES_KV.get(
        CURRENT_KEY,
        { type: "json" }
      );

      const fetchedAt = Number(cached?.fetchedAt);
      const price18k = Number(cached?.price18k);

      if (
        Number.isFinite(price18k) &&
        price18k > 0 &&
        Number.isFinite(fetchedAt) &&
        Date.now() - fetchedAt < CACHE_TTL_MS
      ) {
        return formatPrice(cached);
      }

    } catch (err) {
      console.warn("KV read failed:", err);
    }
  }

  // Fetch a fresh 18k price.
  // No old price is returned if this operation fails.
  const live = await fetchFromNerkh(env);

  // Save the successfully fetched price in the background.
  if (env.PRICES_KV) {
    ctx.waitUntil(
      updatePriceAndHistory(env, live).catch(err => {
        console.error("Background KV update failed:", err);
      })
    );
  }

  return formatPrice(live);
}


function formatPrice(data) {
  return {
    price: data.price18k,
    price18k: data.price18k,

    // Calculated from the 18k reference price.
    priceMelted: Math.round(data.price18k * 0.99),

    mazaneh: null,

    unit: "toman",

    symbols: {
      "18k": SYMBOL_18K,
      melted: "GOLD18K × 0.99"
    },

    updated: data.updated || null,
    ch_24h_percent: data.ch_24h_percent ?? null,
    fetchedAt: data.fetchedAt
  };
}


// --------------------------------------------------
// NERKH API
// --------------------------------------------------

async function fetchOne(env, symbol) {

  const token = env.NERKH_IO_TOKEN;

  if (!token) {
    throw new Error("NERKH_IO_TOKEN secret is missing");
  }

  let lastError;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {

    const controller = new AbortController();

    const timeoutId = setTimeout(
      () => controller.abort(),
      UPSTREAM_TIMEOUT_MS
    );

    try {

      const res = await fetch(
        `${NERKH_BASE}/v2/prices/json/gold/${symbol}`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json"
          },
          signal: controller.signal
        }
      );

      if (!res.ok) {

        const responseText = await res.text().catch(() => "");

        const error = new Error(
          `Nerkh ${symbol} returned HTTP ${res.status}: ${responseText.slice(0, 200)}`
        );

        error.retryable =
          res.status === 408 ||
          res.status === 425 ||
          res.status === 429 ||
          res.status >= 500;

        throw error;
      }

      const body = await res.json();

      const node =
        body?.data?.prices?.[symbol] ??
        body?.data?.prices ??
        body?.data?.[symbol] ??
        body?.data ??
        body;

      const rawCandidate =
        node?.current ??
        node?.price ??
        node?.value ??
        body?.data?.prices?.current ??
        null;

      const cleanNumStr = String(rawCandidate ?? "")
        .trim()
        .split(".")[0]
        .replace(/[^\d]/g, "");

      const value = Number.parseInt(cleanNumStr, 10);

      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new Error(
          `Invalid ${symbol} price received from Nerkh`
        );
      }

      return {
        value,
        updated:
          node?.update ??
          body?.data?.prices?.update ??
          null,

        ch_24h_percent:
          node?.ch_24h_percent ??
          body?.data?.prices?.ch_24h_percent ??
          null
      };

    } catch (err) {

      lastError = err;

      const retryable =
        err?.retryable === true ||
        err?.name === "AbortError" ||
        err instanceof TypeError;

      if (!retryable || attempt === MAX_ATTEMPTS) {
        break;
      }

      console.warn(
        `Nerkh request attempt ${attempt} failed; retrying`
      );

    } finally {
      clearTimeout(timeoutId);
    }

    await new Promise(resolve =>
      setTimeout(resolve, RETRY_DELAY_MS)
    );
  }

  throw lastError || new Error("Nerkh request failed");
}


async function fetchFromNerkh(env) {

  // Only GOLD18K is required by the website.
  // Failure of MAZANEH can no longer break price delivery.

  const gold = await fetchOne(env, SYMBOL_18K);

  return {
    price18k: gold.value,

    // Keep the existing response structure compatible.
    priceMelted: Math.round(gold.value * 0.99),

    mazaneh: null,

    updated: gold.updated,
    ch_24h_percent: gold.ch_24h_percent,

    fetchedAt: Date.now()
  };
}


// --------------------------------------------------
// HISTORY
// --------------------------------------------------

async function handleHistory(env) {

  if (!env.PRICES_KV) {
    return {
      history: [],
      count: 0,
      unit: "toman",
      priceBasis: "reference18k",
      warning: "KV not bound"
    };
  }

  try {

    const history =
      (await env.PRICES_KV.get(
        HISTORY_KEY,
        { type: "json" }
      )) || [];

    return {
      history,
      count: history.length,
      unit: "toman",
      priceBasis: "reference18k"
    };

  } catch (err) {

    console.error("History read failed:", err);

    return {
      history: [],
      count: 0,
      unit: "toman",
      priceBasis: "reference18k",
      error: "History unavailable"
    };
  }
}


async function updatePriceAndHistory(env, alreadyFetched = null) {

  if (!env.PRICES_KV) return null;

  const data = alreadyFetched || await fetchFromNerkh(env);

  await env.PRICES_KV.put(
    CURRENT_KEY,
    JSON.stringify(data)
  );

  let history =
    (await env.PRICES_KV.get(
      HISTORY_KEY,
      { type: "json" }
    )) || [];

  const today = new Date().toISOString().slice(0, 10);

  const last = history[history.length - 1];

  if (!last || last.date !== today) {

    history.push({
      date: today,
      timestamp: Date.now(),
      price: data.price18k,
      priceMelted: data.priceMelted
    });

  } else {

    last.price = data.price18k;
    last.priceMelted = data.priceMelted;
    last.timestamp = Date.now();
  }

  if (history.length > MAX_HISTORY_DAYS) {
    history = history.slice(-MAX_HISTORY_DAYS);
  }

  await env.PRICES_KV.put(
    HISTORY_KEY,
    JSON.stringify(history)
  );

  return data;
}


// --------------------------------------------------
// CORS / RESPONSE
// --------------------------------------------------

function cors(body, status = 200) {

  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Content-Type": "application/json; charset=utf-8",

    // Do not let browsers keep an old price response.
    "Cache-Control": "no-store"
  };

  if (body === null) {
    return new Response(null, { status, headers });
  }

  return new Response(
    JSON.stringify(body, null, 2),
    { status, headers }
  );
}
