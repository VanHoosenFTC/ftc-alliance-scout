"""Tests for server.py. Run: python3 -m unittest discover -s tests"""

import io
import json
import os
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from datetime import date
from http.server import ThreadingHTTPServer
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import server  # noqa: E402

TODAY = date(2026, 12, 18)


def match(red, blue, red_score, blue_score, level="QUALIFICATION", posted=True, description=None,
          match_number=None):
    teams = [{"teamNumber": t, "station": f"Red{i + 1}"} for i, t in enumerate(red)]
    teams += [{"teamNumber": t, "station": f"Blue{i + 1}"} for i, t in enumerate(blue)]
    return {
        "tournamentLevel": level,
        "description": description,
        "matchNumber": match_number,
        "scoreRedFinal": red_score,
        "scoreBlueFinal": blue_score,
        "postResultTime": "2026-11-01T10:00:00" if posted else None,
        "actualStartTime": None,
        "teams": teams,
    }


class FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()


class Credentials(unittest.TestCase):
    """Base class: sets credentials and clears the cache around each test."""

    def setUp(self):
        patcher = mock.patch.multiple(server, USERNAME="user", TOKEN="key")
        patcher.start()
        self.addCleanup(patcher.stop)
        server._cache.clear()
        self.addCleanup(server._cache.clear)
        server._team_lists.clear()
        self.addCleanup(server._team_lists.clear)


# ---------------------------------------------------------------- load_env


class LoadEnvTests(unittest.TestCase):
    def test_missing_file_is_ignored(self):
        server.load_env("/nonexistent/.env")  # no exception

    def test_parses_values_and_skips_comments(self):
        with tempfile.NamedTemporaryFile("w", suffix=".env", delete=False) as f:
            f.write('# comment\n\nNOEQUALS\nFTC_T_A=plain\nFTC_T_B="quoted"\nFTC_T_C=\'single\'\n'
                    "FTC_T_KEEP=fromfile\n")
        self.addCleanup(os.unlink, f.name)
        with mock.patch.dict(os.environ, {"FTC_T_KEEP": "already-set"}):
            server.load_env(f.name)
            self.assertEqual(os.environ["FTC_T_A"], "plain")
            self.assertEqual(os.environ["FTC_T_B"], "quoted")
            self.assertEqual(os.environ["FTC_T_C"], "single")
            self.assertEqual(os.environ["FTC_T_KEEP"], "already-set")  # env wins over file
            self.assertNotIn("NOEQUALS", os.environ)
        for k in ("FTC_T_A", "FTC_T_B", "FTC_T_C"):
            os.environ.pop(k, None)


# ---------------------------------------------------------------- ftc_get


class FtcGetTests(Credentials):
    def test_requires_credentials(self):
        with mock.patch.multiple(server, USERNAME="", TOKEN=""):
            with self.assertRaises(server.ApiError) as cm:
                server.ftc_get("2026/teams")
        self.assertEqual(cm.exception.status, 503)

    def test_sends_basic_auth_builds_query_and_caches(self):
        body = json.dumps({"teams": [1]}).encode()
        with mock.patch.object(server.urllib.request, "urlopen",
                               return_value=FakeResponse(body)) as urlopen:
            first = server.ftc_get("/2026/teams", {"teamNumber": 25819, "page": None})
            second = server.ftc_get("/2026/teams", {"teamNumber": 25819, "page": None})
        self.assertEqual(first, {"teams": [1]})
        self.assertIs(first, second)
        urlopen.assert_called_once()
        req = urlopen.call_args.args[0]
        self.assertEqual(req.full_url, f"{server.API_BASE}/2026/teams?teamNumber=25819")
        self.assertEqual(req.get_header("Authorization"), "Basic dXNlcjprZXk=")  # user:key

    def test_expired_cache_refetches(self):
        responses = [FakeResponse(b'{"n": 1}'), FakeResponse(b'{"n": 2}')]
        with mock.patch.object(server.urllib.request, "urlopen", side_effect=responses), \
                mock.patch.object(server, "CACHE_TTL", 0):
            self.assertEqual(server.ftc_get("2026/events")["n"], 1)
            self.assertEqual(server.ftc_get("2026/events")["n"], 2)

    def test_empty_body_is_empty_dict(self):
        with mock.patch.object(server.urllib.request, "urlopen", return_value=FakeResponse(b"  ")):
            self.assertEqual(server.ftc_get("2026/events"), {})

    def http_error(self, code):
        return urllib.error.HTTPError("u", code, "msg", {}, io.BytesIO(b"details here"))

    def test_401_names_credentials(self):
        with mock.patch.object(server.urllib.request, "urlopen", side_effect=self.http_error(401)):
            with self.assertRaises(server.ApiError) as cm:
                server.ftc_get("2026/events")
        self.assertEqual(cm.exception.status, 401)
        self.assertIn("credentials", cm.exception.message)

    def test_other_http_error_passes_status_and_detail(self):
        with mock.patch.object(server.urllib.request, "urlopen", side_effect=self.http_error(500)):
            with self.assertRaises(server.ApiError) as cm:
                server.ftc_get("2026/events")
        self.assertEqual(cm.exception.status, 500)
        self.assertIn("details here", cm.exception.message)

    def test_network_error_is_502(self):
        with mock.patch.object(server.urllib.request, "urlopen",
                               side_effect=urllib.error.URLError("no route")):
            with self.assertRaises(server.ApiError) as cm:
                server.ftc_get("2026/events")
        self.assertEqual(cm.exception.status, 502)
        self.assertIn("no route", cm.exception.message)


