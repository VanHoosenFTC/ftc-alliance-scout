// ftc-alliance-scout front end
import {
  allianceSum, esc, fmtDates, fmtInt, fmtNum, fmtRecord, historyChart, isWebUrl, leftOutNote, matchTeams, oprChart,
  ordinal, pct, predictedScores, seasonLabel, seasonNumbers, seasonOptionLabel, shown, strategyNotes, teamLink,
  videoLinks,
} from "./logic.js";

const STORAGE_KEY = "ftcScout.team";
const SEASON_KEY = "ftcScout.season";

const $ = (id) => document.getElementById(id);
// The saved team ("my team"), or NaN when none is saved.
const savedTeam = () => parseInt(localStorage.getItem(STORAGE_KEY), 10);
const views = ["view-select", "view-home", "view-alliance", "view-history", "view-loading", "view-error"];
let lastAction = null;
// The views that show one team, where "My team" is current only for the saved team.
const TEAM_VIEWS = ["view-home", "view-history", "view-error"];

function show(view) {
  views.forEach((v) => ($(v).hidden = v !== view));
  $("change-team").hidden = view !== "view-home";
  $("main-nav").hidden = view === "view-loading" || view === "view-error";
  // "My team" is current on a team's page, history or error view only while that team is the saved one; the error
  // view compares the team being loaded, since lastSummary is still the previous team there
  const viewed = view === "view-error" ? homeNum : lastSummary?.team.number;
  const active = view === "view-alliance" ? "nav-alliance"
    : !TEAM_VIEWS.includes(view) || viewed === savedTeam() ? "nav-team" : null;
  ["nav-team", "nav-alliance"].forEach((id) => {
    if (id === active) $(id).setAttribute("aria-current", "page");
    else $(id).removeAttribute("aria-current");
  });
}

async function api(path) {
  const res = await fetch(path);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status });
  return data;
}

// A team API path for the season picked in the header; no season when /api/config failed.
function teamPath(path) {
  const season = $("season-select").value;
  return season ? `${path}?season=${season}` : path;
}

// ------------------------------------------------------------------ team picker

let pickerCount = 0;

// Turns a text input into a combobox that searches teams by number or name and
// calls onSelect(number) when one is chosen from the list.
function attachTeamPicker(input, { onSelect }) {
  const id = `team-picker-${++pickerCount}`;
  const wrap = document.createElement("div");
  wrap.className = "team-picker";
  input.before(wrap);
  wrap.append(input);
  const list = document.createElement("ul");
  list.id = `${id}-list`;
  list.className = "team-picker-list";
  list.setAttribute("role", "listbox");
  list.hidden = true;
  wrap.append(list);

  input.setAttribute("role", "combobox");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-controls", list.id);
  input.setAttribute("aria-expanded", "false");
  input.setAttribute("autocomplete", "off");

  let teams = [], active = -1, timer = null, latest = 0;

  function setActive(i) {
    active = i;
    [...list.children].forEach((li, j) => {
      li.setAttribute("aria-selected", String(j === i));
      li.classList.toggle("active", j === i);
    });
    if (i < 0) return input.removeAttribute("aria-activedescendant");
    input.setAttribute("aria-activedescendant", list.children[i].id);
    list.children[i].scrollIntoView({ block: "nearest" });
  }

  // Also cancels any pending or in-flight search, so a late response can't reopen the list.
  function close() {
    clearTimeout(timer);
    latest++;
    teams = [];
    list.hidden = true;
    list.replaceChildren();
    input.setAttribute("aria-expanded", "false");
    setActive(-1);
  }

  function open(results) {
    if (!results.length) return close();
    teams = results;
    list.innerHTML = teams.map((t, i) => {
      const loc = [t.city, t.stateProv, t.country].filter(Boolean).join(", ");
      return `<li id="${id}-opt-${i}" role="option" aria-selected="false">` +
        `${esc(t.number)}${t.name ? ` – ${esc(t.name)}` : ""}` +
        `${loc ? ` <span class="muted">(${esc(loc)})</span>` : ""}</li>`;
    }).join("");
    list.hidden = false;
    input.setAttribute("aria-expanded", "true");
    setActive(-1);
  }

  function select(i) {
    const num = teams[i].number;
    input.value = String(num);
    close();
    onSelect(num);
  }

  input.addEventListener("input", () => {
    const q = input.value.trim();
    if (q.length < 2) return close();
    clearTimeout(timer);
    const req = ++latest;
    timer = setTimeout(async () => {
      try {
        const data = await api(`/api/teams/search?q=${encodeURIComponent(q)}`);
        if (req === latest) open(data.teams || []);
      } catch {
        if (req === latest) close();
      }
    }, 200);
  });

  input.addEventListener("keydown", (e) => {
    if (list.hidden) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((active + 1) % teams.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive(active <= 0 ? teams.length - 1 : active - 1);
    } else if (e.key === "Enter" && active >= 0) {
      e.preventDefault(); // select instead of submitting the typed text
      select(active);
    } else if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
  });

  // mousedown (not click) so the input's blur doesn't close the list first
  list.addEventListener("mousedown", (e) => {
    const li = e.target.closest("[role=option]");
    if (!li) return;
    e.preventDefault();
    select([...list.children].indexOf(li));
  });

  input.addEventListener("blur", close);
  // so the list doesn't cover messages the form shows on submit
  input.form?.addEventListener("submit", close);
}

