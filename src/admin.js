// The hidden admin view: a read-only HTML page of the scheduled walks' progress, built from KV reads only.
// It never calls the FTC API and never writes to KV.

import { MAX_OUTBOUND, config } from "./ftc.js";
import { OPR_EVENT_LIST_REFRESH, dueEvents, isComplete, isFinal, oprKey, oprWalkKey } from "./opr.js";
import { todayUtc } from "./summary.js";
import { TEAM_LIST_REFRESH, listKey, walkKey } from "./teams.js";

const CRON_INTERVAL = 600_000; // ms; the cron runs every 10 minutes (*/10 * * * *)

/** Constant-time string equality over the UTF-8 bytes: it always loops over the longer input. */
export function safeEqual(a, b) {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] | 0) ^ (y[i] | 0);
  return diff === 0;
}

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function esc(value) {
  return String(value).replace(/[&<>"']/g, (c) => ESCAPES[c]);
}

/** An epoch-ms time as ISO 8601 UTC to the second, or "—" when missing. */
function iso(ms) {
  if (typeof ms !== "number" || Number.isNaN(new Date(ms).getTime())) return "—";
  return `${new Date(ms).toISOString().slice(0, 19)}Z`;
}

const tickAtOrAfter = (ms) => Math.ceil(ms / CRON_INTERVAL) * CRON_INTERVAL;

/** One KV read that never throws: { value, failed }. */
async function read(kv, key) {
  try {
    return { key, value: await kv.get(key, "json"), failed: false };
  } catch {
    return { key, value: null, failed: true };
  }
}

const keyRow = (r) => [r.key, r.failed ? "read failed" : r.value === null ? "no data" : "stored"];

/** Runs left at the last run's pace, with about how long that takes; "—" when it can't be estimated. */
function estimate(left, perRun) {
  if (!(left > 0) || !(perRun > 0)) return "—";
  const runs = Math.ceil(left / perRun);
  return `${runs} run${runs === 1 ? "" : "s"} (about ${runs * CRON_INTERVAL / 60_000} min)`;
}

const errorText = (e) => (e ? `${iso(e.at)} (status ${e.status ?? "none"})` : "none");

function lastRunRows(run, work, label) {
  if (!run) return [["Last run", "none"]];
  return [
    ["Last run", iso(run.startedAt)],
    ["Last run result", run.status],
    ["Run time", `${run.ms} ms`],
    ["Subrequests", `${run.subrequests} of ${MAX_OUTBOUND}`],
    ["FTC calls", run.ftcCalls],
    ["429s", run.rateLimited],
    ["Other FTC errors", run.ftcErrors],
    [label, run[work]],
    ["KV writes", run.kvWrites],
  ];
}

function block(title, status, rows) {
  const cls = status === "error" ? "admin-status admin-status-error" : "admin-status";
  const items = rows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("");
  return `<div class="admin-block"><h3>${esc(title)} <span class="${cls}">${esc(status)}</span></h3>`
    + `<dl class="admin-rows">${items}</dl></div>`;
}

function teamListBlock(season, walkRead, listRead, now) {
  const walk = walkRead.value;
  const list = listRead.value;
  const lastRun = walk ? walk.lastRun : list?.lastRun;
  const lastError = walk ? walk.lastError : list?.lastError;
  const fresh = list && now - list.loadedAt < TEAM_LIST_REFRESH * 1000;
  let status = walk ? "walking" : fresh ? "complete" : list ? "refresh due" : "not started";
  if (lastRun?.status === "error") status = "error";
  const done = walk ? walk.nextPage - 1 : null;
  const left = walk && walk.pageTotal != null ? walk.pageTotal - done : null;
  const next = status === "complete" ? tickAtOrAfter(list.loadedAt + TEAM_LIST_REFRESH * 1000)
    : tickAtOrAfter(now + 1);
  return block(`Season ${season}`, status, [
    keyRow(walkRead),
    keyRow(listRead),
    ...(walk ? [["Pages done", `${done} of ${walk.pageTotal ?? "?"}`], ["Teams collected", walk.teams.length]] : []),
    ["Teams in list", list ? list.teams.length : "—"],
    ["List loaded", iso(list?.loadedAt)],
    ["Next refresh", iso(next)],
    ["Estimated time to finish", status === "walking" ? estimate(left, lastRun?.pages) : "—"],
    ["Last error", errorText(lastError)],
    ...lastRunRows(lastRun, "pages", "Pages fetched"),
  ]);
}

function oprBlock(season, walkRead, rankRead, now, today) {
  const walk = walkRead.value;
  const rank = rankRead.value;
  const lastRun = walk?.lastRun;
  let status = "not started";
  let due = [];
  if (walk) {
    due = dueEvents(walk, today, now);
    const listDue = now - walk.listLoadedAt >= OPR_EVENT_LIST_REFRESH * 1000;
    status = isComplete(walk) ? "complete" : due.length || listDue ? "walking" : "idle";
  }
  if (lastRun?.status === "error") status = "error";
  const events = walk ? Object.values(walk.events) : null;
  const count = (keep) => (events ? events.filter(keep).length : "—");
  let next = iso(tickAtOrAfter(now + 1));
  if (status === "complete") next = "none (season complete)";
  if (status === "idle") next = iso(tickAtOrAfter(walk.listLoadedAt + OPR_EVENT_LIST_REFRESH * 1000));
  return block(`Season ${season}`, status, [
    keyRow(walkRead),
    keyRow(rankRead),
    ["Events final", count((e) => isFinal(walk, e))],
    ["Events fetched", count((e) => e.fetchedAt !== null)],
    ["Events listed", count(() => true)],
    ["Due events left", walk ? due.length : "—"],
    ["Teams ranked", rank ? rank.teams.length : "—"],
    ["Event list loaded", iso(walk?.listLoadedAt)],
    ["Ranks updated", iso(rank?.updatedAt)],
    ["Next refresh", next],
    ["Estimated time to finish", status === "walking" ? estimate(due.length, lastRun?.events) : "—"],
    ["Last error", errorText(walk?.lastError)],
    ...lastRunRows(lastRun, "events", "Events fetched (last run)"),
  ]);
}

/** The admin page: at most 2 + 2 per season KV reads, each key once; still a 200 without the binding. */
export async function adminPage(env) {
  const kv = env.TEAM_LIST;
  const now = Date.now();
  let sections;
  if (!kv) {
    sections = '<section class="card admin-section"><p class="admin-error">The TEAM_LIST KV binding is missing, '
      + "so there is no walk state to show. Add it to wrangler.toml.</p></section>";
  } else {
    const { season, seasons } = config(env);
    const [walkRead, listRead, ...oprReads] = await Promise.all([read(kv, walkKey(season)),
      read(kv, listKey(season)), ...seasons.flatMap((s) => [read(kv, oprWalkKey(s)), read(kv, oprKey(s))])]);
    const today = todayUtc();
    const oprBlocks = seasons.map((s, i) => oprBlock(s, oprReads[2 * i], oprReads[2 * i + 1], now, today));
    sections = `<section class="card admin-section"><h2>Team list</h2>${teamListBlock(season, walkRead, listRead, now)}`
      + `</section><section class="card admin-section"><h2>OPR ranks</h2>${oprBlocks.join("")}</section>`;
  }
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Background walks</title>
<link rel="stylesheet" href="/styles.css">
</head>
<body>
<main class="admin">
<h1>Background walks</h1>
<p class="muted">Read-only status as of ${esc(iso(now))}. The cron runs every 10 minutes.</p>
${sections}
</main>
</body>
</html>
`;
  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex",
      "Referrer-Policy": "no-referrer",
    },
  });
}