# ---------------------------------------------------------------- analytics


class SolveLinearTests(unittest.TestCase):
    def test_solves_with_pivoting(self):
        # first pivot is 0, forcing a row swap
        x = server.solve_linear([[0, 1], [2, 1]], [3, 5])
        self.assertAlmostEqual(x[0], 1.0)
        self.assertAlmostEqual(x[1], 3.0)

    def test_singular_column_gives_zero(self):
        x = server.solve_linear([[1, 0], [0, 0]], [4, 0])
        self.assertEqual(x, [4.0, 0.0])


class ComputeOprTests(unittest.TestCase):
    def test_empty(self):
        self.assertEqual(server.compute_opr([]), {})

    def test_recovers_exact_contributions(self):
        true = {1: 10, 2: 20, 3: 30, 4: 40}
        pairs = [(1, 2), (3, 4), (1, 3), (2, 4), (1, 4), (2, 3)]
        alliances = [(list(p), sum(true[t] for t in p)) for p in pairs]
        opr = server.compute_opr(alliances)
        for team, value in true.items():
            self.assertAlmostEqual(opr[team], value, places=3)


class MatchHelperTests(unittest.TestCase):
    def test_alliance_teams_skips_missing_numbers_and_stations(self):
        m = {"teams": [{"teamNumber": 1, "station": "Red1"}, {"teamNumber": None, "station": "Red2"},
                       {"teamNumber": 3, "station": None}, {"teamNumber": 4, "station": "blue1"}]}
        self.assertEqual(server.alliance_teams(m, "red"), [1])
        self.assertEqual(server.alliance_teams(m, "blue"), [4])
        self.assertEqual(server.alliance_teams({}, "red"), [])

    def test_is_scored(self):
        self.assertTrue(server.is_scored(match([1], [2], 5, 3)))
        self.assertFalse(server.is_scored(match([1], [2], 5, 3, posted=False)))
        self.assertFalse(server.is_scored(match([1], [2], None, 3)))
        started = match([1], [2], 5, 3, posted=False)
        started["actualStartTime"] = "2026-11-01T09:00:00"
        self.assertTrue(server.is_scored(started))

    def test_parse_date(self):
        self.assertEqual(server.parse_date("2026-11-01T00:00:00"), date(2026, 11, 1))
        self.assertEqual(server.parse_date("2026-11-01T00:00:00Z"), date(2026, 11, 1))
        self.assertIsNone(server.parse_date(None))
        self.assertIsNone(server.parse_date("not a date"))

    def test_event_status(self):
        def ev(start, end=None):
            return {"dateStart": start, "dateEnd": end}
        self.assertEqual(server.event_status(ev("2027-01-10T00:00:00"), TODAY), "upcoming")
        self.assertEqual(server.event_status(ev("2026-11-01T00:00:00", "2026-11-02T00:00:00"), TODAY), "completed")
        self.assertEqual(server.event_status(ev("2026-12-17T00:00:00", "2026-12-19T00:00:00"), TODAY), "live")
        self.assertEqual(server.event_status(ev("2026-11-01T00:00:00"), TODAY), "completed")  # no end date
        self.assertEqual(server.event_status(ev(None), TODAY), "live")


