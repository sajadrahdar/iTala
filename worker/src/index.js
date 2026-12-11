export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(syncGoldRate(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Content-Type": "application/json;charset=UTF-8",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    if (!env.GOLD_DB) {
      return new Response(
        JSON.stringify({ ok: false, error: "GOLD_DB binding is missing" }),
        { status: 500, headers: corsHeaders }
      );
    }

    if (url.pathname === "/" || url.pathname === "/latest") {
      const latest = await env.GOLD_DB.prepare(
        "SELECT symbol, price, ch_24h_percent, api_update, created_at FROM gold_prices WHERE symbol = ? ORDER BY created_at DESC LIMIT 1"
      )
        .bind("GOLD18K")
        .first();

      return new Response(
        JSON.stringify({
          ok: true,
          source: "d1",
          data: latest || null,
        }),
        {
          headers: {
            ...corsHeaders,
            "Cache-Control": "public, max-age=30",
          },
        }
      );
    }

    if (url.pathname === "/history") {
      const range = url.searchParams.get("range") || "24h";
      const nowSec = Math.floor(Date.now() / 1000);
      const windows = {
        "24h": 24 * 3600,
        "7d": 7 * 86400,
        "30d": 30 * 86400,
      };
      const since = nowSec - (windows[range] || windows["24h"]);

      const query =
        range === "24h"
          ? "SELECT price, created_at FROM gold_prices WHERE symbol = ? AND created_at >= ? ORDER BY created_at ASC"
          : "SELECT ROUND(AVG(price)) AS price, ((created_at / 3600) * 3600) AS created_at FROM gold_prices WHERE symbol = ? AND created_at >= ? GROUP BY (created_at / 3600) ORDER BY created_at ASC";

      const { results } = await env.GOLD_DB.prepare(query)
        .bind("GOLD18K", since)
        .all();

      return new Response(
        JSON.stringify({
          ok: true,
          range,
          points: results || [],
        }),
        {
          headers: {
            ...corsHeaders,
            "Cache-Control": "public, max-age=60",
          },
        }
      );
    }

    return new Response(JSON.stringify({ ok: false, error: "Not found" }), {
      status: 404,
      headers: corsHeaders,
    });
  },
};

async function fetchFromNerkh(env) {
  const endpoints = [
    "https://api.nerkh.io/v2/prices/json/gold/GOLD18K",
    "https://apilb1.nerkh.io/v2/prices/json/gold/GOLD18K",
    "https://apilb2.nerkh.io/v2/prices/json/gold/GOLD18K",
  ];

  for (const endpoint of endpoints) {
    try {
      const res = await fetch(endpoint, {
        method: "GET",
        headers: {
          Authorization: "Bearer " + env.NERKH_IO_TOKEN,
          Accept: "application/json",
        },
      });
      if (!res.ok) continue;

      const body = await res.json();
      const p = body?.data?.prices;
      if (!p?.current) continue;

      return {
        symbol: "GOLD18K",
        price: Number(p.current),
        ch_24h_percent: p.ch_24h_percent ?? null,
        api_update: p.update ?? null,
      };
    } catch (_) {}
  }

  return null;
}

async function syncGoldRate(env) {
  if (!env.GOLD_DB) return;

  const rate = await fetchFromNerkh(env);
  if (!rate || !Number.isFinite(rate.price) || rate.price <= 0) return;

  const lastRow = await env.GOLD_DB.prepare(
    "SELECT price FROM gold_prices WHERE symbol = ? ORDER BY created_at DESC LIMIT 1"
  )
    .bind(rate.symbol)
    .first();

  if (lastRow && Number(lastRow.price) === rate.price) {
    return;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  await env.GOLD_DB.prepare(
    "INSERT INTO gold_prices (symbol, price, ch_24h_percent, api_update, created_at) VALUES (?, ?, ?, ?, ?)"
  )
    .bind(
      rate.symbol,
      rate.price,
      rate.ch_24h_percent,
      rate.api_update,
      nowSec
    )
    .run();
}
