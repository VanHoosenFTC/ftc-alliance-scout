#!/usr/bin/env python3
"""ftc-alliance-scout backend.

A dependency-free server that:
  * serves the static front end from ./static
  * proxies and caches the FIRST Tech Challenge Events API (Basic auth stays server-side)
  * builds team summaries (record, OPR, past/future events)

Run:  python3 server.py   (reads credentials from .env)
"""

import base64
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(ROOT, "static")
API_BASE = "https://ftc-api.firstinspires.org/v2.0"


def load_env(path):
    if not os.path.exists(path):
        return
    with open(path) as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, val = line.split("=", 1)
            os.environ.setdefault(key.strip(), val.strip().strip('"').strip("'"))


load_env(os.path.join(ROOT, ".env"))

USERNAME = os.environ.get("FTC_API_USERNAME", "")
TOKEN = os.environ.get("FTC_API_TOKEN", "")
SEASON = int(os.environ.get("FTC_SEASON", "2026"))  # 2026 = BIOBUZZ (2026-2027)
PORT = int(os.environ.get("PORT", "8000"))
CACHE_TTL = int(os.environ.get("CACHE_TTL", "120"))
TEAM_LIST_TTL = 3600  # the season's full team list changes slowly
TEAM_SEARCH_LIMIT = 10


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


# ---------------------------------------------------------------- FTC API client

_cache = {}
_cache_lock = threading.Lock()


def ftc_get(path, params=None):
    """GET {API_BASE}/{path} with Basic auth and a small in-memory cache."""
    if not USERNAME or not TOKEN:
        raise ApiError(503, "FTC API credentials are not configured. "
                            "Set FTC_API_USERNAME and FTC_API_TOKEN in .env.")
    query = urllib.parse.urlencode({k: v for k, v in (params or {}).items() if v is not None})
    url = f"{API_BASE}/{path.lstrip('/')}" + (f"?{query}" if query else "")

    now = time.time()
    with _cache_lock:
        hit = _cache.get(url)
        if hit and now - hit[0] < CACHE_TTL:
            return hit[1]

    auth = base64.b64encode(f"{USERNAME}:{TOKEN}".encode()).decode()
    req = urllib.request.Request(url, headers={
        "Authorization": f"Basic {auth}",
        "Accept": "application/json",
        "User-Agent": "ftc-alliance-scout",
    })
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            body = resp.read().decode("utf-8")
            data = json.loads(body) if body.strip() else {}
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:300]
        if e.code == 401:
            raise ApiError(401, "FTC API rejected the credentials (401). Check .env.")
        raise ApiError(e.code, f"FTC API error {e.code}: {detail}")
    except urllib.error.URLError as e:
        raise ApiError(502, f"Could not reach FTC API: {e.reason}")

    with _cache_lock:
        _cache[url] = (now, data)
    return data


# ---------------------------------------------------------------- analytics

def solve_linear(a, b):
    """Solve a·x = b with Gaussian elimination (partial pivoting). a is n×n."""
    n = len(b)
    m = [row[:] + [b[i]] for i, row in enumerate(a)]
    for col in range(n):
        pivot = max(range(col, n), key=lambda r: abs(m[r][col]))
        if abs(m[pivot][col]) < 1e-12:
            continue
        m[col], m[pivot] = m[pivot], m[col]
        for r in range(n):
            if r != col and m[r][col] != 0:
                f = m[r][col] / m[col][col]
                for c in range(col, n + 1):
                    m[r][c] -= f * m[col][c]
    return [m[i][n] / m[i][i] if abs(m[i][i]) > 1e-12 else 0.0 for i in range(n)]


def compute_opr(alliances):
    """alliances: list of (team_numbers, score). Returns {team: opr} via least squares."""
    teams = sorted({t for ts, _ in alliances for t in ts})
    if not teams:
        return {}
    idx = {t: i for i, t in enumerate(teams)}
    n = len(teams)
    ata = [[0.0] * n for _ in range(n)]
    atb = [0.0] * n
    for ts, score in alliances:
        ids = [idx[t] for t in ts]
        for i in ids:
            atb[i] += score
            for j in ids:
                ata[i][j] += 1
    for i in range(n):  # tiny ridge term keeps under-determined events solvable
        ata[i][i] += 1e-6
    x = solve_linear(ata, atb)
    return {t: x[idx[t]] for t in teams}


def alliance_teams(match, color):
    return [t["teamNumber"] for t in match.get("teams", [])
            if (t.get("station") or "").lower().startswith(color) and t.get("teamNumber")]


def is_scored(match):
    return match.get("scoreRedFinal") is not None and match.get("scoreBlueFinal") is not None \
        and (match.get("postResultTime") or match.get("actualStartTime"))