# ---------------------------------------------------------------- summaries


EVENT_PAST = {"code": "USMIQ1", "name": "Past Qualifier", "typeName": "Qualifier",
              "dateStart": "2026-11-01T00:00:00", "dateEnd": "2026-11-01T00:00:00",
              "venue": "Gym", "city": "Rochester", "stateprov": "MI", "country": "USA"}
EVENT_FUTURE = {"code": "USMIQ9", "name": "Future Qualifier", "remote": False,
                "dateStart": "2027-01-10T00:00:00", "dateEnd": "2027-01-10T00:00:00"}

MATCHES = [
    match([1, 2], [3, 4], 100, 50, description="Qualification 1"),  # team 1 wins
    match([3, 1], [2, 4], 40, 90, match_number=2),         # team 1 loses
    match([1, 4], [2, 3], 70, 70),                         # tie
    match([2, 3], [1, 4], 60, 80),                         # team 1 wins on blue
    match([2, 4], [3, 5], 55, 45),                         # team 1 not playing
    match([1, 2], [3, 4], 120, 30, level="PLAYOFF", match_number=1),  # counts for record, not OPR
    match([1, 2], [3, 4], None, None, posted=False),       # unplayed: ignored
    match([], [], 0, 0),                                   # empty alliances: no equations
]


def fake_api(rankings=None, rankings_error=None, teams=None, events=None, matches=None):
    def fake(path, params=None):
        if path.endswith("/teams"):
            return {"teams": teams if teams is not None else [{"teamNumber": 1, "nameShort": "Bots"}]}
        if path.endswith("/events"):
            return {"events": events if events is not None else [EVENT_FUTURE, EVENT_PAST]}
        if "/matches/" in path:
            return {"matches": matches if matches is not None else MATCHES}
        if "/rankings/" in path:
            if rankings_error:
                raise rankings_error
            return {"rankings": rankings if rankings is not None else
                    [{"teamNumber": 1, "rank": 2, "wins": 2, "losses": 1, "ties": 1},
                     {"teamNumber": 2, "rank": 1}, {"teamNumber": 3}, {"teamNumber": 4}, {"teamNumber": 5}]}
        raise AssertionError(f"unexpected path {path}")
    return fake