// ------------------------------------------------------------------ team selection

function showSelect() {
  show("view-select");
  $("select-error").hidden = true;
  $("team-preview").hidden = true;
  $("team-input").value = localStorage.getItem(STORAGE_KEY) || "";
  $("team-input").focus();
}

attachTeamPicker($("team-input"), { onSelect: () => $("team-form").requestSubmit() });

$("team-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const value = $("team-input").value.trim();
  const num = /^\d+$/.test(value) ? parseInt(value, 10) : 0;
  if (!num) {
    $("select-error").textContent = "Choose a team from the list or enter a team number.";
    $("select-error").hidden = false;
    return;
  }
  const btn = e.submitter || $("team-form").querySelector("button");
  btn.disabled = true;
  $("select-error").hidden = true;
  try {
    await api(teamPath(`/api/team/${num}`)); // validates the team exists in the selected season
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
$("nav-team").addEventListener("click", () => {
  const saved = savedTeam();
  if (!saved) return showSelect();
  const season = $("season-select").value;
  if (lastSummary && lastSummary.team.number === saved && (!season || lastSummary.season === Number(season))) {
    return show("view-home");
  }
  loadHome(saved);
});
$("nav-alliance").addEventListener("click", () => openAlliance(null));
$("retry").addEventListener("click", () => lastAction && lastAction());

// ------------------------------------------------------------------ team home

let homeNum = null; // the team loadHome last loaded; homeToken drops a late response after a reload
let homeToken = 0;

// Live and completed events have per-event data to load; upcoming ones have none.
const hasEventData = (ev) => ev.status === "live" || ev.status === "completed";
const eventPath = (num, ev) => teamPath(`/api/team/${num}/event/${encodeURIComponent(ev.code)}`);

async function loadHome(num) {
  lastAction = () => loadHome(num);
  homeNum = num;
  const token = ++homeToken;
  show("view-loading");
  $("loading-text").textContent = `Loading team ${num}…`;
  let data;
  try {
    data = await api(teamPath(`/api/team/${num}/summary`));
  } catch (err) {
    if (token !== homeToken) return;
    // A 404 is a team with no data for the picked season: no Retry, but the picker, nav and Change team stay
    const noSeason = err.status === 404;
    $("error-title").textContent = noSeason ? "No season for this team" : "Something went wrong";
    $("error-text").textContent = noSeason ? `${err.message} Pick another season above.` : err.message;
    $("error-text").className = noSeason ? "" : "error";
    $("retry").hidden = noSeason;
    show("view-error");
    $("main-nav").hidden = $("change-team").hidden = !noSeason;
    return;
  }
  if (token !== homeToken) return;
  // Each event's load state: "loading", then "ready" (its fields merged in) or "error" (with loadError)
  data.events.filter(hasEventData).forEach((ev) => (ev.load = "loading"));
  renderHome(data);
  show("view-home");
  loadAwards(num, token);
  // Every live and completed event at once, each in its own request
  data.events.filter(hasEventData).forEach(async (ev) => {
    try {
      const result = await api(eventPath(num, ev));
      if (token !== homeToken) return;
      Object.assign(ev, result, { load: "ready" });
    } catch (err) {
      if (token !== homeToken) return;
      Object.assign(ev, { load: "error", loadError: err.message });
    }
    const card = [...$("home-content").querySelectorAll(".event")].find((el) => el.dataset.event === ev.code);
    if (card) card.outerHTML = eventCard(ev);
    renderSeason(data);
  });
}

// The Awards section, filled on its own once the summary has rendered; a failure stays inside the section.
async function loadAwards(num, token) {
  let html, count = null;
  try {
    const { awards } = await api(teamPath(`/api/team/${num}/awards`));
    if (token !== homeToken) return;
    count = awards.length;
    html = awards.length ? `<ul class="awards">${awards.map(awardItem).join("")}</ul>`
      : '<div class="empty">No awards this season.</div>';
  } catch (err) {
    if (token !== homeToken) return;
    html = `<div class="event-load error">${esc(err.message)}</div>`;
  }
  $("home-awards").innerHTML = html;
  if (count !== null) $("home-awards-title").innerHTML = `Awards <span class="count">${count}</span>`;
}

function awardItem(a) {
  const where = a.eventName ?? a.eventCode;
  return `<li class="award"><span class="award-name">${esc(a.name)}</span>${
    where ? `<span class="award-event">${esc(where)}</span>` : ""}</li>`;
}

function eventCard(ev) {
  const where = [ev.venue, ev.city, ev.stateprov].filter(Boolean).join(", ");
  const pills =
    (ev.status === "live" ? '<span class="pill live">LIVE</span>' : "") +
    (ev.status === "upcoming" ? '<span class="pill upcoming">UPCOMING</span>' : "") +
    (ev.remote ? '<span class="pill remote">REMOTE</span>' : "");

  let stats = "";
  if (ev.load === "loading") {
    stats = '<div class="event-load muted">Loading event data…</div>';
  } else if (ev.load === "error") {
    stats = `<div class="event-load error">${esc(ev.loadError)}</div>`;
  } else if (ev.status !== "upcoming") {
    stats = `
      <div class="event-stats">
        <div><div class="k">Rank</div><div class="v">${ev.rank ? `${ev.rank}<span class="muted" style="font-weight:400;font-size:13px">/${ev.teamCount ?? "?"}</span>` : "—"}</div></div>
        <div><div class="k">Record</div><div class="v">${fmtRecord(ev.record)}</div></div>
        <div><div class="k">npOPR</div><div class="v">${fmtNum(ev.opr)}${ev.oprRank ? `<div class="muted" style="font-weight:400;font-size:12px">${ordinal(ev.oprRank)} at event</div>` : ""}</div></div>
        <div><div class="k">Scout rating</div><div class="v">${esc(numOrDash(ev.rating))}</div></div>
      </div>`;
  }
  const loaded = ev.load !== "loading" && ev.load !== "error"; // stats and matches only once loaded
  let details = "";
  if (loaded && ev.status === "live") {
    // Live: open, with the scored matches and the team's unplayed qual matches in two groups
    const matches = ev.matches || [], upcoming = ev.upcomingMatches || [];
    details = `
      <details class="event-matches" open>
        <summary>Matches (${matches.length + upcoming.length})</summary>
        ${matches.length + upcoming.length ? MATCH_HELP : ""}
        <div class="match-group-title">Completed (${matches.length})</div>
        ${matches.length ? `<div class="match-list">${matches.map((m, i) => matchRow(m, ev.code, i)).join("")}</div>`
          : '<div class="muted match-empty">No scored matches for this team at this event.</div>'}
        <div class="match-group-title">Upcoming (${upcoming.length})</div>
        ${upcoming.length ? `<div class="match-list">${upcoming.map((m, i) => upcomingRow(m, ev.code, i)).join("")}</div>`
          : '<div class="muted match-empty">No upcoming qualification matches scheduled for this team.</div>'}
      </details>`;
  } else if (loaded && ev.status === "completed") {
    const matches = ev.matches || [];
    details = `
      <details class="event-matches">
        <summary>Matches (${matches.length})</summary>
        ${matches.length ? MATCH_HELP : ""}
        ${matches.length ? `<div class="match-list">${matches.map((m, i) => matchRow(m, ev.code, i)).join("")}</div>`
          : '<div class="muted match-empty">No scored matches for this team at this event.</div>'}
      </details>`;
  }
  return `
    <div class="event" data-event="${esc(ev.code)}">
      <div>
        <div class="event-name">${esc(ev.name)}${pills}</div>
        <div class="event-meta">${esc(fmtDates(ev.dateStart, ev.dateEnd))}${where ? " · " + esc(where) : ""}${ev.type ? " · " + esc(ev.type) : ""}</div>
        ${ev.status !== "upcoming" ? videoLinks(ev) : ""}
      </div>
      ${stats}
      ${details}
    </div>`;
}

// Shown under a "Matches" summary when the block has at least one row to tap.
const MATCH_HELP = '<div class="match-help">Tap a match to open it in the alliance builder.</div>';

// A row's "Alliance builder ›" chip: the keyboard way to open the match in the builder.
function openButton(m, attrs, title) {
  return `<button type="button" class="match-open" ${attrs} aria-label="${esc(`Open ${m.name} in alliance builder`)}" title="${title}"><span class="match-open-label">Alliance builder</span><span class="match-open-short">Builder</span> <span class="match-chevron" aria-hidden="true">›</span></button>`;
}

function matchRow(m, code, index) {
  const saved = savedTeam();
  const teams = (list) => (list && list.length ? list.map((n) => teamLink(n, saved)).join(", ") : "—");
  const red = esc(m.redScore), blue = esc(m.blueScore);
  const result = { W: "win", L: "loss", T: "tie" }[m.result] || "";
  const row = `
    <div class="match ${m.alliance === "blue" ? "blue" : "red"}" data-code="${esc(code)}" data-match="${index}">
      <span class="match-name">${esc(m.name)} <span class="muted">${esc(m.level)}</span></span>
      <span class="match-teams">
        <span class="alliance-label">${m.alliance === "blue" ? "Blue" : "Red"}</span>
        with ${teams(m.partners)} <span class="muted">vs</span> ${teams(m.opponents)}
      </span>
      <span class="match-score">${m.alliance === "red" ? `<b>${red}</b>` : red}-${m.alliance === "blue" ? `<b>${blue}</b>` : blue}</span>
      <span class="match-result ${result}">${esc(m.result)}</span>
      ${openButton(m, `data-code="${esc(code)}" data-match="${index}"`, "Open in alliance builder")}
    </div>`;
  if (!isWebUrl(m.watchUrl)) return row;
  // The Watch link sits next to the button, never inside it, so it opens only the video
  return `
    <div class="match-row">${row}
      <a class="match-watch" href="${esc(m.watchUrl)}" target="_blank" rel="noopener noreferrer"
        aria-label="${esc(`Watch ${m.name} video, opens in a new tab`)}"><svg class="match-watch-icon" aria-hidden="true" viewBox="0 0 16 16" width="12" height="12"><path d="M4 2.5v11l9-5.5z" fill="currentColor"/></svg>Watch</a>
    </div>`;
}

// An unplayed match: the predicted scores (alliance npOPR sums, then rating sums) in place of the score, and no result.
function upcomingRow(m, code, index) {
  const saved = savedTeam();
  const teams = (list) => (list && list.length ? list.map((n) => teamLink(n, saved)).join(", ") : "—");
  const line = (label, r, b) => {
    if (r == null || b == null) return null;
    const red = esc(fmtNum(r)), blue = esc(fmtNum(b));
    return `<span class="muted">${label}</span> ${m.alliance === "red" ? `<b>${red}</b>` : red}-${m.alliance === "blue" ? `<b>${blue}</b>` : blue}`;
  };
  const score = line("pred.", m.predictedRed, m.predictedBlue) ?? "—";
  const rating = line("rating", m.ratingRed, m.ratingBlue) ?? '<span class="muted">rating</span> —';
  return `
    <div class="match ${m.alliance === "blue" ? "blue" : "red"}" data-code="${esc(code)}" data-list="upcoming" data-match="${index}">
      <span class="match-name">${esc(m.name)} <span class="muted">${esc(m.level)}</span></span>
      <span class="match-teams">
        <span class="alliance-label">${m.alliance === "blue" ? "Blue" : "Red"}</span>
        with ${teams(m.partners)} <span class="muted">vs</span> ${teams(m.opponents)}
      </span>
      <span class="match-score"><span class="score-line">${score}</span><span class="score-line">${rating}</span></span>
      <span class="match-result"></span>
      ${openButton(m, `data-code="${esc(code)}" data-list="upcoming" data-match="${index}"`,
        "Predicted scores from npOPRs and from alliance-scout ratings at this event. Open in alliance builder")}
    </div>`;
}

function eventList(list, emptyText) {
  if (!list.length) return `<div class="empty">${emptyText}</div>`;
  return `<div class="events">${list.map(eventCard).join("")}</div>`;
}

let lastSummary = null;
// Redraws the chart at the new width so its labels keep their size.
let chartWidth = window.innerWidth;
window.addEventListener("resize", () => {
  if (window.innerWidth === chartWidth || !lastSummary || !$("opr-chart-slot")) return;
  chartWidth = window.innerWidth;
  $("opr-chart-slot").innerHTML = oprChart(lastSummary.events, lastSummary.team.number, window.innerWidth);
});

// A rating from the API, or "—" when it is null or not a number.
const numOrDash = (x) => (typeof x === "number" ? fmtNum(x) : "—");

// The stats grid, with a note while event requests are pending and one for each event that failed.
function statsHtml(events, rating) {
  const s = seasonNumbers(events);
  const asked = events.filter((e) => e.load).length;
  const pending = events.filter((e) => e.load === "loading").length;
  const leftOut = leftOutNote(events.filter((e) => e.load === "error").length);
  return `
    ${pending ? `<div class="stats-note muted">Loading ${pending} of ${asked} events…</div>` : ""}
    ${leftOut ? `<div class="stats-note muted">${leftOut}</div>` : ""}
    <div class="stats">
      <div class="stat"><div class="label">Season record</div><div class="value">${fmtRecord(s.record)}</div><div class="sub">W-L-T, all matches</div></div>
      <div class="stat"><div class="label">Best npOPR</div><div class="value">${fmtNum(s.bestOpr)}</div><div class="sub">Non-penalty OPR, quals</div></div>
      <div class="stat"><div class="label">Latest npOPR</div><div class="value">${fmtNum(s.latestOpr)}</div><div class="sub">Avg ${fmtNum(s.avgOpr)}</div></div>
      <div class="stat"><div class="label">Scout rating</div><div class="value">${esc(numOrDash(rating))}</div><div class="sub">Alliance-scout rating: npOPR pulled toward past events, not npOPR</div></div>
      <div class="stat"><div class="label">Events</div><div class="value">${s.eventsPlayed}</div><div class="sub">${s.eventsUpcoming} upcoming</div></div>
    </div>`;
}

// Redraws the stats and the chart from the events loaded so far.
function renderSeason(d) {
  if (d !== lastSummary) return;
  $("home-stats").innerHTML = statsHtml(d.events, d.rating);
  $("opr-chart-slot").innerHTML = oprChart(d.events, d.team.number, window.innerWidth);
}

function renderHome(d) {
  lastSummary = d;
  const t = d.team, r = d.oprRank; // r: the season OPR rank, absent until the walk has run
  const loc = [t.city, t.stateProv, t.country].filter(Boolean).join(", ");
  const live = d.events.filter((e) => e.status === "live");
  const past = d.events.filter((e) => e.status === "completed").reverse(); // most recent first
  const future = d.events.filter((e) => e.status === "upcoming");

  $("home-content").innerHTML = `
    <div class="team-header">
      <span class="team-number">${esc(t.number)}</span>
      <span class="team-name">${esc(t.name || "")}</span>
${t.number !== savedTeam() ? `      <button type="button" id="make-my-team" class="link-btn">Make this my team</button>
` : ""}    </div>
    <div class="team-meta">
      ${esc(loc)}${t.school ? " · " + esc(t.school) : ""}${t.rookieYear ? " · Rookie year " + esc(t.rookieYear) : ""}
    </div>

    <div id="home-stats">${statsHtml(d.events, d.rating)}</div>
    <div class="opr-rank-row">
${r ? `      <div class="opr-rank">npOPR rank #${esc(fmtInt(r.rank))} of ${esc(fmtInt(r.of))} teams · top ${esc(fmtInt(r.topPercent))}% · best npOPR ${esc(fmtNum(r.bestOpr))}</div>
` : ""}      <button type="button" id="opr-history-btn" class="link-btn opr-history-btn">OPR history ›</button>
    </div>
    <h2 class="section-title">npOPR by event</h2>
    <div id="opr-chart-slot">${oprChart(d.events, t.number, window.innerWidth)}</div>
    <h2 class="section-title" id="home-awards-title">Awards</h2>
    <div id="home-awards"><div class="event-load muted">Loading awards…</div></div>
${live.length ? `
    <h2 class="section-title">Live events <span class="count">${live.length}</span></h2>
    ${eventList(live, "")}
` : ""}
    <h2 class="section-title">Upcoming events <span class="count">${future.length}</span></h2>
    ${eventList(future, "No upcoming events registered.")}

    <h2 class="section-title">Past events <span class="count">${past.length}</span></h2>
    ${eventList(past, "No events played yet this season.")}
  `;
}

// ------------------------------------------------------------------ OPR history

let lastHistory = null; // the shown /history response, redrawn on resize
let historyToken = 0; // changes on every open, so a late response from an older open is dropped
let historyChartWidth = window.innerWidth;
$("home-content").addEventListener("click", (e) => {
  if (e.target.closest("#opr-history-btn") && lastSummary) openHistory(lastSummary.team);
});

// Back shows the team page as it is, or reloads it when the season picker changed while away.
$("history-back").addEventListener("click", () => {
  const season = $("season-select").value;
  if (lastSummary && (!season || lastSummary.season === Number(season))) return show("view-home");
  loadHome(homeNum);
});

window.addEventListener("resize", () => {
  if (window.innerWidth === historyChartWidth || !lastHistory || $("view-history").hidden
    || !$("history-chart-slot")) return;
  historyChartWidth = window.innerWidth;
  $("history-chart-slot").innerHTML = historyChart(lastHistory, window.innerWidth);
  scrollHistoryChart();
});

// Scrolls a chart wider than its card to the right end, so the newest seasons show first.
function scrollHistoryChart() {
  const chart = document.querySelector("#history-chart-slot .history-chart");
  if (chart) chart.scrollLeft = chart.scrollWidth;
}

// Opens the history view for a team ({ number, name }) and loads every season's world rank.
async function openHistory(t) {
  const token = ++historyToken;
  lastHistory = null;
  $("history-title").innerHTML =
    `<span class="team-number">${esc(t.number)}</span> <span class="team-name">${esc(t.name || "")}</span>`;
  $("history-content").innerHTML = '<p class="muted">Loading OPR history…</p>';
  show("view-history");
  window.scrollTo(0, 0);
  let data;
  try {
    data = await api(`/api/team/${t.number}/history`);
  } catch (err) {
    if (token !== historyToken) return;
    $("history-content").innerHTML = `<p class="error">${esc(err.message)}</p>`;
    return;
  }
  if (token !== historyToken) return;
  lastHistory = data;
  historyChartWidth = window.innerWidth;
  renderHistory(data);
}

// The best season (lowest topPercent, the newer on a tie), the chart and the table, newest first.
function renderHistory(d) {
  const ranked = d.seasons.filter((s) => s.rank != null);
  if (!ranked.length) {
    $("history-content").innerHTML = '<div class="empty">No world rank yet</div>';
    return;
  }
  const best = ranked.reduce((b, s) => (s.topPercent < b.topPercent ? s : b)); // seasons come newest first
  const rows = d.seasons.map((s) => s.rank == null
    ? `<tr><th scope="row">${esc(seasonLabel(s.season))}</th><td colspan="4" class="muted">No rank</td></tr>`
    : `<tr><th scope="row">${esc(seasonLabel(s.season))}</th><td>#${esc(fmtInt(s.rank))} of ${esc(fmtInt(s.of))}</td>` +
      `<td>top ${esc(fmtInt(s.topPercent))}%</td><td>${esc(fmtNum(s.bestOpr))}</td><td>${esc(s.event)}</td></tr>`).join("");
  $("history-content").innerHTML = `
    <p class="history-best">Best season: ${esc(seasonLabel(best.season))} · top ${esc(fmtInt(best.topPercent))}%</p>
    <div id="history-chart-slot">${historyChart(d, window.innerWidth)}</div>
    <div class="history-table-wrap">
      <table class="history-table">
        <thead><tr><th scope="col">Season</th><th scope="col">World rank</th><th scope="col">Top %</th><th scope="col">Best npOPR</th><th scope="col">Event</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
  scrollHistoryChart();
}

// ------------------------------------------------------------------ alliance builder

const SLOT_NAMES = ["Red team 1", "Red team 2", "Blue team 1", "Blue team 2"];
let allianceEvent = null;
// One state per slot: { status: "empty" | "loading" | "ready" | "error", num, team, opr, autoOpr, teleopOpr,
// source, leftOut, message }.
// token changes on every slot change, so a late summary response is ignored.
const slots = SLOT_NAMES.map(() => ({ status: "empty", token: 0 }));

$("home-content").addEventListener("click", (e) => {
  if (e.target.closest("#make-my-team")) return makeMyTeam();
  // A team link opens its team (the #app handler below); anywhere else on a row, or its chip, opens the builder
  const btn = !e.target.closest(".team-link") && e.target.closest(".match");
  if (!btn || !lastSummary) return;
  const ev = lastSummary.events.find((x) => x.code === btn.dataset.code);
  if (!ev) return;
  const list = btn.dataset.list === "upcoming" ? ev.upcomingMatches : ev.matches;
  const m = (list || [])[Number(btn.dataset.match)];
  if (m) openAlliance(ev, matchTeams(m, lastSummary.team.number));
});

// Every team link, in match rows and builder slots, opens that team's page without saving it.
$("app").addEventListener("click", (e) => {
  const link = e.target.closest("button.team-link");
  if (link) loadHome(Number(link.dataset.team));
});

// Saves the viewed team as "my team" and changes nothing else on the page.
function makeMyTeam() {
  localStorage.setItem(STORAGE_KEY, String(lastSummary.team.number));
  $("make-my-team").outerHTML = '<span class="muted" role="status">Saved as your team.</span>';
  $("nav-team").setAttribute("aria-current", "page");
}

$("alliance-back").addEventListener("click", () => show("view-home"));

// With no event (from the nav) the builder opens empty and every slot uses season-latest OPRs.
function openAlliance(ev, teams = []) {
  setAllianceEvent(ev);
  slots.forEach((_, i) => {
    $(`slot-${i}`).value = "";
    setSlot(i, { status: "empty" });
  });
  teams.forEach((num, i) => {
    if (num == null) return;
    $(`slot-${i}`).value = num;
    commitSlot(i, String(num));
  });
  show("view-alliance");
  window.scrollTo(0, 0);
}

function setAllianceEvent(ev) {
  allianceEvent = ev;
  $("alliance-title").textContent = ev ? ev.name : "Alliance builder";
  $("alliance-dates").textContent = ev ? fmtDates(ev.dateStart, ev.dateEnd) : "";
  $("alliance-dates").hidden = !ev;
  $("alliance-back").hidden = !ev;
}

function setSlot(i, state) {
  slots[i] = { ...state, token: slots[i].token + 1 };
  renderSlot(i);
  PREDICTIONS.forEach(renderPrediction);
  ALLIANCES.forEach(renderAlliance);
}

function commitSlot(i, value) {
  const v = value.trim();
  const cur = slots[i];
  if (!v) return cur.status === "empty" || setSlot(i, { status: "empty" });
  if (cur.status === "error" && cur.tried === v) return; // same failed entry, e.g. Enter then blur
  if (!/^\d+$/.test(v)) {
    return setSlot(i, { status: "error", tried: v, message: "Enter a team number or choose a team from the list." });
  }
  const num = parseInt(v, 10);
  if (cur.num === num && (cur.status === "loading" || cur.status === "ready")) return;
  const other = slots.findIndex((s, j) => j !== i && s.num === num && (s.status === "loading" || s.status === "ready"));
  if (other >= 0) {
    return setSlot(i, { status: "error", message: `Team ${num} is already picked as ${SLOT_NAMES[other]}.` });
  }
  loadSlot(i, num, v);
}

// The summary, then every live and completed event in parallel; a failed event is left out.
async function loadSlot(i, num, tried) {
  setSlot(i, { status: "loading", num });
  const token = slots[i].token;
  let d;
  try {
    d = await api(teamPath(`/api/team/${num}/summary`));
  } catch (err) {
    if (slots[i].token !== token) return;
    setSlot(i, { status: "error", tried, message: err.message });
    return;
  }
  if (slots[i].token !== token) return;
  const results = await Promise.allSettled(d.events.map((ev) => (hasEventData(ev) ? api(eventPath(num, ev)) : ev)));
  if (slots[i].token !== token) return;
  const events = d.events.map((ev, j) => (results[j].status === "fulfilled" ? { ...ev, ...results[j].value } : ev));
  const here = allianceEvent && events.find((x) => x.code === allianceEvent.code && typeof x.opr === "number");
  const ratedHere = allianceEvent && events.find((x) => x.code === allianceEvent.code && typeof x.rating === "number");
  const s = seasonNumbers(events);
  const numOrNull = (x) => (typeof x === "number" ? x : null);
  const failed = results.filter((r) => r.status === "rejected").length;
  setSlot(i, {
    status: "ready", num, team: d.team,
    opr: here ? here.opr : s.latestOpr,
    autoOpr: numOrNull(here ? here.autoOpr : s.latestAutoOpr),
    teleopOpr: numOrNull(here ? here.teleopOpr : s.latestTeleopOpr),
    source: here ? "at this event" : s.latestOpr != null ? "season latest" : null,
    // The event's own OPR doesn't depend on the other events, so the note goes with season numbers only
    leftOut: here ? null : leftOutNote(failed),
    rating: ratedHere ? ratedHere.rating : numOrNull(d.rating),
    ratingSource: ratedHere ? "at this event" : typeof d.rating === "number" ? "season" : null,
  });
}

function renderSlot(i) {
  const s = slots[i];
  const info = document.querySelector(`.slot[data-slot="${i}"] .slot-info`);
  info.className = `slot-info is-${s.status}`;
  if (s.status === "loading") {
    info.innerHTML = `<span class="muted">Loading team ${esc(s.num)}…</span>`;
  } else if (s.status === "error") {
    info.innerHTML = `<span class="error">${esc(s.message)}</span>`;
  } else if (s.status === "ready") {
    info.innerHTML = `
      <div><b>${teamLink(s.team.number, savedTeam())}</b> ${esc(s.team.name || "")}</div>
      <div class="slot-rating">${s.rating != null ? `Scout rating <b>${esc(fmtNum(s.rating))}</b> <span class="muted">${s.ratingSource}</span>` : '<span class="muted">no scout rating yet</span>'}</div>
      <div class="slot-opr">${s.opr != null ? `npOPR <b>${fmtNum(s.opr)}</b>` : '<span class="muted">no npOPR yet</span>'}
        · Auto <b>${fmtNum(s.autoOpr)}</b> · Teleop <b>${fmtNum(s.teleopOpr)}</b>
        ${s.source ? `<span class="muted">${s.source}</span>` : ""}</div>
      ${s.leftOut ? `<div class="muted">${s.leftOut}</div>` : ""}`;
  } else {
    info.innerHTML = "";
  }
}

// The two prediction blocks, rating then npOPR, drawn by the same code with their own labels.
const PREDICTIONS = [
  { key: "rating", el: "alliance-rating-prediction", heading: "Alliance-scout rating prediction",
    none: "No rating prediction yet.", missing: "has no scout rating yet", scoreLabel: " (rating)",
    barPrefix: "Rating: ", negative: "Negative ratings count as 0 in the prediction." },
  { key: "opr", el: "alliance-prediction", heading: "npOPR prediction", none: "No prediction yet.", missing: "has no npOPR yet",
    scoreLabel: "", barPrefix: "npOPR: ", negative: "Negative npOPRs count as 0 in the prediction." },
];

function renderPrediction(p) {
  const missing = slots.map((s, i) => {
    if (s.status === "loading") return `${SLOT_NAMES[i]} is loading`;
    if (s.status === "ready" && s[p.key] == null) return `team ${esc(s.num)} (${SLOT_NAMES[i]}) ${p.missing}`;
    if (s.status !== "ready") return `${SLOT_NAMES[i]} is empty`;
    return null;
  }).filter(Boolean);
  const out = $(p.el);
  const heading = p.heading ? `<h2 class="prediction-title">${p.heading}</h2>` : "";
  if (missing.length) {
    out.innerHTML = `${heading}
    <div class="muted">${p.none} Waiting on: ${missing.join("; ")}.</div>`;
    return;
  }
  const { red, blue, margin } = predictedScores(slots, p.key);
  const verdict = red === blue
    ? "Predicted tie"
    : `<span class="${Number(red) > Number(blue) ? "red" : "blue"}">${Number(red) > Number(blue) ? "Red" : "Blue"}</span> wins by ${margin}`;
  // Bar split: negative scores count as 0; a tie or a zero total is 50/50.
  const r = Math.max(0, Number(red)), b = Math.max(0, Number(blue));
  const redPct = r + b <= 0 || red === blue ? 50 : pct(r, r + b);
  const bluePct = 100 - redPct;
  const barLabel = `${p.barPrefix}Red ${red} (${redPct}%), Blue ${blue} (${bluePct}%)`;
  out.innerHTML = `${heading}
    <div class="prediction-scores">
      <div class="score red"><div class="k">Red predicted${p.scoreLabel}</div><div class="v">${red}</div></div>
      <div class="score blue"><div class="k">Blue predicted${p.scoreLabel}</div><div class="v">${blue}</div></div>
    </div>
    <div class="prediction-bar" role="img" aria-label="${barLabel}" title="${barLabel}">
      <div class="seg red" style="width: ${redPct}%"></div><div class="seg blue" style="width: ${bluePct}%"></div>
    </div>
    <div class="prediction-verdict">${verdict}</div>
    ${slots.some((s) => shown(s[p.key]) < 0) ? `<div class="muted">${p.negative}</div>` : ""}`;
}

// Alliance panels: sums and strategy notes, from the ratings and OPRs as shown (one decimal).
const ALLIANCES = [{ color: "red", name: "Red", slots: [0, 1] }, { color: "blue", name: "Blue", slots: [2, 3] }];
const PHASES = [
  { key: "rating", label: "Scout rating", missing: "no scout rating" },
  { key: "opr", label: "npOPR", missing: "no npOPR" },
  { key: "autoOpr", label: "Auto", missing: "no auto OPR" },
  { key: "teleopOpr", label: "Teleop", missing: "no teleop OPR" },
];
function renderAlliance(a) {
  const totals = document.querySelector(`[data-totals="${a.color}"]`);
  const ready = a.slots.some((i) => slots[i].status === "ready");
  if (!ready) {
    totals.innerHTML = "";
  } else {
    const cols = PHASES.map((p) => ({ ...p, ...allianceSum(slots, a, p.key) }));
    const leftOut = cols.flatMap((c) => c.left.map((n) => `${c.label} leaves out team ${esc(n)} (${c.missing})`));
    totals.innerHTML = `
      <div class="totals-row">${cols.map((c) => `<div class="total"><div class="k">${c.label}</div><div class="v">${fmtNum(c.sum)}</div></div>`).join("")}</div>
      ${leftOut.map((t) => `<div class="muted totals-note">${t}</div>`).join("")}`;
  }
  const notes = document.querySelector(`[data-notes="${a.color}"]`);
  if (!a.slots.every((i) => slots[i].status === "ready")) {
    notes.innerHTML = '<p class="muted">Strategy notes appear once both teams are loaded.</p>';
    return;
  }
  const groups = strategyNotes(slots, a, ALLIANCES.find((o) => o !== a)).filter((g) => g.notes.length);
  notes.innerHTML = groups.length
    ? groups.map((g) => `<h4>${g.heading}</h4><ul class="notes">${g.notes.map((n) => `<li>${n}</li>`).join("")}</ul>`).join("")
    : '<p class="muted">No notes: the numbers they need are missing.</p>';
}

slots.forEach((_, i) => {
  const input = $(`slot-${i}`);
  attachTeamPicker(input, { onSelect: (num) => commitSlot(i, String(num)) });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.defaultPrevented) commitSlot(i, input.value);
  });
  input.addEventListener("blur", () => commitSlot(i, input.value));
  input.addEventListener("input", () => {
    if (!input.value.trim() && slots[i].status !== "empty") setSlot(i, { status: "empty" });
  });
});

// ------------------------------------------------------------------ season picker

// Reloads the current view for the new season: the team page (or its loading or error view), each
// filled alliance slot (dropping the event, so slots use season-latest OPRs), or nothing on team selection
// or the OPR history view, which covers every season (its Back reloads the team page for the new season).
$("season-select").addEventListener("change", () => {
  localStorage.setItem(SEASON_KEY, $("season-select").value);
  if (!$("view-select").hidden) {
    $("select-error").hidden = true;
  } else if (!$("view-history").hidden) {
    // nothing to reload
  } else if (!$("view-alliance").hidden) {
    setAllianceEvent(null);
    slots.forEach((s, i) => {
      if (s.status === "ready" || s.status === "loading") loadSlot(i, s.num, String(s.num));
      else if (s.status === "error" && /^\d+$/.test(s.tried ?? "")) loadSlot(i, parseInt(s.tried, 10), s.tried);
    });
  } else if (homeNum) {
    loadHome(homeNum);
  }
});

// ------------------------------------------------------------------ boot

(async function init() {
  try {
    const cfg = await api("/api/config");
    const select = $("season-select");
    select.innerHTML = cfg.seasons.map((y) => `<option value="${y}">${seasonOptionLabel(y)}</option>`).join("");
    const stored = parseInt(localStorage.getItem(SEASON_KEY), 10);
    select.value = String(cfg.seasons.includes(stored) ? stored : cfg.season);
    select.hidden = false;
  } catch { /* non-fatal: the select stays empty and hidden, and team requests send no season */ }
  const saved = savedTeam();
  if (saved) loadHome(saved);
  else showSelect();
})();