def parse_date(s):
    if not s:
        return None
    try:
        return datetime.fromisoformat(s.replace("Z", "")).date()
    except ValueError:
        return None


def event_status(ev, today):
    start, end = parse_date(ev.get("dateStart")), parse_date(ev.get("dateEnd")) or parse_date(ev.get("dateStart"))
    if start and start > today:
        return "upcoming"
    if end and end < today:
        return "completed"
    return "live"


def event_summary(season, ev, team, today):
    code = ev["code"]
    status = event_status(ev, today)
    out = {
        "code": code,
        "name": ev.get("name"),
        "type": ev.get("typeName"),
        "remote": bool(ev.get("remote")),
        "dateStart": ev.get("dateStart"),
        "dateEnd": ev.get("dateEnd"),
        "venue": ev.get("venue"),
        "city": ev.get("city"),
        "stateprov": ev.get("stateprov"),
        "country": ev.get("country"),
        "status": status,
        "record": None,
        "rank": None,
        "teamCount": None,
        "opr": None,
        "oprRank": None,
        "matchesPlayed": 0,
        "matches": [],
    }
    if status == "upcoming":
        return out

    matches = ftc_get(f"{season}/matches/{code}").get("matches", [])
    scored = [m for m in matches if is_scored(m)]

    # Record across all (qual + playoff) matches the team played in
    # and the per-match results the team page lists under each event
    w = l = t = 0
    played = []
    for m in scored:
        red, blue = alliance_teams(m, "red"), alliance_teams(m, "blue")
        if team in red:
            alliance, own, other = "red", red, blue
            mine, theirs = m["scoreRedFinal"], m["scoreBlueFinal"]
        elif team in blue:
            alliance, own, other = "blue", blue, red
            mine, theirs = m["scoreBlueFinal"], m["scoreRedFinal"]
        else:
            continue
        if mine > theirs:
            w += 1
            result = "W"
        elif mine < theirs:
            l += 1
            result = "L"
        else:
            t += 1
            result = "T"
        qual = (m.get("tournamentLevel") or "").upper() in ("QUALIFICATION", "QUAL")
        played.append({
            "name": m.get("description") or f"Match {m.get('matchNumber')}",
            "level": "Qual" if qual else "Playoff",
            "alliance": alliance,
            "partners": [n for n in own if n != team],
            "opponents": other,
            "redScore": m["scoreRedFinal"],
            "blueScore": m["scoreBlueFinal"],
            "result": result,
        })
    out["matchesPlayed"] = w + l + t
    out["record"] = {"wins": w, "losses": l, "ties": t}
    out["matches"] = sorted(played, key=lambda e: e["level"] != "Qual")

    # OPR from qualification matches (standard practice)
    alliances = []
    for m in scored:
        if (m.get("tournamentLevel") or "").upper() not in ("QUALIFICATION", "QUAL"):
            continue
        for color, key in (("red", "scoreRedFinal"), ("blue", "scoreBlueFinal")):
            ts = alliance_teams(m, color)
            if ts:
                alliances.append((ts, m[key]))
    oprs = compute_opr(alliances)
    if team in oprs:
        out["opr"] = round(oprs[team], 2)
        ordered = sorted(oprs.values(), reverse=True)
        out["oprRank"] = ordered.index(oprs[team]) + 1
        out["teamCount"] = len(oprs)

    try:
        rk = ftc_get(f"{season}/rankings/{code}").get("rankings", [])
        out["teamCount"] = len(rk) or out["teamCount"]
        mine = next((r for r in rk if r.get("teamNumber") == team), None)
        if mine:
            out["rank"] = mine.get("rank")
            out["qualRecord"] = {"wins": mine.get("wins"), "losses": mine.get("losses"),
                                 "ties": mine.get("ties")}
    except ApiError:
        pass
    return out


def team_info(season, team):
    teams = ftc_get(f"{season}/teams", {"teamNumber": team}).get("teams", [])
    if not teams:
        raise ApiError(404, f"Team {team} is not registered for the {season} season.")
    return teams[0]


_team_lists = {}
_team_lists_lock = threading.Lock()
_team_list_load_lock = threading.Lock()  # one page walk at a time; waiters reuse its result


def cached_team_list(season, now):
    with _team_lists_lock:
        hit = _team_lists.get(season)
        if hit and now - hit[0] < TEAM_LIST_TTL:
            return hit[1]
    return None


def team_list(season):
    """Every team registered for the season, merged across the API's pages."""
    teams = cached_team_list(season, time.time())
    if teams is not None:
        return teams
    with _team_list_load_lock:
        now = time.time()
        teams = cached_team_list(season, now)
        if teams is not None:
            return teams
        teams = load_team_list(season)
        with _team_lists_lock:
            _team_lists[season] = (now, teams)
        return teams