class EventSummaryTests(unittest.TestCase):
    def test_upcoming_event_has_no_stats_and_skips_api(self):
        with mock.patch.object(server, "ftc_get", side_effect=AssertionError("no calls")):
            s = server.event_summary(2026, EVENT_FUTURE, 1, TODAY)
        self.assertEqual(s["status"], "upcoming")
        self.assertIsNone(s["record"])
        self.assertIsNone(s["opr"])
        self.assertEqual(s["matches"], [])

    def test_completed_event_record_rank_and_opr(self):
        with mock.patch.object(server, "ftc_get", side_effect=fake_api()):
            s = server.event_summary(2026, EVENT_PAST, 1, TODAY)
        self.assertEqual(s["status"], "completed")
        self.assertEqual(s["record"], {"wins": 3, "losses": 1, "ties": 1})
        self.assertEqual(s["matchesPlayed"], 5)
        self.assertEqual(s["rank"], 2)
        self.assertEqual(s["qualRecord"], {"wins": 2, "losses": 1, "ties": 1})
        self.assertEqual(s["teamCount"], 5)
        self.assertIsNotNone(s["opr"])
        self.assertTrue(1 <= s["oprRank"] <= 5)
        self.assertEqual(s["city"], "Rochester")

    def test_team_without_matches_or_ranking(self):
        with mock.patch.object(server, "ftc_get", side_effect=fake_api()):
            s = server.event_summary(2026, EVENT_PAST, 999, TODAY)
        self.assertEqual(s["record"], {"wins": 0, "losses": 0, "ties": 0})
        self.assertIsNone(s["opr"])
        self.assertIsNone(s["oprRank"])
        self.assertIsNone(s["rank"])
        self.assertEqual(s["teamCount"], 5)  # from rankings

    def test_empty_rankings_keep_opr_team_count(self):
        with mock.patch.object(server, "ftc_get", side_effect=fake_api(rankings=[])):
            s = server.event_summary(2026, EVENT_PAST, 1, TODAY)
        self.assertEqual(s["teamCount"], 5)  # teams seen in qualification matches
        self.assertIsNone(s["rank"])

    def test_rankings_error_is_tolerated(self):
        err = server.ApiError(500, "boom")
        with mock.patch.object(server, "ftc_get", side_effect=fake_api(rankings_error=err)):
            s = server.event_summary(2026, EVENT_PAST, 1, TODAY)
        self.assertIsNone(s["rank"])
        self.assertIsNotNone(s["opr"])

    def test_completed_event_lists_team_matches(self):
        fake = mock.Mock(side_effect=fake_api())
        with mock.patch.object(server, "ftc_get", fake):
            s = server.event_summary(2026, EVENT_PAST, 1, TODAY)
        self.assertEqual(sum("/matches/" in c.args[0] for c in fake.call_args_list), 1)
        ms = s["matches"]
        self.assertEqual(len(ms), 5)  # unscored and team-less matches left out
        self.assertEqual(ms[0], {"name": "Qualification 1", "level": "Qual", "alliance": "red",
                                 "partners": [2], "opponents": [3, 4], "redScore": 100,
                                 "blueScore": 50, "result": "W"})
        self.assertEqual(ms[1]["result"], "L")
        self.assertEqual(ms[1]["partners"], [3])
        self.assertEqual(ms[1]["name"], "Match 2")
        self.assertEqual((ms[2]["result"], ms[2]["redScore"], ms[2]["blueScore"]), ("T", 70, 70))
        self.assertEqual(ms[3]["alliance"], "blue")
        self.assertEqual(ms[3]["partners"], [4])
        self.assertEqual(ms[3]["opponents"], [2, 3])
        self.assertEqual(ms[3]["result"], "W")
        self.assertEqual(ms[4]["level"], "Playoff")
        self.assertEqual(ms[4]["name"], "Match 1")
        counts = {"wins": 0, "losses": 0, "ties": 0}
        for m in ms:
            counts[{"W": "wins", "L": "losses", "T": "ties"}[m["result"]]] += 1
        self.assertEqual(counts, s["record"])

    def test_matches_list_quals_before_playoffs_in_api_order(self):
        matches = [
            match([1, 2], [3, 4], 90, 10, level="PLAYOFF", match_number=1),
            match([1, 2], [3, 4], 10, 90, level="QUAL", match_number=7),
            match([1, 2], [3, 4], 50, 60, level="PLAYOFF", match_number=2),
            match([1, 2], [3, 4], 30, 20, match_number=8),
        ]
        with mock.patch.object(server, "ftc_get", side_effect=fake_api(matches=matches)):
            s = server.event_summary(2026, EVENT_PAST, 1, TODAY)
        self.assertEqual([(m["level"], m["name"]) for m in s["matches"]],
                         [("Qual", "Match 7"), ("Qual", "Match 8"),
                          ("Playoff", "Match 1"), ("Playoff", "Match 2")])


class TeamTests(unittest.TestCase):
    def test_team_info_not_registered(self):
        with mock.patch.object(server, "ftc_get", side_effect=fake_api(teams=[])):
            with self.assertRaises(server.ApiError) as cm:
                server.team_info(2026, 42)
        self.assertEqual(cm.exception.status, 404)

    def test_team_summary_sorts_events_and_totals(self):
        with mock.patch.object(server, "ftc_get", side_effect=fake_api()), \
                mock.patch.object(server, "date", mock.Mock(today=mock.Mock(return_value=TODAY))):
            s = server.team_summary(2026, 1)
        self.assertEqual(s["team"]["number"], 1)
        self.assertEqual(s["team"]["name"], "Bots")
        self.assertEqual([e["code"] for e in s["events"]], ["USMIQ1", "USMIQ9"])
        st = s["stats"]
        self.assertEqual(st["record"], {"wins": 3, "losses": 1, "ties": 1})
        self.assertEqual(st["eventsPlayed"], 1)
        self.assertEqual(st["eventsUpcoming"], 1)
        self.assertEqual(st["bestOpr"], s["events"][0]["opr"])
        self.assertEqual(st["latestOpr"], st["bestOpr"])

    def test_team_summary_without_events(self):
        with mock.patch.object(server, "ftc_get", side_effect=fake_api(events=[])):
            s = server.team_summary(2026, 1)
        self.assertEqual(s["events"], [])
        self.assertIsNone(s["stats"]["bestOpr"])
        self.assertIsNone(s["stats"]["avgOpr"])


