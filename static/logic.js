// ftc-alliance-scout front-end logic: formatting, charts, season numbers and alliance strategy, with no DOM access.

export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

export function fmtRecord(r) {
  if (!r) return "—";
  return `${r.wins}-${r.losses}-${r.ties}`;
}
export function fmtNum(n) {
  return n == null ? "—" : Number(n).toFixed(1);
}
export function fmtInt(n) {
  return Number(n).toLocaleString("en-US");
}
export function fmtDates(start, end) {
  if (!start) return "";
  const opts = { month: "short", day: "numeric", year: "numeric" };
  const s = new Date(start.slice(0, 10) + "T12:00:00");
  const e = end ? new Date(end.slice(0, 10) + "T12:00:00") : s;
  if (s.toDateString() === e.toDateString()) return s.toLocaleDateString(undefined, opts);
  return `${s.toLocaleDateString(undefined, { month: "short", day: "numeric" })} – ${e.toLocaleDateString(undefined, opts)}`;
}
// A season's year range, as the History view labels it: 2026 → "2026–27".
export function seasonLabel(y) {
  return `${y}–${String(y + 1).slice(2)}`;
}
// Each season's FTC game name, as the season picker shows it after the year range.
export const GAME_NAMES = {
  2019: "SKYSTONE",
  2020: "ULTIMATE GOAL",
  2021: "FREIGHT FRENZY",
  2022: "POWERPLAY",
  2023: "CENTERSTAGE",
  2024: "INTO THE DEEP",
  2025: "DECODE",
  2026: "BIOBUZZ",
};
// A season picker option: 2026 → "2026–27 · BIOBUZZ", or the year range alone with no known name.
export function seasonOptionLabel(y) {
  const name = GAME_NAMES[y];
  return name ? `${seasonLabel(y)} · ${name}` : seasonLabel(y);
}
export function ordinal(n) {
  const s = ["th", "st", "nd", "rd"], v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

// A team number as a button that opens that team's page; the saved team's ("my team") is marked is-mine.
export function teamLink(number, savedNumber) {
  const mine = savedNumber != null && Number(number) === Number(savedNumber);
  const label = `Open team ${number}${mine ? ", my team" : ""}`;
  return `<button type="button" class="team-link${mine ? " is-mine" : ""}" data-team="${esc(number)}" aria-label="${esc(label)}">${esc(number)}</button>`;
}

// True for a string that parses as an http(s) URL: the only links an event card renders.
export function isWebUrl(url) {
  try {
    return ["http:", "https:"].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

// An event's "Watch video" links, numbered when there are several; nothing when it has no usable URL.
export function videoLinks(ev) {
  const urls = (ev.videos || []).filter((url) => typeof url === "string" && isWebUrl(url));
  if (!urls.length) return "";
  const links = urls.map((url, i) => {
    const label = urls.length > 1 ? `Watch video ${i + 1}` : "Watch video";
    return `<a class="event-video" href="${esc(url)}" target="_blank" rel="noopener noreferrer"
      aria-label="${esc(`${label} for ${ev.name ?? ev.code}, opens in a new tab`)}">${label}</a>`;
  });
  return `<div class="event-videos">${links.join("")}</div>`;
}

// Rounds a raw tick interval up to 1, 2 or 5 times a power of ten.
export function niceStep(raw) {
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  return (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
}

// Inline-SVG line chart of npOPR at each past or live event, oldest first, sized for a viewport `width` px wide.
export function oprChart(events, teamNumber, width) {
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
  const W = Math.max(280, Math.min(960, width) - 50);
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
export function seasonNumbers(events) {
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
export function leftOutNote(failed) {
  if (!failed) return null;
  return `${failed} ${failed === 1 ? "event" : "events"} failed to load and ${failed === 1 ? "is" : "are"} left out of these numbers.`;
}

// Narrowest a season column gets: the widest line of historyLabel's narrowest layout ("npOPR 123.4", about
// 83 units) or season label ("2026–27", about 53), plus the 8-unit margin. Narrower charts scroll sideways.
export const HISTORY_MIN_COL = 96;

// One season's point label, as the fewest lines that fit `width` (about 7.5 units per character).
export function historyLabel(s, width) {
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
export function historyChart(d, width) {
  const seasons = [...d.seasons].reverse();
  const worst = Math.max(...seasons.filter((s) => s.rank != null).map((s) => s.topPercent));
  const step = Math.max(1, niceStep(worst / 4));
  const hi = Math.ceil(worst / step) * step;
  const ticks = [];
  for (let t = 0; t <= hi; t += step) ticks.push(t);

  // The same width rule as oprChart, so the 13px labels stay 13px on a phone. When the columns would be
  // narrower than HISTORY_MIN_COL, the chart is drawn wider at one pixel per unit and its card scrolls.
  const fit = Math.max(280, Math.min(960, width) - 50);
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

// The match's four slot values in SLOT_NAMES order, with the viewed team first on its alliance.
export function matchTeams(m, teamNumber) {
  const own = [teamNumber, ...(m.partners || [])].slice(0, 2);
  const opp = (m.opponents || []).slice(0, 2);
  const [red, blue] = m.alliance === "blue" ? [opp, own] : [own, opp];
  return [red[0], red[1], blue[0], blue[1]];
}

// Predicted alliance scores and margin, as formatted strings; needs every slot ready with an OPR.
// Sums the OPRs as shown (one decimal), so the scores add up on screen; a negative OPR counts as 0.
export function predictedScores(slots, key = "opr") {
  const sum = (a, b) => fmtNum(contribution(a[key]) + contribution(b[key]));
  const red = sum(slots[0], slots[1]), blue = sum(slots[2], slots[3]);
  return { red, blue, margin: fmtNum(Math.abs(Number(red) - Number(blue))) };
}

export const shown = (x) => Number(fmtNum(x));
export const pct = (part, whole) => Math.round((part / whole) * 100);
// OPR numbers on screen keep their sign; predictions and strategy sentences count a negative OPR as 0.
export const contribution = (x) => Math.max(0, shown(x));
// A floored value quoted in a sentence: 0 reads "about 0".
export const quote = (x) => (x === 0 ? "about 0" : fmtNum(x));

// Sum of a phase over an alliance's ready slots, signed or with each value `floored` at 0;
// teams without the value are listed in `left`.
export function allianceSum(slots, a, key, floored = false) {
  const ready = a.slots.map((i) => slots[i]).filter((s) => s.status === "ready");
  const have = ready.filter((s) => s[key] != null);
  const value = floored ? contribution : shown;
  return {
    sum: have.length ? shown(have.reduce((t, s) => t + value(s[key]), 0)) : null,
    left: ready.filter((s) => s[key] == null).map((s) => s.num),
  };
}

// Thresholds for the weak-auto and defense notes: "under half".
export const WEAK_AUTO_RATIO = 0.5;
export const DEFENSE_RATIO = 0.5;
// A defense target scores at least this share of its alliance's teleop.
export const DEFENSE_TARGET_SHARE = 0.65;

// Fixed rules, each note an instruction first; a note is left out unless every number it quotes exists.
// Every team value and alliance sum is floored at 0 (contribution). The Game plan and the defense
// rule's "behind or tied" check use the scout rating prediction when all four teams have a rating,
// else npOPR; the auto, teleop, defense target and defender choices use auto and teleop OPR.
// Returns the groups Game plan, Autonomous, Teleop and Defense, in that order.
export function strategyNotes(slots, a, other) {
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
    const t = tele(target), l = tele(defender), sum = allianceSum(slots, theirAlliance, "teleopOpr", true).sum;
    const fails = Number(ours) > Number(theirs) ? "a"
      : !(sum > 0 && t / sum >= DEFENSE_TARGET_SHARE) ? "b"
      : !(l < DEFENSE_RATIO * t) ? "c"
      : null;
    return { fails, target, t, defender, l, primary };
  };

  // This alliance's side of a prediction: [mine, theirs, margin].
  const side = (scores) => (a.color === "red" ? [scores.red, scores.blue] : [scores.blue, scores.red]).concat(scores.margin);
  // The primary prediction: the scout rating when all four teams have one, else npOPR.
  const npOpr = allHave("opr") ? side(predictedScores(slots)) : null;
  const byRating = allHave("rating");
  const [mine, theirs, margin] = byRating ? side(predictedScores(slots, "rating")) : npOpr || [null, null, null];
  const basis = byRating ? "scout rating" : "npOPR";
  const ruleInputs = mine != null && allHave("teleopOpr");
  const weDefend = ruleInputs ? defendCall([A, B], [O1, O2], mine, theirs, other) : null;
  const theyDefend = ruleInputs ? defendCall([O1, O2], [A, B], theirs, mine, a) : null;
  const defending = weDefend && !weDefend.fails ? weDefend : null;

  const plan = [];
  if (mine != null) {
    const context = byRating ? (npOpr ? [`npOPR ${npOpr[0]} vs ${npOpr[1]}`] : []) : ["not every team has a scout rating"];
    const result = mine === theirs
      ? `Tied at ${mine} on ${basis}${context.length ? ` (${context[0]})` : ""}`
      : `${Number(mine) > Number(theirs) ? "Ahead" : "Behind"} by ${margin} on ${basis} (${[`${mine} vs ${theirs}`, ...context].join("; ")})`;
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
      a: `we're ahead on the ${basis} prediction`,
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