def load_team_list(season):
    teams = []
    page, total = 1, 1
    while page <= total:
        data = ftc_get(f"{season}/teams", {"page": page})
        batch = data.get("teams") or []
        if not batch:
            break
        teams.extend(batch)
        if page == 1:
            total = data.get("pageTotal") or 1
        page += 1
    return teams


def search_teams(season, query):
    """Up to TEAM_SEARCH_LIMIT teams by number prefix or name substring."""
    q = query.strip()
    if len(q) < 2 or len(q) > 50:
        return []
    if q.isdigit():
        matches = [t for t in team_list(season) if str(t.get("teamNumber")).startswith(q)]
    else:
        needle = q.casefold()
        matches = [t for t in team_list(season)
                   if needle in (t.get("nameShort") or "").casefold()
                   or needle in (t.get("nameFull") or "").casefold()]
    matches.sort(key=lambda t: (str(t.get("teamNumber")) != q, t.get("teamNumber") or 0))
    return [{
        "number": t.get("teamNumber"),
        "name": t.get("nameShort") or t.get("nameFull"),
        "city": t.get("city"),
        "stateProv": t.get("stateProv"),
        "country": t.get("country"),
    } for t in matches[:TEAM_SEARCH_LIMIT]]


def team_summary(season, team):
    info = team_info(season, team)
    events = ftc_get(f"{season}/events", {"teamNumber": team}).get("events", [])
    today = date.today()
    summaries = [event_summary(season, ev, team, today) for ev in events]
    summaries.sort(key=lambda e: e.get("dateStart") or "")

    w = l = t = 0
    oprs = []
    for e in summaries:
        if e["record"]:
            w += e["record"]["wins"]
            l += e["record"]["losses"]
            t += e["record"]["ties"]
        if e["opr"] is not None:
            oprs.append(e["opr"])

    return {
        "season": season,
        "team": {
            "number": info.get("teamNumber"),
            "name": info.get("nameShort"),
            "fullName": info.get("nameFull"),
            "school": info.get("schoolName"),
            "city": info.get("city"),
            "stateProv": info.get("stateProv"),
            "country": info.get("country"),
            "rookieYear": info.get("rookieYear"),
            "robotName": info.get("robotName"),
            "website": info.get("website"),
        },
        "stats": {
            "record": {"wins": w, "losses": l, "ties": t},
            "bestOpr": max(oprs) if oprs else None,
            "latestOpr": oprs[-1] if oprs else None,
            "avgOpr": round(sum(oprs) / len(oprs), 2) if oprs else None,
            "eventsPlayed": sum(1 for e in summaries if e["status"] != "upcoming"),
            "eventsUpcoming": sum(1 for e in summaries if e["status"] == "upcoming"),
        },
        "events": summaries,
    }


# ---------------------------------------------------------------- HTTP

class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=STATIC_DIR, **kwargs)

    def log_message(self, fmt, *args):
        sys.stderr.write("%s %s\n" % (self.log_date_time_string(), fmt % args))

    def send_json(self, status, payload):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        if not path.startswith("/api/"):
            # Single-page app: unknown non-file routes fall back to index.html
            if not os.path.exists(os.path.join(STATIC_DIR, path.lstrip("/"))):
                self.path = "/index.html"
            return super().do_GET()

        qs = urllib.parse.parse_qs(parsed.query)
        season = int(qs.get("season", [SEASON])[0])
        try:
            if path == "/api/config":
                return self.send_json(200, {"season": SEASON,
                                            "configured": bool(USERNAME and TOKEN)})
            if path == "/api/teams/search":
                return self.send_json(200, {"teams": search_teams(SEASON, qs.get("q", [""])[0])})
            m = re.fullmatch(r"/api/team/(\d+)", path)
            if m:
                return self.send_json(200, team_info(season, int(m.group(1))))
            m = re.fullmatch(r"/api/team/(\d+)/summary", path)
            if m:
                return self.send_json(200, team_summary(season, int(m.group(1))))
            return self.send_json(404, {"error": "Not found"})
        except ApiError as e:
            return self.send_json(e.status, {"error": e.message})
        except Exception as e:  # noqa: BLE001
            return self.send_json(500, {"error": f"Server error: {e}"})


def main():
    if not USERNAME or not TOKEN:
        print("WARNING: FTC_API_USERNAME / FTC_API_TOKEN not set (see .env.example).")
    print(f"ftc-alliance-scout — season {SEASON} — http://localhost:{PORT}")
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