# ---------------------------------------------------------------- team search


def team(number, short=None, full=None, **extra):
    return {"teamNumber": number, "nameShort": short, "nameFull": full, "city": "Troy",
            "stateProv": "MI", "country": "USA", "schoolName": "Secret High", **extra}


def paged_teams(pages, page_total=None):
    """Fake ftc_get serving `pages` (a list of team lists) as the teams endpoint."""
    def fake(path, params=None):
        assert path.endswith("/teams"), path
        n = params["page"]
        data = {"teams": pages[n - 1] if n <= len(pages) else [], "pageCurrent": n}
        if page_total is not None:
            data["pageTotal"] = page_total
        return data
    return mock.Mock(side_effect=fake)


class TeamListTests(Credentials):
    def test_merges_every_page(self):
        fake = paged_teams([[team(1)], [team(2), team(3)], [team(4)]], page_total=3)
        with mock.patch.object(server, "ftc_get", fake):
            teams = server.team_list(2026)
        self.assertEqual([t["teamNumber"] for t in teams], [1, 2, 3, 4])
        self.assertEqual([c.args for c in fake.call_args_list],
                         [("2026/teams", {"page": 1}), ("2026/teams", {"page": 2}),
                          ("2026/teams", {"page": 3})])

    def test_missing_page_total_is_one_page(self):
        fake = paged_teams([[team(1)], [team(2)]])
        with mock.patch.object(server, "ftc_get", fake):
            self.assertEqual(len(server.team_list(2026)), 1)
        fake.assert_called_once()

    def test_stops_on_empty_page(self):
        fake = paged_teams([[team(1)], [], [team(3)]], page_total=3)
        with mock.patch.object(server, "ftc_get", fake):
            self.assertEqual([t["teamNumber"] for t in server.team_list(2026)], [1])
        self.assertEqual(fake.call_count, 2)

    def test_cached_within_ttl(self):
        fake = paged_teams([[team(1)], [team(2)]], page_total=2)
        with mock.patch.object(server, "ftc_get", fake):
            first = server.team_list(2026)
            self.assertIs(server.team_list(2026), first)
            server.search_teams(2026, "12")
        self.assertEqual(fake.call_count, 2)

    def test_reloaded_after_ttl(self):
        fake = paged_teams([[team(1)]], page_total=1)
        clock = [1000]
        with mock.patch.object(server, "ftc_get", fake), \
                mock.patch.object(server.time, "time", side_effect=lambda: clock[0]):
            server.team_list(2026)
            clock[0] += 3599
            server.team_list(2026)
            self.assertEqual(fake.call_count, 1)
            clock[0] += 1
            server.team_list(2026)
        self.assertEqual(fake.call_count, 2)

    def test_concurrent_cold_loads_walk_pages_once(self):
        ok = paged_teams([[team(1)], [team(2)]], page_total=2)
        started, release = threading.Event(), threading.Event()

        def slow(path, params=None):
            if params["page"] == 1:
                started.set()
                release.wait(5)
            return ok(path, params)
        results = []
        with mock.patch.object(server, "ftc_get", side_effect=slow):
            first = threading.Thread(target=lambda: results.append(server.search_teams(2026, "team 1")))
            first.start()
            self.assertTrue(started.wait(5))
            second = threading.Thread(target=lambda: results.append(server.team_list(2026)))
            second.start()
            time.sleep(0.1)  # let the second search miss the cache and queue on the load lock
            release.set()
            first.join(5)
            second.join(5)
        self.assertEqual([c.args[1] for c in ok.call_args_list], [{"page": 1}, {"page": 2}])
        self.assertEqual(len(results), 2)

    def test_failed_page_is_not_cached(self):
        ok = paged_teams([[team(1)], [team(2)]], page_total=2)
        calls = []

        def flaky(path, params=None):
            calls.append(params["page"])
            if len(calls) == 2:
                raise server.ApiError(500, "boom")
            return ok(path, params)
        with mock.patch.object(server, "ftc_get", side_effect=flaky):
            with self.assertRaises(server.ApiError) as cm:
                server.team_list(2026)
            self.assertEqual(cm.exception.status, 500)
            self.assertEqual(server._team_lists, {})
            self.assertEqual(len(server.team_list(2026)), 2)
        self.assertEqual(calls, [1, 2, 1, 2])


