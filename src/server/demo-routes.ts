import type { Hono } from "hono";

const HTML_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
};

const DEMO_FEED_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>YOINK Demo — Live Feed Viewer</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b0f17;
      --panel: #131a26;
      --border: #253147;
      --text: #eef2ff;
      --muted: #9aa7bd;
      --green: #22c55e;
      --amber: #f59e0b;
      --red: #ef4444;
      --blue: #38bdf8;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px;
      font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    main { max-width: 820px; margin: 0 auto; }
    header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      margin-bottom: 20px;
      padding-bottom: 16px;
      border-bottom: 1px solid var(--border);
    }
    h1 { margin: 0; font-size: 1.35rem; }
    .sub { color: var(--muted); font-size: 0.9rem; margin: 4px 0 0; }
    .badge {
      display: inline-block;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 0.8rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      background: #1e293b;
      color: var(--text);
      border: 1px solid var(--border);
    }
    .state-fresh { background: rgba(34, 197, 94, 0.16); color: #86efac; border-color: var(--green); }
    .state-degraded { background: rgba(245, 158, 11, 0.18); color: #fde68a; border-color: var(--amber); }
    .state-stale { background: rgba(56, 189, 248, 0.16); color: #bae6fd; border-color: var(--blue); }
    .state-snapshot { background: rgba(168, 85, 247, 0.18); color: #e9d5ff; border-color: #a855f7; }
    .state-error { background: rgba(239, 68, 68, 0.18); color: #fecaca; border-color: var(--red); }
    .stats {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 12px;
      margin-bottom: 20px;
    }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px;
    }
    .label { color: var(--muted); font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.04em; }
    .value { font-size: 1.4rem; font-weight: 700; margin-top: 4px; font-variant-numeric: tabular-nums; }
    .alert {
      background: var(--panel);
      border: 1px solid var(--border);
      border-left: 4px solid var(--blue);
      border-radius: 10px;
      padding: 16px;
      margin-bottom: 12px;
    }
    .alert-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
    .alert h2 { margin: 0; font-size: 1.05rem; }
    .meta { color: var(--muted); font-size: 0.85rem; margin-top: 6px; }
    a { color: var(--blue); text-decoration: none; }
    a:hover { text-decoration: underline; }
    .error-box {
      background: rgba(239, 68, 68, 0.12);
      border: 1px solid var(--red);
      border-radius: 10px;
      padding: 16px;
      color: #fecaca;
    }
  </style>
</head>
<body>
  <main>
    <header>
      <div>
        <h1>YOINK Feed Viewer — <code>demo_alerts</code></h1>
        <p class="sub">Polling <code>GET /feeds/demo_alerts</code> every 2s. Open 5–10 tabs to test fan-out protection. <a href="/demo/status">Open Status Dashboard &rarr;</a></p>
      </div>
      <span id="state-badge" class="badge">Loading...</span>
    </header>

    <section class="stats">
      <div class="card">
        <div class="label">X-Yoink-State</div>
        <div id="yoink-state" class="value">-</div>
      </div>
      <div class="card">
        <div class="label">X-Yoink-Age-Sec</div>
        <div id="yoink-age" class="value">-</div>
      </div>
      <div class="card">
        <div class="label">Remaining Credits</div>
        <div id="yoink-budget" class="value">-</div>
      </div>
      <div class="card">
        <div class="label">This Tab Reads</div>
        <div id="tab-reads" class="value">0</div>
      </div>
    </section>

    <section id="alerts-container">
      <div class="card">Waiting for first response...</div>
    </section>
  </main>

  <script>
    let tabReads = 0;

    function esc(str) {
      return String(str ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    }

    function applyBadge(stateText) {
      const badge = document.getElementById("state-badge");
      badge.textContent = stateText;
      badge.className = "badge";
      if (stateText === "fresh") badge.classList.add("state-fresh");
      else if (stateText === "degraded") badge.classList.add("state-degraded");
      else if (stateText === "stale") badge.classList.add("state-stale");
      else if (stateText === "snapshot") badge.classList.add("state-snapshot");
      else badge.classList.add("state-error");
    }

    async function pollFeed() {
      tabReads += 1;
      document.getElementById("tab-reads").textContent = String(tabReads);
      const container = document.getElementById("alerts-container");

      try {
        const res = await fetch("/feeds/demo_alerts", { cache: "no-store" });
        const data = await res.json();

        if (!res.ok) {
          const retryAfter = res.headers.get("retry-after");
          applyBadge("HTTP " + res.status);
          document.getElementById("yoink-state").textContent = data.reason || String(res.status);
          document.getElementById("yoink-age").textContent = "-";
          container.innerHTML =
            '<div class="error-box"><strong>Feed unavailable (' +
            esc(res.status) +
            "):</strong> " +
            esc(data.reason || data.error) +
            (retryAfter ? " (Retry-After: " + esc(retryAfter) + "s)" : "") +
            "</div>";
          return;
        }

        const state = res.headers.get("x-yoink-state") || "unknown";
        const ageSec = res.headers.get("x-yoink-age-sec") || "0";
        const remaining = res.headers.get("x-yoink-budget-remaining") || "-";

        applyBadge(state);
        document.getElementById("yoink-state").textContent = state;
        document.getElementById("yoink-age").textContent = ageSec + "s";
        document.getElementById("yoink-budget").textContent = remaining;

        if (!Array.isArray(data) || data.length === 0) {
          container.innerHTML = '<div class="card">No active alerts.</div>';
          return;
        }

        container.innerHTML = data
          .map(
            (item) =>
              '<article class="alert">' +
              '<div class="alert-head">' +
              "<h2>" + esc(item.event) + "</h2>" +
              '<span class="badge">' + esc(item.severity) + "</span>" +
              "</div>" +
              (item.headline ? "<p>" + esc(item.headline) + "</p>" : "") +
              '<div class="meta">ID: <code>' + esc(item.id) + "</code> &middot; Expires: " + esc(item.expires || "n/a") + "</div>" +
              "</article>",
          )
          .join("");
      } catch (err) {
        applyBadge("offline");
        container.innerHTML =
          '<div class="error-box">Request failed: ' + esc(err && err.message ? err.message : err) + "</div>";
      }
    }

    pollFeed();
    setInterval(pollFeed, 2000);
  </script>
</body>
</html>
`;

const DEMO_STATUS_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>YOINK Demo — Telemetry & Budget Status</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b0f17;
      --panel: #131a26;
      --border: #253147;
      --text: #eef2ff;
      --muted: #9aa7bd;
      --green: #22c55e;
      --amber: #f59e0b;
      --red: #ef4444;
      --blue: #38bdf8;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px;
      font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    main { max-width: 940px; margin: 0 auto; }
    header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      margin-bottom: 20px;
      padding-bottom: 16px;
      border-bottom: 1px solid var(--border);
    }
    h1 { margin: 0; font-size: 1.4rem; }
    .sub { color: var(--muted); font-size: 0.9rem; margin: 4px 0 0; }
    .badge {
      display: inline-block;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 0.78rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      background: #1e293b;
      color: var(--text);
      border: 1px solid var(--border);
    }
    .override-badge {
      background: rgba(56, 189, 248, 0.16);
      color: #7dd3fc;
      border-color: var(--blue);
    }
    .active-badge { background: rgba(34, 197, 94, 0.16); color: #86efac; border-color: var(--green); }
    .sleeping-badge { background: rgba(148, 163, 184, 0.16); color: #cbd5e1; border-color: #64748b; }
    .degraded-badge { background: rgba(245, 158, 11, 0.18); color: #fde68a; border-color: var(--amber); }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
      gap: 12px;
      margin-bottom: 20px;
    }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px;
    }
    .label { color: var(--muted); font-size: 0.76rem; text-transform: uppercase; letter-spacing: 0.04em; }
    .value { font-size: 1.45rem; font-weight: 700; margin-top: 4px; font-variant-numeric: tabular-nums; }
    .hint { color: var(--muted); font-size: 0.8rem; margin-top: 4px; }
    .panel {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 16px;
      margin-bottom: 16px;
    }
    .panel h2 { margin: 0 0 10px; font-size: 1rem; }
    ol { margin: 0; padding-left: 20px; color: var(--muted); font-size: 0.9rem; }
    ol li { margin-bottom: 6px; }
    a { color: var(--blue); text-decoration: none; }
    a:hover { text-decoration: underline; }
    code { color: #cbd5e1; }
  </style>
</head>
<body>
  <main>
    <header>
      <div>
        <h1>YOINK Demo Status Dashboard</h1>
        <p class="sub">Polling <code>GET /_yoink/status</code> every 1s (zero feed demand). <a href="/demo/feed" target="_blank" rel="noopener">Open Feed Tab &rarr;</a></p>
      </div>
      <span class="badge override-badge">Demo Pacing Override (10s)</span>
    </header>

    <section class="grid">
      <div class="card">
        <div class="label">Remaining Credits</div>
        <div id="remaining-credits" class="value">-</div>
        <div id="credit-detail" class="hint">Budget: demo_budget (3 / 10m)</div>
      </div>
      <div class="card">
        <div class="label">Client Reads</div>
        <div id="client-reads" class="value">0</div>
        <div class="hint">Demand across all open feed tabs</div>
      </div>
      <div class="card">
        <div class="label">Upstream Calls (Process)</div>
        <div id="upstream-calls" class="value">0</div>
        <div class="hint">Relay fetch invocations this boot</div>
      </div>
      <div class="card">
        <div class="label">Mock Arrivals (Persisted)</div>
        <div id="mock-arrivals" class="value">0</div>
        <div class="hint">Independent mock handler counter</div>
      </div>
      <div class="card">
        <div class="label">Activity State</div>
        <div id="activity-state" class="value">-</div>
        <div class="hint">Idle pause after 15s without reads</div>
      </div>
      <div class="card">
        <div class="label">Freshness State</div>
        <div id="freshness-state" class="value">-</div>
        <div id="payload-age" class="hint">Payload age: -</div>
      </div>
      <div class="card">
        <div class="label">Quarantined Count</div>
        <div id="quarantined-count" class="value">0</div>
        <div id="quarantine-backoff" class="hint">Quarantine backoff: 0s</div>
      </div>
      <div class="card">
        <div class="label">Last Attempt</div>
        <div id="last-attempt" class="value">-</div>
        <div id="last-error" class="hint">No errors</div>
      </div>
    </section>

    <section class="panel">
      <h2>5-Step Verification Walkthrough</h2>
      <ol>
        <li>Open 5–10 <code>/demo/feed</code> tabs: cold start coalesces into Arrival #1 (v1 alerts, <code>remaining_credits: 2</code>).</li>
        <li>~10s later (Demo Pacing Override): Arrival #2 returns malformed <code>severity: 42</code> &rarr; quarantined, tabs stay alive on v1 (<code>degraded</code>, <code>remaining_credits: 1</code>).</li>
        <li>Close every <code>/demo/feed</code> tab and keep this dashboard open: after 15s, <code>activity_state</code> flips to <code>SLEEPING</code> (status polling creates zero demand).</li>
        <li>Press Ctrl+C and restart without <code>--reset</code>: <code>remaining_credits: 1</code> and <code>mock_arrivals: 2</code> persist while in-memory quarantine backoff clears.</li>
        <li>Open a <code>/demo/feed</code> tab: immediately serves v1 (<code>degraded</code>), wakes feed, spends Arrival #3 &rarr; recovers to v2 (<code>fresh</code>, <code>remaining_credits: 0</code>).</li>
      </ol>
    </section>
  </main>

  <script>
    async function pollStatus() {
      try {
        const res = await fetch("/_yoink/status", { cache: "no-store" });
        if (!res.ok) return;
        const data = await res.json();
        const budget = data.budgets && data.budgets.demo_budget;
        const feed = data.feeds && data.feeds.demo_alerts;
        const demo = data.demo;

        if (budget) {
          document.getElementById("remaining-credits").textContent =
            String(budget.remaining_credits) + " / " + String(budget.max_credits);
          document.getElementById("credit-detail").textContent =
            "Used: " + budget.used_credits + " · Window: " + Math.round(budget.window_ms / 60000) + "m";
        }

        if (demo) {
          document.getElementById("mock-arrivals").textContent = String(demo.mock_arrivals);
        }

        if (feed) {
          document.getElementById("client-reads").textContent = String(feed.client_reads);
          document.getElementById("upstream-calls").textContent = String(feed.upstream_calls);

          const actEl = document.getElementById("activity-state");
          actEl.innerHTML =
            '<span class="badge ' +
            (feed.activity_state === "ACTIVE" ? "active-badge" : "sleeping-badge") +
            '">' +
            feed.activity_state +
            "</span>";

          const freshEl = document.getElementById("freshness-state");
          freshEl.innerHTML =
            '<span class="badge ' +
            (feed.freshness_state === "fresh"
              ? "active-badge"
              : feed.freshness_state === "degraded"
                ? "degraded-badge"
                : "sleeping-badge") +
            '">' +
            feed.freshness_state +
            "</span>";

          document.getElementById("payload-age").textContent =
            "Payload age: " + (feed.payload_age_sec === null ? "n/a" : feed.payload_age_sec + "s");
          document.getElementById("quarantined-count").textContent = String(feed.quarantined_count);

          const qSec = Math.ceil((feed.quarantine_backoff_remaining_ms || 0) / 1000);
          document.getElementById("quarantine-backoff").textContent =
            "Quarantine backoff: " + qSec + "s";

          document.getElementById("last-attempt").textContent = feed.last_attempt_status || "none";
          document.getElementById("last-error").textContent = feed.last_error_detail || "No errors";
        }
      } catch {
        document.getElementById("last-error").textContent = "Disconnected from relay";
      }
    }

    pollStatus();
    setInterval(pollStatus, 1000);
  </script>
</body>
</html>
`;

export function mountDemoRoutes(app: Hono): void {
  app.get("/demo/feed", (c) => c.body(DEMO_FEED_HTML, 200, HTML_HEADERS));
  app.get("/demo/status", (c) => c.body(DEMO_STATUS_HTML, 200, HTML_HEADERS));
}
