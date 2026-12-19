// ftc-alliance-scout front end
const STORAGE_KEY = "ftcScout.team";

const $ = (id) => document.getElementById(id);
const views = ["view-select", "view-home", "view-loading", "view-error"];
let lastAction = null;

function show(view) {
  views.forEach((v) => ($(v).hidden = v !== view));
  $("change-team").hidden = view !== "view-home";
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

async function api(path) {
  const res = await fetch(path);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function fmtRecord(r) {
  if (!r) return "—";
  return `${r.wins}-${r.losses}-${r.ties}`;
}
function fmtNum(n) {
  return n == null ? "—" : Number(n).toFixed(1);
}
function fmtDates(start, end) {
  if (!start) return "";
  const opts = { month: "short", day: "numeric", year: "numeric" };
  const s = new Date(start.slice(0, 10) + "T12:00:00");
  const e = end ? new Date(end.slice(0, 10) + "T12:00:00") : s;
  if (s.toDateString() === e.toDateString()) return s.toLocaleDateString(undefined, opts);
  return `${s.toLocaleDateString(undefined, { month: "short", day: "numeric" })} – ${e.toLocaleDateString(undefined, opts)}`;
}
function ordinal(n) {
  const s = ["th", "st", "nd", "rd"], v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

// ------------------------------------------------------------------ team selection

function showSelect() {
  show("view-select");
  $("select-error").hidden = true;
  $("team-preview").hidden = true;
  $("team-input").value = localStorage.getItem(STORAGE_KEY) || "";
  $("team-input").focus();
}

$("team-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const num = parseInt($("team-input").value, 10);
  if (!num) return;
  const btn = e.submitter || $("team-form").querySelector("button");
  btn.disabled = true;
  $("select-error").hidden = true;
  try {
    await api(`/api/team/${num}`); // validates the team exists this season
    localStorage.setItem(STORAGE_KEY, String(num));
    loadHome(num);
  } catch (err) {
    $("select-error").textContent = err.message;
    $("select-error").hidden = false;
  } finally {
    btn.disabled = false;
  }
});

$("change-team").addEventListener("click", showSelect);
$("retry").addEventListener("click", () => lastAction && lastAction());

// ------------------------------------------------------------------ team home

async function loadHome(num) {
  lastAction = () => loadHome(num);
  show("view-loading");
  $("loading-text").textContent = `Loading team ${num}…`;
  try {
    const data = await api(`/api/team/${num}/summary`);
    renderHome(data);
    show("view-home");
  } catch (err) {
    $("error-text").textContent = err.message;
    show("view-error");
  }
}

function eventCard(ev) {
  const where = [ev.venue, ev.city, ev.stateprov].filter(Boolean).join(", ");
  const pills =
    (ev.status === "live" ? '<span class="pill live">LIVE</span>' : "") +
    (ev.status === "upcoming" ? '<span class="pill upcoming">UPCOMING</span>' : "") +
    (ev.remote ? '<span class="pill remote">REMOTE</span>' : "");

  let stats = "";
  if (ev.status !== "upcoming") {
    stats = `
      <div class="event-stats">
        <div><div class="k">Rank</div><div class="v">${ev.rank ? `${ev.rank}<span class="muted" style="font-weight:400;font-size:13px">/${ev.teamCount ?? "?"}</span>` : "—"}</div></div>
        <div><div class="k">Record</div><div class="v">${fmtRecord(ev.record)}</div></div>
        <div><div class="k">OPR</div><div class="v">${fmtNum(ev.opr)}${ev.oprRank ? `<div class="muted" style="font-weight:400;font-size:12px">${ordinal(ev.oprRank)} at event</div>` : ""}</div></div>
      </div>`;
  }
  let details = "";
  if (ev.status === "completed" || ev.status === "live") {
    const matches = ev.matches || [];
    details = `
      <details class="event-matches">
        <summary>Matches (${matches.length})</summary>
        ${matches.length ? `<div class="match-list">${matches.map(matchRow).join("")}</div>`
          : '<div class="muted match-empty">No scored matches for this team at this event.</div>'}
      </details>`;
  }
  return `
    <div class="event">
      <div>
        <div class="event-name">${esc(ev.name)}${pills}</div>
        <div class="event-meta">${esc(fmtDates(ev.dateStart, ev.dateEnd))}${where ? " · " + esc(where) : ""}${ev.type ? " · " + esc(ev.type) : ""}</div>
      </div>
      ${stats}
      ${details}
    </div>`;
}

function matchRow(m) {
  const teams = (list) => (list && list.length ? list.map(esc).join(", ") : "—");
  const red = esc(m.redScore), blue = esc(m.blueScore);
  const result = { W: "win", L: "loss", T: "tie" }[m.result] || "";
  return `
    <div class="match ${m.alliance === "blue" ? "blue" : "red"}">
      <div class="match-name">${esc(m.name)} <span class="muted">${esc(m.level)}</span></div>
      <div class="match-teams">
        <span class="alliance-label">${m.alliance === "blue" ? "Blue" : "Red"}</span>
        with ${teams(m.partners)} <span class="muted">vs</span> ${teams(m.opponents)}
      </div>
      <div class="match-score">${m.alliance === "red" ? `<b>${red}</b>` : red}-${m.alliance === "blue" ? `<b>${blue}</b>` : blue}</div>
      <div class="match-result ${result}">${esc(m.result)}</div>
    </div>`;
}

function eventList(list, emptyText) {
  if (!list.length) return `<div class="empty">${emptyText}</div>`;
  return `<div class="events">${list.map(eventCard).join("")}</div>`;
}

function renderHome(d) {
  const t = d.team, s = d.stats;
  const loc = [t.city, t.stateProv, t.country].filter(Boolean).join(", ");
  const past = d.events.filter((e) => e.status !== "upcoming").reverse(); // most recent first
  const future = d.events.filter((e) => e.status === "upcoming");

  $("home-content").innerHTML = `
    <div class="team-header">
      <span class="team-number">${esc(t.number)}</span>
      <span class="team-name">${esc(t.name || "")}</span>
    </div>
    <div class="team-meta">
      ${esc(loc)}${t.school ? " · " + esc(t.school) : ""}${t.rookieYear ? " · Rookie year " + esc(t.rookieYear) : ""}
    </div>

    <div class="stats">
      <div class="stat"><div class="label">Season record</div><div class="value">${fmtRecord(s.record)}</div><div class="sub">W-L-T, all matches</div></div>
      <div class="stat"><div class="label">Best OPR</div><div class="value">${fmtNum(s.bestOpr)}</div><div class="sub">Qualification matches</div></div>
      <div class="stat"><div class="label">Latest OPR</div><div class="value">${fmtNum(s.latestOpr)}</div><div class="sub">Avg ${fmtNum(s.avgOpr)}</div></div>
      <div class="stat"><div class="label">Events</div><div class="value">${s.eventsPlayed}</div><div class="sub">${s.eventsUpcoming} upcoming</div></div>
    </div>

    <h2 class="section-title">Upcoming events <span class="count">${future.length}</span></h2>
    ${eventList(future, "No upcoming events registered.")}

    <h2 class="section-title">Past events <span class="count">${past.length}</span></h2>
    ${eventList(past, "No events played yet this season.")}
  `;
}

// ------------------------------------------------------------------ boot

(async function init() {
  try {
    const cfg = await api("/api/config");
    $("season-tag").textContent = `${cfg.season}–${String(cfg.season + 1).slice(2)}`;
  } catch { /* non-fatal */ }
  const saved = parseInt(localStorage.getItem(STORAGE_KEY), 10);
  if (saved) loadHome(saved);
  else showSelect();
})();