class SearchTeamsTests(Credentials):
    TEAMS = [
        team(25819, "Buzz Bots", "Troy High Buzz Bots"),
        team(2581, "Robo Hive"),
        team(258, None, "Full Name Only"),
        team(12580, "Gear Heads", "Rochester ROBOTICS Club"),
        team(3258, "Other"),
    ]

    def search(self, query, teams=None):
        with mock.patch.object(server, "team_list", return_value=teams or self.TEAMS) as tl:
            return server.search_teams(2026, query), tl

    def test_number_prefix(self):
        results, _ = self.search("2581")
        self.assertEqual([r["number"] for r in results], [2581, 25819])

    def test_exact_number_first(self):
        results, _ = self.search("258")
        self.assertEqual([r["number"] for r in results], [258, 2581, 25819])
        results, _ = self.search(" 25819 ")
        self.assertEqual([r["number"] for r in results], [25819])

    def test_name_match_is_case_insensitive_on_both_names(self):
        results, _ = self.search("ROBO")
        self.assertEqual([r["number"] for r in results], [2581, 12580])  # nameShort, nameFull
        results, _ = self.search("troy high")
        self.assertEqual([r["number"] for r in results], [25819])
        results, _ = self.search("full name")
        self.assertEqual([r["number"] for r in results], [258])

    def test_result_keys_and_name_fallback(self):
        results, _ = self.search("full name")
        self.assertEqual(results, [{"number": 258, "name": "Full Name Only", "city": "Troy",
                                    "stateProv": "MI", "country": "USA"}])
        results, _ = self.search("buzz")
        self.assertEqual(results[0]["name"], "Buzz Bots")
        results, _ = self.search("99", teams=[{"teamNumber": 99}])
        self.assertEqual(results, [{"number": 99, "name": None, "city": None,
                                    "stateProv": None, "country": None}])

    def test_capped_at_limit_in_number_order(self):
        teams = [team(n, f"Team {n}") for n in range(140, 100, -1)]  # API order is descending
        results, _ = self.search("team", teams)
        self.assertEqual(len(results), server.TEAM_SEARCH_LIMIT)
        self.assertEqual([r["number"] for r in results], list(range(101, 111)))

    def test_short_and_long_queries_skip_api(self):
        with mock.patch.object(server, "ftc_get", side_effect=AssertionError("no calls")):
            for q in ("", "   ", "a", " 2 ", "x" * 51):
                self.assertEqual(server.search_teams(2026, q), [])
        results, _ = self.search("x" * 50)
        self.assertEqual(results, [])


# ---------------------------------------------------------------- HTTP


