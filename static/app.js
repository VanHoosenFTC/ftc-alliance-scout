// ftc-alliance-scout front end
const STORAGE_KEY = "ftcScout.team";
const SEASON_KEY = "ftcScout.season";

const $ = (id) => document.getElementById(id);
const views = ["view-select", "view-home", "view-alliance", "view-history", "view-loading", "view-error"];
let lastAction = null;

function show(view) {
  views.forEach((v) => ($(v).hidden = v !== view));
  $("change-team").hidden = view !== "view-home";
  $("main-nav").hidden = view === "view-loading" || view === "view-error";
  const active = view === "view-alliance" ? "nav-alliance" : "nav-team";
  ["nav-team", "nav-alliance"].forEach((id) => {
    if (id === active) $(id).setAttribute("aria-current", "page");
    else $(id).removeAttribute("aria-current");
  });
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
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

function fmtRecord(r) {
  if (!r) return "—";
  return `${r.wins}-${r.losses}-${r.ties}`;
}
function fmtNum(n) {
  return n == null ? "—" : Number(n).toFixed(1);
}
function fmtInt(n) {
  return Number(n).toLocaleString("en-US");
}
function fmtDates(start, end) {
  if (!start) return "";
  const opts = { month: "short", day: "numeric", year: "numeric" };
  const s = new Date(start.slice(0, 10) + "T12:00:00");
  const e = end ? new Date(end.slice(0, 10) + "T12:00:00") : s;
  if (s.toDateString() === e.toDateString()) return s.toLocaleDateString(undefined, opts);
  return `${s.toLocaleDateString(undefined, { month: "short", day: "numeric" })} – ${e.toLocaleDateString(undefined, opts)}`;
}
// A season as the picker labels it: 2026 → "2026–27".
function seasonLabel(y) {
  return `${y}–${String(y + 1).slice(2)}`;
}
function ordinal(n) {
  const s = ["th", "st", "nd", "rd"], v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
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
  const saved = parseInt(localStorage.getItem(STORAGE_KEY), 10);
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

// True for a string that parses as an http(s) URL: the only links an event card renders.
function isWebUrl(url) {
  try {
    return ["http:", "https:"].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

// An event's "Watch video" links, numbered when there are several; nothing when it has no usable URL.
function videoLinks(ev) {
  const urls = (ev.videos || []).filter((url) => typeof url === "string" && isWebUrl(url));
  if (!urls.length) return "";
  const links = urls.map((url, i) => {
    const label = urls.length > 1 ? `Watch video ${i + 1}` : "Watch video";
    return `<a class="event-video" href="${esc(url)}" target="_blank" rel="noopener noreferrer"
      aria-label="${esc(`${label} for ${ev.name ?? ev.code}, opens in a new tab`)}">${label}</a>`;
  });
  return `<div class="event-videos">${links.join("")}</div>`;
}

// Shown under a "Matches" summary when the block has at least one row to tap.
const MATCH_HELP = '<div class="match-help">Tap a match to open it in the alliance builder.</div>';

function matchRow(m, code, index) {
  const teams = (list) => (list && list.length ? list.map(esc).join(", ") : "—");
  const red = esc(m.redScore), blue = esc(m.blueScore);
  const result = { W: "win", L: "loss", T: "tie" }[m.result] || "";
  const row = `
    <button type="button" class="match ${m.alliance === "blue" ? "blue" : "red"}" data-code="${esc(code)}" data-match="${index}" title="Open in alliance builder">
      <span class="match-name">${esc(m.name)} <span class="muted">${esc(m.level)}</span></span>
      <span class="match-teams">
        <span class="alliance-label">${m.alliance === "blue" ? "Blue" : "Red"}</span>
        with ${teams(m.partners)} <span class="muted">vs</span> ${teams(m.opponents)}
      </span>
      <span class="match-score">${m.alliance === "red" ? `<b>${red}</b>` : red}-${m.alliance === "blue" ? `<b>${blue}</b>` : blue}</span>
      <span class="match-result ${result}">${esc(m.result)}</span>
      <span class="match-open" aria-hidden="true"><span class="match-open-label">Alliance builder</span><span class="match-open-short">Builder</span> <span class="match-chevron">›</span></span>
      <span class="visually-hidden">Open in alliance builder</span>
    </button>`;
  if (!isWebUrl(m.watchUrl)) return row;
  // The Watch link sits next to the button, never inside it, so it opens only the video
  return `
    <div class="match-row">${row}
      <a class="match-watch" href="${esc(m.watchUrl)}" target="_blank" rel="noopener noreferrer"
        aria-label="${esc(`Watch ${m.name} video, opens in a new tab`)}"><svg class="match-watch-icon" aria-hidden="true" viewBox="0 0 16 16" width="12" height="12"><path d="M4 2.5v11l9-5.5z" fill="currentColor"/></svg>Watch</a>
    </div>`;
}

// An unplayed match: the predicted score (alliance npOPR sums) in place of the score, and no result.
function upcomingRow(m, code, index) {
  const teams = (list) => (list && list.length ? list.map(esc).join(", ") : "—");
  let score = "—";
  if (m.predictedRed != null && m.predictedBlue != null) {
    const red = esc(fmtNum(m.predictedRed)), blue = esc(fmtNum(m.predictedBlue));
    score = `<span class="muted">pred.</span> ${m.alliance === "red" ? `<b>${red}</b>` : red}-${m.alliance === "blue" ? `<b>${blue}</b>` : blue}`;
  }
  return `
    <button type="button" class="match ${m.alliance === "blue" ? "blue" : "red"}" data-code="${esc(code)}" data-list="upcoming" data-match="${index}" title="Predicted score from npOPRs at this event. Open in alliance builder">
      <span class="match-name">${esc(m.name)} <span class="muted">${esc(m.level)}</span></span>
      <span class="match-teams">
        <span class="alliance-label">${m.alliance === "blue" ? "Blue" : "Red"}</span>
        with ${teams(m.partners)} <span class="muted">vs</span> ${teams(m.opponents)}
      </span>
      <span class="match-score">${score}</span>
      <span class="match-result"></span>
      <span class="match-open" aria-hidden="true"><span class="match-open-label">Alliance builder</span><span class="match-open-short">Builder</span> <span class="match-chevron">›</span></span>
      <span class="visually-hidden">Open in alliance builder</span>
    </button>`;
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
  $("opr-chart-slot").innerHTML = oprChart(lastSummary.events, lastSummary.team.number);
});

// Rounds a raw tick interval up to 1, 2 or 5 times a power of ten.
function niceStep(raw) {
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  return (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
}

// Inline-SVG line chart of npOPR at each past or live event, oldest first.
function oprChart(events, teamNumber) {
  const pts = events.filter((e) => e.status !== "upcoming" && typeof e.opr === "number");
  if (!pts.length) {
    const loading = events.some((e) => e.load === "loading");
    return `<div class="empty">${loading ? "Loading npOPR data…" : "No npOPR data yet this season."}</div>`;
  }

  let lo = Math.min(0, ...pts.map((e) => e.opr));
  let hi = Math.max(0, ...pts.map((e) => e.opr));
  if (hi === lo) hi = lo + 1;
  const step = niceStep((hi - lo) / 4);
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;
  const ticks = [];
  for (let i = 0; i <= Math.round((hi - lo) / step); i++) ticks.push(Number((lo + i * step).toFixed(6)));

  // One viewBox unit is about one CSS pixel at the card's width (main is at most
  // 960px with 16px padding), so the 12px labels stay 12px on a phone.
  const W = Math.max(280, Math.min(960, window.innerWidth) - 50);
  const inset = 32; // keeps the first and last labels clear of the axis and edge
  const left = 44, right = 16, top = 28; // top leaves room for the highest value label
  // Tilt the code labels when they would overlap side by side, and stand them
  // upright when even tilted ones would.
  const labelW = Math.max(...pts.map((e) => String(e.code ?? "").length)) * 8 + 8;
  const gap = pts.length > 1 ? (W - left - right - 2 * inset) / (pts.length - 1) : W;
  const tilt = labelW > gap ? (gap * Math.sin(Math.PI * 40 / 180) >= 14 ? 40 : 90) : 0;
  const bottom = tilt ? Math.round(labelW * Math.sin(Math.PI * tilt / 180)) + 16 : 32, H = 204 + bottom;
  const plotW = W - left - right, plotH = H - top - bottom;
  const x = (i) => left + (pts.length === 1 ? plotW / 2 : inset + (i * (plotW - 2 * inset)) / (pts.length - 1));
  const y = (v) => top + ((hi - v) / (hi - lo)) * plotH;
  const r = (n) => Math.round(n * 10) / 10;

  const grid = ticks.map((t) => `
      <line class="opr-grid" x1="${left}" x2="${W - right}" y1="${r(y(t))}" y2="${r(y(t))}"></line>
      <text class="opr-tick" x="${left - 6}" y="${r(y(t))}" text-anchor="end" dominant-baseline="middle">${t}</text>`).join("");
  const line = pts.length > 1
    ? `<polyline class="opr-line" points="${pts.map((e, i) => `${r(x(i))},${r(y(e.opr))}`).join(" ")}"></polyline>`
    : "";
  const marks = pts.map((e, i) => `
      <circle class="opr-point" cx="${r(x(i))}" cy="${r(y(e.opr))}" r="5"><title>${esc(e.name)} · ${esc(fmtDates(e.dateStart, e.dateEnd))} · npOPR ${fmtNum(e.opr)}</title></circle>
      ${tilt
        ? `<text class="opr-label" x="${r(x(i))}" y="${H - bottom + 18}" text-anchor="end" transform="rotate(-${tilt} ${r(x(i))} ${H - bottom + 18})">${esc(e.code)}</text>`
        : `<text class="opr-label" x="${r(x(i))}" y="${H - 8}" text-anchor="middle">${esc(e.code)}</text>`}`).join("");
  // Value labels go above each point, below a valley, and alternate when
  // crowded, switching sides when they would hit the previous label; either way
  // they flip back inside the plot when they would leave it.
  const valueW = Math.max(...pts.map((e) => fmtNum(e.opr).length)) * 8;
  const crowded = pts.length > 1 && gap < valueW + 4;
  // Estimated label box: about 8 units per character, baseline - 13 to + 3.
  const box = (i, base) => {
    const w = fmtNum(pts[i].opr).length * 8;
    return { x1: x(i) - w / 2, x2: x(i) + w / 2, y1: base - 13, y2: base + 3 };
  };
  const hits = (a, b) => a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2;
  let prev = null;
  const values = pts.map((e, i) => {
    const cy = y(e.opr);
    let below = crowded
      ? i % 2 === 1
      : i > 0 && i < pts.length - 1 && e.opr < pts[i - 1].opr && e.opr < pts[i + 1].opr;
    if (crowded && prev && hits(box(i, below ? cy + 20 : cy - 10), prev)) below = !below;
    if (!below && cy - 10 - 13 < 0) below = true;
    if (below && cy + 20 > H - bottom) below = false;
    const base = below ? cy + 20 : cy - 10;
    prev = box(i, base);
    return `
      <text class="opr-value" x="${r(x(i))}" y="${r(base)}" text-anchor="middle">${fmtNum(e.opr)}</text>`;
  }).join("");

  return `
    <div class="opr-chart">
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="npOPR by event for team ${esc(teamNumber)}">
        ${grid}${line}${marks}${values}
      </svg>
    </div>`;
}

// The season numbers from the events loaded so far, in date order: the record summed over them, best,
// latest (the last with an OPR, which also gives the latest auto and teleop) and average OPR, and the
// played and upcoming counts from each event's status.
function seasonNumbers(events) {
  const record = { wins: 0, losses: 0, ties: 0 };
  const oprs = [];
  let latest = null;
  for (const e of events) {
    if (e.record) {
      record.wins += e.record.wins;
      record.losses += e.record.losses;
      record.ties += e.record.ties;
    }
    if (typeof e.opr === "number") {
      oprs.push(e.opr);
      latest = e;
    }
  }
  const num = (x) => (typeof x === "number" ? x : null);
  return {
    record,
    bestOpr: oprs.length ? Math.max(...oprs) : null,
    latestOpr: latest ? latest.opr : null,
    latestAutoOpr: latest ? num(latest.autoOpr) : null,
    latestTeleopOpr: latest ? num(latest.teleopOpr) : null,
    avgOpr: oprs.length ? Number((oprs.reduce((t, x) => t + x, 0) / oprs.length).toFixed(2)) : null,
    eventsPlayed: events.filter((e) => e.status !== "upcoming").length,
    eventsUpcoming: events.filter((e) => e.status === "upcoming").length,
  };
}

// "1 event failed to load and is left out of these numbers.", or null when none failed.
function leftOutNote(failed) {
  if (!failed) return null;
  return `${failed} ${failed === 1 ? "event" : "events"} failed to load and ${failed === 1 ? "is" : "are"} left out of these numbers.`;
}

// The stats grid, with a note while event requests are pending and one for each event that failed.
function statsHtml(events) {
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
      <div class="stat"><div class="label">Events</div><div class="value">${s.eventsPlayed}</div><div class="sub">${s.eventsUpcoming} upcoming</div></div>
    </div>`;
}

// Redraws the stats and the chart from the events loaded so far.
function renderSeason(d) {
  if (d !== lastSummary) return;
  $("home-stats").innerHTML = statsHtml(d.events);
  $("opr-chart-slot").innerHTML = oprChart(d.events, d.team.number);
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
    </div>
    <div class="team-meta">
      ${esc(loc)}${t.school ? " · " + esc(t.school) : ""}${t.rookieYear ? " · Rookie year " + esc(t.rookieYear) : ""}
    </div>

    <div id="home-stats">${statsHtml(d.events)}</div>
    <div class="opr-rank-row">
${r ? `      <div class="opr-rank">npOPR rank #${esc(fmtInt(r.rank))} of ${esc(fmtInt(r.of))} teams · top ${esc(fmtInt(r.topPercent))}% · best npOPR ${esc(fmtNum(r.bestOpr))}</div>
` : ""}      <button type="button" id="opr-history-btn" class="link-btn opr-history-btn">OPR history ›</button>
    </div>
    <h2 class="section-title">npOPR by event</h2>
    <div id="opr-chart-slot">${oprChart(d.events, t.number)}</div>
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
// Narrowest a season column gets: the widest line of historyLabel's narrowest layout ("npOPR 123.4", about
// 83 units) or season label ("2026–27", about 53), plus the 8-unit margin. Narrower charts scroll sideways.
const HISTORY_MIN_COL = 96;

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
  $("history-chart-slot").innerHTML = historyChart(lastHistory);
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
    <div id="history-chart-slot">${historyChart(d)}</div>
    <div class="history-table-wrap">
      <table class="history-table">
        <thead><tr><th scope="col">Season</th><th scope="col">World rank</th><th scope="col">Top %</th><th scope="col">Best npOPR</th><th scope="col">Event</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
  scrollHistoryChart();
}

// One season's point label, as the fewest lines that fit `width` (about 7.5 units per character).
function historyLabel(s, width) {
  const rank = `#${fmtInt(s.rank)}`, of = `of ${fmtInt(s.of)}`;
  const pct = `top ${fmtInt(s.topPercent)}%`, opr = `npOPR ${fmtNum(s.bestOpr)}`;
  const layouts = [
    [`${rank} ${of} · ${pct} · ${opr}`],
    [`${rank} ${of}`, `${pct} · ${opr}`],
    [`${rank} ${of}`, pct, opr],
    [rank, of, pct, opr],
  ];
  return layouts.find((lines) => Math.max(...lines.map((l) => l.length)) * 7.5 <= width) || layouts[3];
}

// Inline-SVG chart of the world percentile per season, oldest on the left and the best percentile on top.
// Each season has its own column, so labels never reach a neighbour's; an unranked season breaks the line.
function historyChart(d) {
  const seasons = [...d.seasons].reverse();
  const worst = Math.max(...seasons.filter((s) => s.rank != null).map((s) => s.topPercent));
  const step = Math.max(1, niceStep(worst / 4));
  const hi = Math.ceil(worst / step) * step;
  const ticks = [];
  for (let t = 0; t <= hi; t += step) ticks.push(t);

  // The same width rule as oprChart, so the 13px labels stay 13px on a phone. When the columns would be
  // narrower than HISTORY_MIN_COL, the chart is drawn wider at one pixel per unit and its card scrolls.
  const fit = Math.max(280, Math.min(960, window.innerWidth) - 50);
  const left = `top ${hi}%`.length * 7 + 10, right = 8, top = 12, bottom = 32;
  const W = Math.max(fit, left + right + seasons.length * HISTORY_MIN_COL);
  const col = (W - left - right) / seasons.length;
  const labels = seasons.map((s) => (s.rank == null ? null : historyLabel(s, col - 8)));
  const labelH = Math.max(...labels.map((l) => (l ? l.length : 1))) * 15;
  const plotH = Math.max(200, 2 * (labelH + 28)); // room for a label above or below any point
  const H = top + plotH + bottom;
  const x = (i) => left + (i + 0.5) * col;
  const y = (v) => top + (v / hi) * plotH;
  const r = (n) => Math.round(n * 10) / 10;

  const grid = ticks.map((t) => `
      <line class="opr-grid" x1="${left}" x2="${W - right}" y1="${r(y(t))}" y2="${r(y(t))}"></line>
      ${t ? `<text class="opr-tick" x="${left - 6}" y="${r(y(t))}" text-anchor="end" dominant-baseline="middle">top ${t}%</text>` : ""}`).join("");
  // One polyline per run of adjacent ranked seasons, so no segment crosses an unranked one.
  const runs = [[]];
  seasons.forEach((s, i) => {
    if (s.rank == null) runs.push([]);
    else runs[runs.length - 1].push(`${r(x(i))},${r(y(s.topPercent))}`);
  });
  const lines = runs.filter((run) => run.length > 1)
    .map((run) => `<polyline class="opr-line" points="${run.join(" ")}"></polyline>`).join("");
  const marks = seasons.map((s, i) => {
    const season = `<text class="opr-label" x="${r(x(i))}" y="${H - 8}" text-anchor="middle">${esc(seasonLabel(s.season))}</text>`;
    if (s.rank == null) {
      return `${season}
      <text class="opr-label" x="${r(x(i))}" y="${r(top + plotH / 2)}" text-anchor="middle" dominant-baseline="middle">no rank</text>`;
    }
    const cy = y(s.topPercent), text = labels[i];
    // Above the point, unless the label would reach above the top grid line
    const above = cy - 10 - (text.length - 1) * 15 - 13 >= top;
    const first = above ? cy - 10 - (text.length - 1) * 15 : cy + 22;
    const tspans = text.map((l, j) => `<tspan x="${r(x(i))}" y="${r(first + j * 15)}">${esc(l)}</tspan>`).join("");
    return `${season}
      <circle class="opr-point" cx="${r(x(i))}" cy="${r(cy)}" r="5"><title>${esc(seasonLabel(s.season))}: ${esc(historyLabel(s, Infinity)[0])} · ${esc(s.event)}</title></circle>
      <text class="opr-value" text-anchor="middle">${tspans}</text>`;
  }).join("");

  return `
    <div class="opr-chart history-chart">
      <svg viewBox="0 0 ${W} ${H}"${W > fit ? ` style="width: ${W}px"` : ""} role="img" aria-label="World npOPR percentile by season for team ${esc(d.team)}">
        ${grid}${lines}${marks}
      </svg>
    </div>`;
}

// ------------------------------------------------------------------ alliance builder

const SLOT_NAMES = ["Red team 1", "Red team 2", "Blue team 1", "Blue team 2"];
let allianceEvent = null;
// One state per slot: { status: "empty" | "loading" | "ready" | "error", num, team, opr, autoOpr, teleopOpr,
// source, leftOut, message }.
// token changes on every slot change, so a late summary response is ignored.
const slots = SLOT_NAMES.map(() => ({ status: "empty", token: 0 }));

$("home-content").addEventListener("click", (e) => {
  const btn = e.target.closest("button.match");
  if (!btn || !lastSummary) return;
  const ev = lastSummary.events.find((x) => x.code === btn.dataset.code);
  if (!ev) return;
  const list = btn.dataset.list === "upcoming" ? ev.upcomingMatches : ev.matches;
  const m = (list || [])[Number(btn.dataset.match)];
  if (m) openAlliance(ev, matchTeams(m));
});

// The match's four slot values in SLOT_NAMES order, with the viewed team first on its alliance.
function matchTeams(m) {
  const own = [lastSummary.team.number, ...(m.partners || [])].slice(0, 2);
  const opp = (m.opponents || []).slice(0, 2);
  const [red, blue] = m.alliance === "blue" ? [opp, own] : [own, opp];
  return [red[0], red[1], blue[0], blue[1]];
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
  renderPrediction();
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
      <div><b>${esc(s.team.number)}</b> ${esc(s.team.name || "")}</div>
      <div>${s.opr != null ? `npOPR <b>${fmtNum(s.opr)}</b>` : '<span class="muted">no npOPR yet</span>'}
        · Auto <b>${fmtNum(s.autoOpr)}</b> · Teleop <b>${fmtNum(s.teleopOpr)}</b>
        ${s.source ? `<span class="muted">${s.source}</span>` : ""}</div>
      ${s.leftOut ? `<div class="muted">${s.leftOut}</div>` : ""}`;
  } else {
    info.innerHTML = "";
  }
}

// Predicted alliance scores and margin, as formatted strings; needs every slot ready with an OPR.
// Sums the OPRs as shown (one decimal), so the scores add up on screen; a negative OPR counts as 0.
function predictedScores() {
  const sum = (a, b) => fmtNum(contribution(a.opr) + contribution(b.opr));
  const red = sum(slots[0], slots[1]), blue = sum(slots[2], slots[3]);
  return { red, blue, margin: fmtNum(Math.abs(Number(red) - Number(blue))) };
}

function renderPrediction() {
  const missing = slots.map((s, i) => {
    if (s.status === "loading") return `${SLOT_NAMES[i]} is loading`;
    if (s.status === "ready" && s.opr == null) return `team ${esc(s.num)} (${SLOT_NAMES[i]}) has no npOPR yet`;
    if (s.status !== "ready") return `${SLOT_NAMES[i]} is empty`;
    return null;
  }).filter(Boolean);
  const out = $("alliance-prediction");
  if (missing.length) {
    out.innerHTML = `<div class="muted">No prediction yet. Waiting on: ${missing.join("; ")}.</div>`;
    return;
  }
  const { red, blue, margin } = predictedScores();
  const verdict = red === blue
    ? "Predicted tie"
    : `<span class="${Number(red) > Number(blue) ? "red" : "blue"}">${Number(red) > Number(blue) ? "Red" : "Blue"}</span> wins by ${margin}`;
  // Bar split: negative scores count as 0; a tie or a zero total is 50/50.
  const r = Math.max(0, Number(red)), b = Math.max(0, Number(blue));
  const redPct = r + b <= 0 || red === blue ? 50 : pct(r, r + b);
  const bluePct = 100 - redPct;
  const barLabel = `Red ${red} (${redPct}%), Blue ${blue} (${bluePct}%)`;
  out.innerHTML = `
    <div class="prediction-scores">
      <div class="score red"><div class="k">Red predicted</div><div class="v">${red}</div></div>
      <div class="score blue"><div class="k">Blue predicted</div><div class="v">${blue}</div></div>
    </div>
    <div class="prediction-bar" role="img" aria-label="${barLabel}" title="${barLabel}">
      <div class="seg red" style="width: ${redPct}%"></div><div class="seg blue" style="width: ${bluePct}%"></div>
    </div>
    <div class="prediction-verdict">${verdict}</div>
    ${slots.some((s) => shown(s.opr) < 0) ? '<div class="muted">Negative npOPRs count as 0 in the prediction.</div>' : ""}`;
}

// Alliance panels: sums and strategy notes, from the OPRs as shown (one decimal).
const ALLIANCES = [{ color: "red", name: "Red", slots: [0, 1] }, { color: "blue", name: "Blue", slots: [2, 3] }];
const PHASES = [
  { key: "opr", label: "npOPR", missing: "no npOPR" },
  { key: "autoOpr", label: "Auto", missing: "no auto OPR" },
  { key: "teleopOpr", label: "Teleop", missing: "no teleop OPR" },
];
const shown = (x) => Number(fmtNum(x));
const pct = (part, whole) => Math.round((part / whole) * 100);
// OPR numbers on screen keep their sign; predictions and strategy sentences count a negative OPR as 0.
const contribution = (x) => Math.max(0, shown(x));
// A floored value quoted in a sentence: 0 reads "about 0".
const quote = (x) => (x === 0 ? "about 0" : fmtNum(x));

// Sum of a phase over an alliance's ready slots, signed or with each value `floored` at 0;
// teams without the value are listed in `left`.
function allianceSum(a, key, floored = false) {
  const ready = a.slots.map((i) => slots[i]).filter((s) => s.status === "ready");
  const have = ready.filter((s) => s[key] != null);
  const value = floored ? contribution : shown;
  return {
    sum: have.length ? shown(have.reduce((t, s) => t + value(s[key]), 0)) : null,
    left: ready.filter((s) => s[key] == null).map((s) => s.num),
  };
}

function renderAlliance(a) {
  const totals = document.querySelector(`[data-totals="${a.color}"]`);
  const ready = a.slots.some((i) => slots[i].status === "ready");
  if (!ready) {
    totals.innerHTML = "";
  } else {
    const cols = PHASES.map((p) => ({ ...p, ...allianceSum(a, p.key) }));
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
  const groups = strategyNotes(a, ALLIANCES.find((o) => o !== a)).filter((g) => g.notes.length);
  notes.innerHTML = groups.length
    ? groups.map((g) => `<h4>${g.heading}</h4><ul class="notes">${g.notes.map((n) => `<li>${n}</li>`).join("")}</ul>`).join("")
    : '<p class="muted">No notes: the numbers they need are missing.</p>';
}

// Thresholds for the weak-auto and defense notes: "under half".
const WEAK_AUTO_RATIO = 0.5;
const DEFENSE_RATIO = 0.5;
// A defense target scores at least this share of its alliance's teleop.
const DEFENSE_TARGET_SHARE = 0.65;

// Fixed rules, each note an instruction first; a note is left out unless every number it quotes exists.
// Every team value and alliance sum is floored at 0 (contribution).
// Returns the groups Game plan, Autonomous, Teleop and Defense, in that order.
function strategyNotes(a, other) {
  const [A, B] = a.slots.map((i) => slots[i]);
  const [O1, O2] = other.slots.map((i) => slots[i]);
  const team = (s) => `team ${esc(s.num)}`;
  const Team = (s) => `Team ${esc(s.num)}`;
  const all = [A, B, O1, O2];
  const allHave = (key) => all.every((s) => s.status === "ready" && s[key] != null);
  const tele = (s) => contribution(s.teleopOpr);

  // Whether `us` should defend: `us` is behind or tied, the target (their higher teleop scorer, the
  // first on a tie) has at least DEFENSE_TARGET_SHARE of their teleop, and our defender (our lower
  // teleop scorer, the second on a tie) scores under DEFENSE_RATIO of it. `fails` is the first failed
  // condition, or null when the rule fires.
  const defendCall = ([X, Y], [P, Q], ours, theirs, theirAlliance) => {
    const target = tele(P) >= tele(Q) ? P : Q;
    const [defender, primary] = tele(X) < tele(Y) ? [X, Y] : [Y, X];
    const t = tele(target), l = tele(defender), sum = allianceSum(theirAlliance, "teleopOpr", true).sum;
    const fails = Number(ours) > Number(theirs) ? "a"
      : !(sum > 0 && t / sum >= DEFENSE_TARGET_SHARE) ? "b"
      : !(l < DEFENSE_RATIO * t) ? "c"
      : null;
    return { fails, target, t, defender, l, primary };
  };

  let mine = null, theirs = null, margin = null;
  if (allHave("opr")) {
    const scores = predictedScores();
    [mine, theirs] = a.color === "red" ? [scores.red, scores.blue] : [scores.blue, scores.red];
    margin = scores.margin;
  }
  const ruleInputs = allHave("opr") && allHave("teleopOpr");
  const weDefend = ruleInputs ? defendCall([A, B], [O1, O2], mine, theirs, other) : null;
  const theyDefend = ruleInputs ? defendCall([O1, O2], [A, B], theirs, mine, a) : null;
  const defending = weDefend && !weDefend.fails ? weDefend : null;

  const plan = [];
  if (mine != null) {
    const result = mine === theirs
      ? `Tied at ${mine}`
      : `${Number(mine) > Number(theirs) ? "Ahead" : "Behind"} by ${margin} (${mine} vs ${theirs})`;
    const call = defending
      ? `${Team(defending.primary)} scores, ${team(defending.defender)} defends ${team(defending.target)} in teleop, after auto`
      : "both teams score";
    plan.push(`${result}: ${call}`);
  }

  const autoNotes = [];
  if (A.autoOpr != null && B.autoOpr != null) {
    const x = contribution(A.autoOpr), y = contribution(B.autoOpr);
    const [low, high] = x < y ? [A, B] : [B, A];
    const l = contribution(low.autoOpr), h = contribution(high.autoOpr);
    autoNotes.push(x === y
      ? `${Team(A)} and ${team(B)} both run their autos (auto OPR ${quote(x)} each)`
      : `${Team(high)} runs the main auto (auto OPR ${quote(h)} vs ${quote(l)} for ${team(low)})`);
    if (h > 0 && l < WEAK_AUTO_RATIO * h) {
      autoNotes.push(`${Team(low)}: run a simple, reliable auto (auto OPR ${quote(l)} vs ${quote(h)})`);
    }
  }

  const teleopNotes = [];
  if (A.teleopOpr != null && B.teleopOpr != null) {
    const x = tele(A), y = tele(B);
    if (defending) {
      const { primary, defender, target } = defending;
      teleopNotes.push(`${Team(primary)} is the primary scorer; ${team(defender)} defends ${team(target)} after auto (teleop OPR ${quote(tele(primary))} vs ${quote(tele(defender))})`);
    } else if (x === y) {
      teleopNotes.push(`${Team(A)} and ${team(B)} both score (teleop OPR ${quote(x)} each)`);
    } else {
      const [high, low] = x > y ? [A, B] : [B, A];
      teleopNotes.push(`${Team(high)} is the primary scorer; ${team(low)} scores in support (teleop OPR ${quote(tele(high))} vs ${quote(tele(low))})`);
    }
  }

  const defense = [];
  if (ruleInputs) {
    const { fails, target, t, defender, l } = weDefend;
    const reasons = {
      a: "we're ahead on the prediction",
      b: `${other.name}'s teleop is spread across both teams`,
      c: `${team(defender)}'s teleop OPR ${quote(l)} is at least half of ${team(target)}'s ${fmtNum(t)}`,
    };
    defense.push(fails
      ? `Both teams keep scoring: ${reasons[fails]}`
      : `${Team(defender)}: defend ${team(target)} in teleop, after auto (gives up about ${fmtNum(l)} teleop points to slow a ${fmtNum(t)} teleop scorer)`);
    if (!theyDefend.fails) {
      const ourOther = theyDefend.target === A ? B : A;
      defense.push(`Expect ${team(theyDefend.defender)} to defend ${team(theyDefend.target)} in teleop: ${team(ourOther)} takes more of the scoring and ${team(theyDefend.target)} changes its route when blocked`);
    }
    defense.push("OPR can't measure defense; play defense only within the game manual's rules.");
  }

  return [
    { heading: "Game plan", notes: plan },
    { heading: "Autonomous", notes: autoNotes },
    { heading: "Teleop", notes: teleopNotes },
    { heading: "Defense", notes: defense },
  ];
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
    select.innerHTML = cfg.seasons.map((y) => `<option value="${y}">${seasonLabel(y)}</option>`).join("");
    const stored = parseInt(localStorage.getItem(SEASON_KEY), 10);
    select.value = String(cfg.seasons.includes(stored) ? stored : cfg.season);
    select.hidden = false;
  } catch { /* non-fatal: the select stays empty and hidden, and team requests send no season */ }
  const saved = parseInt(localStorage.getItem(STORAGE_KEY), 10);
  if (saved) loadHome(saved);
  else showSelect();
})();
