// Presiding lookup for temple.kellycroberts.net
//
// GET  /presiding?date=YYYY-MM-DD  -> {"date": "...", "presiding": "Payne/Rhien"}
//      No passcode. Only answers for dates from 7 days ago to 14 days ahead,
//      and only ever returns the presiding name for that one date.
// POST /presidency  (header X-Passcode)  body {"dates": {"2026-12-12": "Payne/Rhien", ...}}
//      Saves or replaces dates. Needs the ADMIN_PASSCODE secret.
// POST /hit  body {"type": "visit", "id": "<random id kept in that browser>"}
//      Counts page use per day. Stores no IP addresses or file contents: only a
//      count per event type, the random browser ids seen that day, and the
//      optional "name" sent with it (line 1 of the Shift Schedule that browser
//      loaded, i.e. the shift coordinator) with its own counts per event type.
// GET  /stats.json?month=YYYY-MM  (header X-Passcode) -> that month's counts,
//      plus the list of months that have any, for the private page at
//      temple.kellycroberts.net/stats (old /stats here redirects there).
//      ?days=30 still works for a rolling window. Counts are kept until cleared.
// POST /stats/clear  (header X-Passcode)  body {"month": "YYYY-MM"} or {"all": true}
//      Deletes the counts for that month, or all of them.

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

// Mountain-time date as YYYY-MM-DD, `back` days ago.
function dayKey(back = 0) {
  const d = new Date(todayMountain() - back * 86400000);
  return d.toISOString().slice(0, 10);
}

const EVENTS = ["visit", "schedule", "chart", "presidency", "preview", "print", "print_inside"];

// All saved usage days ("s:YYYY-MM-DD" keys), with their expiry if any.
async function statKeys(env) {
  const keys = [];
  let cursor;
  do {
    const page = await env.PRESIDENCY.list({ prefix: "s:", cursor });
    keys.push(...page.keys);
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  return keys;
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

    if (request.method === "POST" && url.pathname === "/hit") {
      // Sent with navigator.sendBeacon (plain text body), so no preflight is needed.
      let body = {};
      try { body = JSON.parse(await request.text()); } catch {}
      const type = EVENTS.includes(body.type) ? body.type : null;
      const id = /^[a-z0-9]{8,40}$/.test(body.id || "") ? body.id : null;
      if (!type) return json({ ok: false }, 400);
      const key = "s:" + dayKey();
      let day;
      try { day = JSON.parse((await env.PRESIDENCY.get(key)) || "{}"); } catch { day = {}; }
      day.counts = day.counts || {};
      day.visitors = day.visitors || {};
      day.counts[type] = (day.counts[type] || 0) + 1;
      if (id && Object.keys(day.visitors).length < 5000) day.visitors[id] = 1;
      const name = typeof body.name === "string"
        ? body.name.replace(/[\u0000-\u001f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 80) : "";
      if (name) {
        day.names = day.names || {};
        if (day.names[name] || Object.keys(day.names).length < 500) {
          const c = (day.names[name] = day.names[name] || {});
          c[type] = (c[type] || 0) + 1;
        }
      }
      // Prints also record which shift (AM / Mid / PM) and which schedule date.
      // A print with no shift picked on the card is counted as "none".
      if (type === "print") {
        const shift = ["AM", "Mid", "PM"].includes(body.shift) ? body.shift : "none";
        const sd = /^\d{4}-\d{2}-\d{2}$/.test(body.date || "") ? body.date : "unknown";
        day.shifts = day.shifts || {};
        const k = sd + "|" + shift;
        day.shifts[k] = (day.shifts[k] || 0) + 1;
      }
      await env.PRESIDENCY.put(key, JSON.stringify(day)); // kept until cleared on the stats page
      return json({ ok: true });
    }

    if (request.method === "GET" && url.pathname === "/stats.json") {
      if (!env.ADMIN_PASSCODE || !sameText(request.headers.get("X-Passcode") || "", env.ADMIN_PASSCODE)) {
        return json({ error: "wrong passcode" }, 401);
      }
      // Every saved day, to list the months that have counts. Days saved
      // before counts were kept for good had a 400-day expiry: save them
      // again without it so the archive keeps them.
      const keys = await statKeys(env);
      for (const k of keys) {
        if (k.expiration) { const v = await env.PRESIDENCY.get(k.name); if (v) await env.PRESIDENCY.put(k.name, v); }
      }
      const thisMonth = dayKey().slice(0, 7);
      const months = [...new Set(keys.map((k) => k.name.slice(2, 9)).concat(thisMonth))].sort().reverse();

      // Which dates to show: one month (newest day first, not past today), or the last N days.
      const dates = [];
      // No month or days asked for: the current month.
      const month = url.searchParams.get("month") || (url.searchParams.get("days") ? "" : thisMonth);
      if (/^\d{4}-\d{2}$/.test(month)) {
        const [y, m] = month.split("-").map(Number);
        const today = dayKey();
        for (let d = new Date(Date.UTC(y, m, 0)).getUTCDate(); d >= 1; d--) {
          const date = month + "-" + String(d).padStart(2, "0");
          if (date <= today) dates.push(date);
        }
      } else {
        const n = Math.min(Math.max(parseInt(url.searchParams.get("days") || "30", 10) || 30, 1), 366);
        for (let b = 0; b < n; b++) dates.push(dayKey(b));
      }
      const days = [];
      const everyone = new Set();
      const shifts = {};
      for (const date of dates) {
        let day;
        try { day = JSON.parse((await env.PRESIDENCY.get("s:" + date)) || "{}"); } catch { day = {}; }
        const ids = Object.keys(day.visitors || {});
        ids.forEach((i) => everyone.add(i));
        for (const [k, c] of Object.entries(day.shifts || {})) shifts[k] = (shifts[k] || 0) + c;
        days.push({ date, people: ids.length, counts: day.counts || {}, names: day.names || {} });
      }
      const shiftList = Object.entries(shifts)
        .map(([k, prints]) => { const [date, shift] = k.split("|"); return { date, shift, prints }; })
        .sort((a, b) => {
          const da = a.date === "unknown" ? "" : a.date, db = b.date === "unknown" ? "" : b.date; // newest first, no-date last
          return da < db ? 1 : da > db ? -1 : ["AM", "Mid", "PM", "none"].indexOf(a.shift) - ["AM", "Mid", "PM", "none"].indexOf(b.shift);
        });
      return json({ days, peopleInPeriod: everyone.size, shifts: shiftList, months, month: /^\d{4}-\d{2}$/.test(month) ? month : null });
    }

    if (request.method === "POST" && url.pathname === "/stats/clear") {
      if (!env.ADMIN_PASSCODE || !sameText(request.headers.get("X-Passcode") || "", env.ADMIN_PASSCODE)) {
        return json({ error: "wrong passcode" }, 401);
      }
      let body;
      try { body = await request.json(); } catch { return json({ error: "bad JSON" }, 400); }
      const all = body && body.all === true;
      const month = body && /^\d{4}-\d{2}$/.test(body.month || "") ? body.month : null;
      if (!all && !month) return json({ error: "say which month, or all" }, 400);
      const keys = (await statKeys(env)).filter((k) => all || k.name.startsWith("s:" + month));
      for (const k of keys) await env.PRESIDENCY.delete(k.name);
      return json({ cleared: keys.length });
    }

    if (request.method === "GET" && (url.pathname === "/stats" || url.pathname === "/stats/")) {
      return Response.redirect("https://temple.kellycroberts.net/stats/", 301);
    }

    return json({ error: "not found" }, 404);
  },
};