class HandlerTests(Credentials):
    @classmethod
    def setUpClass(cls):
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        cls.base = f"http://127.0.0.1:{cls.httpd.server_address[1]}"
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def setUp(self):
        super().setUp()
        quiet = mock.patch.object(server.sys, "stderr", io.StringIO())
        quiet.start()
        self.addCleanup(quiet.stop)

    def get(self, path):
        try:
            with urllib.request.urlopen(self.base + path) as r:
                return r.status, r.headers.get("Content-Type"), r.read().decode()
        except urllib.error.HTTPError as e:
            return e.code, e.headers.get("Content-Type"), e.read().decode()

    def test_config(self):
        status, ctype, body = self.get("/api/config")
        self.assertEqual(status, 200)
        self.assertEqual(ctype, "application/json")
        self.assertEqual(json.loads(body), {"season": server.SEASON, "configured": True})

    def test_team_and_summary(self):
        with mock.patch.object(server, "ftc_get", side_effect=fake_api()):
            status, _, body = self.get("/api/team/1?season=2025")
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(body)["nameShort"], "Bots")
            status, _, body = self.get("/api/team/1/summary")
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(body)["team"]["number"], 1)

    def test_api_error_status_passes_through(self):
        with mock.patch.object(server, "ftc_get", side_effect=fake_api(teams=[])):
            status, _, body = self.get("/api/team/42")
        self.assertEqual(status, 404)
        self.assertIn("not registered", json.loads(body)["error"])

    def test_unexpected_error_is_500(self):
        with mock.patch.object(server, "ftc_get", side_effect=RuntimeError("kaboom")):
            status, _, body = self.get("/api/team/1")
        self.assertEqual(status, 500)
        self.assertIn("kaboom", json.loads(body)["error"])

    def test_unknown_api_route_is_404(self):
        status, _, body = self.get("/api/nope")
        self.assertEqual(status, 404)
        self.assertEqual(json.loads(body)["error"], "Not found")

    def test_static_file_and_spa_fallback(self):
        status, _, body = self.get("/app.js")
        self.assertEqual(status, 200)
        self.assertIn("STORAGE_KEY", body)
        status, ctype, body = self.get("/some/client/route")
        self.assertEqual(status, 200)
        self.assertIn("text/html", ctype)
        self.assertIn("<!DOCTYPE html>", body)

    def test_team_search(self):
        fake = paged_teams([[team(25819, "Buzz Bots"), team(2581, "Hive")]], page_total=1)
        with mock.patch.object(server, "ftc_get", fake):
            status, ctype, body = self.get("/api/teams/search?q=258&season=2019")
        self.assertEqual(status, 200)
        self.assertEqual(ctype, "application/json")
        self.assertEqual([t["number"] for t in json.loads(body)["teams"]], [2581, 25819])
        self.assertNotIn("Secret High", body)
        self.assertEqual(fake.call_args.args, (f"{server.SEASON}/teams", {"page": 1}))

    def test_team_search_without_query(self):
        with mock.patch.object(server, "ftc_get", side_effect=AssertionError("no calls")):
            for path in ("/api/teams/search", "/api/teams/search?q=", "/api/teams/search?q=a"):
                status, _, body = self.get(path)
                self.assertEqual(status, 200)
                self.assertEqual(json.loads(body), {"teams": []})

    def test_team_search_without_credentials_is_503(self):
        with mock.patch.multiple(server, USERNAME="", TOKEN=""):
            status, _, body = self.get("/api/teams/search?q=258")
        self.assertEqual(status, 503)
        self.assertIn("credentials", json.loads(body)["error"])
        self.assertNotIn("dXNlcjprZXk", body)  # base64 of user:key

    def test_team_search_api_error_passes_through(self):
        with mock.patch.object(server, "ftc_get", side_effect=server.ApiError(429, "slow down")):
            status, _, body = self.get("/api/teams/search?q=258")
        self.assertEqual(status, 429)
        self.assertEqual(json.loads(body), {"error": "slow down"})

    def test_index_uses_team_picker(self):
        _, _, body = self.get("/")
        self.assertRegex(body, r'<input id="team-input" type="text"')
        _, _, js = self.get("/app.js")
        self.assertIn("attachTeamPicker", js)

    def test_index_has_ftc_api_footer(self):
        status, _, body = self.get("/")
        self.assertEqual(status, 200)
        self.assertEqual(body.count("<footer"), 1)
        self.assertIn('href="https://ftc-events.firstinspires.org/', body)
        self.assertIn('rel="noopener noreferrer"', body)
        self.assertLess(body.index("</main>"), body.index("<footer"))


class MainTests(unittest.TestCase):
    def test_main_warns_without_credentials_and_serves(self):
        fake_server = mock.Mock()
        with mock.patch.multiple(server, USERNAME="", TOKEN=""), \
                mock.patch.object(server, "ThreadingHTTPServer", return_value=fake_server) as cls, \
                mock.patch("builtins.print") as printed:
            server.main()
        cls.assert_called_once_with(("127.0.0.1", server.PORT), server.Handler)
        fake_server.serve_forever.assert_called_once()
        self.assertIn("WARNING", printed.call_args_list[0].args[0])

    def test_main_with_credentials_does_not_warn(self):
        with mock.patch.multiple(server, USERNAME="u", TOKEN="t"), \
                mock.patch.object(server, "ThreadingHTTPServer"), \
                mock.patch("builtins.print") as printed:
            server.main()
        self.assertEqual(printed.call_count, 1)


if __name__ == "__main__":
    unittest.main()
