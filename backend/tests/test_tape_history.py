"""Deterministic SIP history fixtures. Never contact any market or account service."""
import tempfile
import unittest
from datetime import date, datetime
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi import BackgroundTasks, FastAPI, HTTPException
from fastapi.testclient import TestClient

from app.services import tape_history as h
from app.services.tape_warnings import TapeStream, NS

DAY = date(2026, 1, 5)
START = int(datetime(2026, 1, 5, 10, tzinfo=h.ET).timestamp())


def event(at, offset, **fields):
    return at*NS+offset, dict(t=h._iso(at)[:-1]+f".{offset:09d}Z", **fields)


class HistoryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        db = patch.object(h, "DB", Path(temp.name)/"data"/"test.sqlite3")
        db.start()
        self.addCleanup(db.stop)

    def test_replay_matches_live_handles_boundaries_gaps_duplicates_and_same_time_quotes(self):
        quotes, trades = [], []
        for j in range(7):
            at = START + j*15
            lo = 10 + max(0, j-4)*.2
            size = [50,50,50,50,600,12000,10000][j]
            for i in range(60):
                px = lo if i == 0 or j < 4 else lo+.1
                quotes.append(event(at, i*2, T="q", bp=px-.01, ap=px))
                trades.append(event(at, i*2+1, T="t", p=px, s=size, x="B", i=i))
            trades.append(trades[-1])
            trades.append(event(at, 120, T="t", p=1, s=900000, c=["Z"]))
        quotes.append(event(START+60,119,T="q",bp=3,ap=4))
        quotes.sort(key=lambda t:t[0])
        trades.append(event(START+75,5,T="t",p=10.3,s=12000))
        trades.sort(key=lambda t:t[0])
        live = TapeStream(START-1)
        expected = []
        for start in range(START, START+90, 15):
            for ts, row in reversed(trades+quotes):
                if start*NS <= ts < (start+15)*NS:
                    live.push(row)
            snap = live.finish(start+16)
            if snap["warning"]:
                expected.append(dict(end=snap["end"], level=snap["warning"]))
        self.assertEqual(expected, [dict(end=START+75,level="early"), dict(end=START+90,level="strong")])
        self.assertEqual(h._replay(trades, quotes, START, START+90),expected)
        self.assertEqual(h._replay(trades, quotes, START, START+75),expected[:1])
        self.assertEqual(h._replay([pair for pair in trades if pair[0] >= (START+15)*NS], quotes, START, START+75),[])

    def test_pagination_and_strict_end_time(self):
        calls = []
        def respond(request):
            self.assertEqual(request.method, "GET")
            self.assertEqual(request.url.path, "/v2/stocks/AAA/trades")
            self.assertEqual(request.url.params["feed"], "sip")
            calls.append(request.url.params.get("page_token"))
            row = event(START if len(calls)==1 else START+15, 0, s=1,p=1)[1]
            return httpx.Response(200,json=dict(symbol="AAA",trades=[row],
                next_page_token="page2" if len(calls)==1 else None))
        with httpx.Client(base_url="https://test.invalid",transport=httpx.MockTransport(respond)) as client:
            result = list(h._events(client, "AAA", "trades", START, START+15, lambda:None))
        self.assertEqual(calls,[None,"page2"])
        self.assertEqual(len(result),1)
        self.assertEqual(result[0][1]["T"],"t")

    def test_incomplete_pagination_fails_closed(self):
        def respond(request):
            return httpx.Response(200,json=dict(symbol="AAA",quotes=[],next_page_token="again"))
        with httpx.Client(base_url="https://test.invalid",transport=httpx.MockTransport(respond)) as client:
            with self.assertRaises(ValueError):
                list(h._events(client, "AAA", "quotes", START, START+15, lambda:None))

    def test_cache_only_get_single_job_and_no_partial_overwrite(self):
        bg = BackgroundTasks()
        marks = [dict(end=START-120,level="early")]
        with patch.object(h.time,"time",return_value=START), patch.object(h,"_download",return_value=marks) as download:
            self.assertEqual(h.tape_history("aaa")["days"], [])
            self.assertFalse(h.DB.exists())
            self.assertEqual(h.load_tape_history("aaa",bg,DAY)["days"][0]["state"],"loading")
            h.load_tape_history("AAA",bg,DAY)
            self.assertEqual(len(bg.tasks),1)
            with self.assertRaises(HTTPException) as busy:
                h.load_tape_history("BBB",bg,DAY)
            self.assertEqual(busy.exception.status_code,429)
            task=bg.tasks[0]
            task.func(*task.args)
            snap=h.tape_history("AAA")["days"][0]
            self.assertEqual(snap["state"],"ready")
            self.assertEqual(snap["marks"],marks)
            self.assertEqual(snap["through"],START-15)
            self.assertEqual(h.tape_history("BBB")["days"],[])
            download.assert_called_once()
        with patch.object(h.time,"time",return_value=START+60), patch.object(h,"_download",side_effect=ValueError("private")):
            h.load_tape_history("AAA",bg,DAY)
            task=bg.tasks[-1]
            task.func(*task.args)
            result=h.tape_history("AAA")["days"][0]
            self.assertEqual(result["state"],"failed")
            self.assertEqual(result["marks"],marks)
            self.assertNotIn("private",str(result))

    def test_only_completed_sessions_and_valid_symbols(self):
        self.assertEqual(h._bounds(None,START)[2], START-15)
        key,begin,end=h._bounds(DAY,START+86400)
        self.assertEqual(end-begin,16*3600)
        self.assertEqual(datetime.fromtimestamp(begin,h.ET).hour,4)
        self.assertEqual(datetime.fromtimestamp(end,h.ET).hour,20)
        for day in [date(2026,1,6),date(2026,1,4)]:
            with self.assertRaises(HTTPException):
                h._bounds(day,START)
        for raw in ["a/b", "A B", "", "x?"]:
            with self.assertRaises(HTTPException):
                h.tape_history(raw)

    def test_older_loaded_dates_and_explicit_day_cache_have_no_five_day_cap(self):
        earlier = date(2025,12,1)
        key, begin, end = h._bounds(earlier, START)
        self.assertEqual(key, earlier.isoformat())
        self.assertEqual(end-begin,16*3600)
        with h.closing(h._open()) as db, db:
            for i in range(1,9):
                db.execute("INSERT INTO tape_days(symbol,day,updated,state,through) VALUES(?,?,?,?,?)",
                           ("AAA",f"2025-12-{i:02}",START,"ready",START))
            self.assertEqual(len(h._state(db,"AAA",START)["days"]),8)
            self.assertEqual(h._state(db,"AAA",START,"2025-12-01")["days"][0]["day"],"2025-12-01")

    def test_api_round_trip_and_completed_day_reuse(self):
        app=FastAPI()
        app.include_router(h.router)
        with TestClient(app) as client, patch.object(h.time,"time",return_value=START+86400), patch.object(h,"_download",return_value=[]) as fetch:
            url="/tape-history?symbol=AAA&day=2026-01-05"
            self.assertEqual(client.get(url).json()["days"],[])
            fetch.assert_not_called()
            self.assertEqual(client.post(url).json()["days"][0]["state"],"loading")
            self.assertEqual(client.get(url).json()["days"][0]["state"],"ready")
            self.assertEqual(client.post(url).json()["days"][0]["state"],"ready")
            fetch.assert_called_once()
