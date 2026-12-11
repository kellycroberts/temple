// Presiding lookup for temple.kellycroberts.net
//
// GET  /presiding?date=YYYY-MM-DD  -> {"date": "...", "presiding": "Payne/Rhien"}
//      No passcode. Only answers for dates from 7 days ago to 14 days ahead,
//      and only ever returns the presiding name for that one date.
// POST /presidency  (header X-Passcode)  body {"dates": {"2026-12-12": "Payne/Rhien", ...}}
//      Saves or replaces dates. Needs the ADMIN_PASSCODE secret.

const ALLOWED_ORIGIN = "https://temple.kellycroberts.net";
const DAYS_BACK = 7;
const DAYS_AHEAD = 14;

function cors(extra = {}) {
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Passcode",
    "Access-Control-Max-Age": "86400",
    ...extra,
  };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: cors({ "Content-Type": "application/json", "Cache-Control": "no-store" }),
  });
}

// Today's date in Mountain time (close enough: UTC-7; the window has slack).
function todayMountain() {
  const d = new Date(Date.now() - 7 * 3600 * 1000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function sameText(a, b) {
  // Compare without stopping at the first difference.
  if (typeof a !== "string" || typeof b !== "string") return false;
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors() });

    if (request.method === "GET" && url.pathname === "/presiding") {
      const date = url.searchParams.get("date") || "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "date must be YYYY-MM-DD" }, 400);
      const [y, m, d] = date.split("-").map(Number);
      const days = (Date.UTC(y, m - 1, d) - todayMountain()) / 86400000;
      if (days < -DAYS_BACK || days > DAYS_AHEAD) return json({ error: "date is outside the allowed range" }, 403);
      const presiding = await env.PRESIDENCY.get("d:" + date);
      return json({ date, presiding: presiding || null });
    }

    if (request.method === "POST" && url.pathname === "/presidency") {
      if (!env.ADMIN_PASSCODE || !sameText(request.headers.get("X-Passcode") || "", env.ADMIN_PASSCODE)) {
        return json({ error: "wrong passcode" }, 401);
      }
      let body;
      try { body = await request.json(); } catch { return json({ error: "bad JSON" }, 400); }
      const dates = body && body.dates;
      if (!dates || typeof dates !== "object") return json({ error: "missing dates" }, 400);
      let saved = 0;
      for (const [date, who] of Object.entries(dates)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || typeof who !== "string" || who.length > 80) continue;
        await env.PRESIDENCY.put("d:" + date, who.trim());
        saved++;
      }
      return json({ saved });
    }

    return json({ error: "not found" }, 404);
  },
};
