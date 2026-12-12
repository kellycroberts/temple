// Presiding lookup for temple.kellycroberts.net
//
// GET  /presiding?date=YYYY-MM-DD  -> {"date": "...", "presiding": "Payne/Rhien"}
//      No passcode. Only answers for dates from 7 days ago to 14 days ahead,
//      and only ever returns the presiding name for that one date.
// POST /presidency  (header X-Passcode)  body {"dates": {"2026-12-12": "Payne/Rhien", ...}}
//      Saves or replaces dates. Needs the ADMIN_PASSCODE secret.
// POST /hit  body {"type": "visit", "id": "<random id kept in that browser>"}
//      Counts page use per day. Stores no names, IP addresses or file contents:
//      only a count per event type and the random browser ids seen that day.
// GET  /stats  -> private stats page (asks for the passcode)
// GET  /stats.json?days=30  (header X-Passcode) -> the counts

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
      await env.PRESIDENCY.put(key, JSON.stringify(day), { expirationTtl: 400 * 86400 });
      return json({ ok: true });
    }

    if (request.method === "GET" && url.pathname === "/stats.json") {
      if (!env.ADMIN_PASSCODE || !sameText(request.headers.get("X-Passcode") || "", env.ADMIN_PASSCODE)) {
        return new Response(JSON.stringify({ error: "wrong passcode" }), { status: 401, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
      }
      const n = Math.min(Math.max(parseInt(url.searchParams.get("days") || "30", 10) || 30, 1), 366);
      const days = [];
      const everyone = new Set();
      for (let b = 0; b < n; b++) {
        const date = dayKey(b);
        let day;
        try { day = JSON.parse((await env.PRESIDENCY.get("s:" + date)) || "{}"); } catch { day = {}; }
        const ids = Object.keys(day.visitors || {});
        ids.forEach((i) => everyone.add(i));
        days.push({ date, people: ids.length, counts: day.counts || {} });
      }
      return new Response(JSON.stringify({ days, peopleInPeriod: everyone.size }), {
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }

    if (request.method === "GET" && (url.pathname === "/stats" || url.pathname === "/stats/")) {
      return new Response(STATS_PAGE, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });
    }

    return json({ error: "not found" }, 404);
  },
};

// ---------- Private stats page ----------
const STATS_PAGE = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Temple card usage</title>
<style>
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; background: #f1f5f9; color: #0f172a; }
  main { max-width: 880px; margin: 0 auto; padding: 28px 18px 60px; }
  h1 { font-size: 24px; margin: 0 0 4px; }
  .sub { color: #475569; font-size: 14px; margin-bottom: 20px; }
  form { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; background: #fff; padding: 16px; border-radius: 12px; box-shadow: 0 2px 10px rgba(15,23,42,.06); }
  input[type=password] { font-size: 16px; padding: 10px 12px; border: 1px solid #cbd5e1; border-radius: 8px; min-width: 220px; }
  button, select { font-size: 15px; padding: 10px 16px; border-radius: 8px; border: none; background: #1e3a5f; color: #fff; font-weight: 600; cursor: pointer; }
  select { background: #fff; color: #0f172a; border: 1px solid #cbd5e1; }
  label { font-size: 14px; color: #334155; display: flex; gap: 6px; align-items: center; }
  .err { color: #b91c1c; font-weight: 600; margin-top: 10px; }
  .tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin: 20px 0; }
  .tile { background: #fff; border-radius: 12px; padding: 14px 16px; box-shadow: 0 2px 10px rgba(15,23,42,.06); }
  .tile .n { font-size: 30px; font-weight: 800; color: #1e3a5f; }
  .tile .l { font-size: 13px; color: #475569; margin-top: 2px; }
  table { width: 100%; border-collapse: collapse; background: #fff; border-radius: 12px; overflow: hidden; box-shadow: 0 2px 10px rgba(15,23,42,.06); font-size: 14px; }
  th, td { padding: 9px 12px; text-align: right; border-bottom: 1px solid #e2e8f0; }
  th:first-child, td:first-child { text-align: left; }
  th { background: #1e3a5f; color: #fff; font-weight: 600; font-size: 13px; }
  tr.zero td { color: #94a3b8; }
  .bar { display: inline-block; height: 10px; background: #88b999; border-radius: 3px; vertical-align: middle; margin-right: 6px; }
  .note { font-size: 13px; color: #475569; margin-top: 14px; line-height: 1.5; }
</style></head>
<body><main>
  <h1>Temple card usage</h1>
  <div class="sub">temple.kellycroberts.net — private, passcode only</div>
  <form id="f">
    <input type="password" id="pc" placeholder="Passcode" autocomplete="current-password" aria-label="Passcode">
    <select id="days" aria-label="Period">
      <option value="7">Last 7 days</option><option value="30" selected>Last 30 days</option>
      <option value="90">Last 90 days</option><option value="365">Last 12 months</option>
    </select>
    <label><input type="checkbox" id="remember"> Remember on this computer</label>
    <button type="submit">Show</button>
  </form>
  <div id="err" class="err"></div>
  <div id="out"></div>
  <p class="note">"People" counts browsers, not names: each browser gets a random id the first time it opens the page.
  The same person on two computers counts twice, and clearing the browser makes them new. Nothing else about anyone is kept.</p>
</main>
<script>
  const KEY = "templeStatsPasscode";
  const pc = document.getElementById("pc"), remember = document.getElementById("remember");
  try { const s = localStorage.getItem(KEY); if (s) { pc.value = s; remember.checked = true; } } catch (e) {}
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  async function load(e) {
    if (e) e.preventDefault();
    const err = document.getElementById("err"), out = document.getElementById("out");
    err.textContent = ""; out.innerHTML = "";
    if (!pc.value) return;
    try { if (remember.checked) localStorage.setItem(KEY, pc.value); else localStorage.removeItem(KEY); } catch (e2) {}
    const r = await fetch("/stats.json?days=" + document.getElementById("days").value, { headers: { "X-Passcode": pc.value } });
    if (r.status === 401) { err.textContent = "Wrong passcode."; return; }
    if (!r.ok) { err.textContent = "Could not load the numbers (error " + r.status + ")."; return; }
    const data = await r.json();
    const sum = (k) => data.days.reduce((a, d) => a + (d.counts[k] || 0), 0);
    const tiles = [
      [data.peopleInPeriod, "People (different browsers)"],
      [sum("visit"), "Page opens"],
      [sum("schedule"), "Temple Schedules loaded"],
      [sum("chart"), "Shift Schedules loaded"],
      [sum("preview"), "3D Previews opened"],
      [sum("print"), "Cards printed"],
    ];
    const max = Math.max(1, ...data.days.map((d) => d.counts.visit || 0));
    let html = '<div class="tiles">' + tiles.map((t) => '<div class="tile"><div class="n">' + t[0] + '</div><div class="l">' + t[1] + "</div></div>").join("") + "</div>";
    html += "<table><thead><tr><th>Date</th><th>People</th><th>Page opens</th><th>Temple Sched.</th><th>Shift Sched.</th><th>Previews</th><th>Prints</th><th>With notes</th></tr></thead><tbody>";
    for (const d of data.days) {
      const c = d.counts, v = c.visit || 0;
      const dt = new Date(d.date + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
      html += '<tr class="' + (v || d.people ? "" : "zero") + '"><td>' + esc(dt) + "</td><td>" + d.people + '</td><td><span class="bar" style="width:' + Math.round((v / max) * 60) + 'px"></span>' + v +
        "</td><td>" + (c.schedule || 0) + "</td><td>" + (c.chart || 0) + "</td><td>" + (c.preview || 0) + "</td><td>" + (c.print || 0) + "</td><td>" + (c.print_inside || 0) + "</td></tr>";
    }
    out.innerHTML = html + "</tbody></table>";
  }
  document.getElementById("f").addEventListener("submit", load);
  document.getElementById("days").addEventListener("change", () => load());
  if (pc.value) load();
</script>
</body></html>`;
