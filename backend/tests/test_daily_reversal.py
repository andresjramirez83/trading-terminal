import math
import tempfile
import unittest
from pathlib import Path
from datetime import datetime, timedelta

from app.services import daily_reversal as dr
from app.services.alpaca_market_service import AlpacaMarketService


def bars(end, flip=False):
    rows = []
    for i in range(60):
        v = 1 if i == 8 else .9 if i == 59 else 2 + math.sin(i/3)*.4
        o,h,l,c = v+.1,v+.5,v,v+.3
        if flip:
            o,h,l,c = 6-o,6-l,6-h,6-c
        stamp = end-timedelta(days=59-i,hours=16)
        rows.append(dict(time=int(stamp.timestamp()*1000),open=o,high=h,low=l,close=c,volume=10))
    return rows


class MockMarket:
    feed = "test"
    _aggregate_daily = AlpacaMarketService._aggregate_daily
    def __init__(self, end):
        self.end = end

    async def get_ticker_universe(self, limit):
        return [dict(symbol="XYZ")]

    async def get_bulk_bars(self, symbols, **kwargs):
        return {s:bars(self.end) for s in symbols}


class Reversal(unittest.IsolatedAsyncioTestCase):
    end = datetime(2026,12,30,20,tzinfo=dr.ET)

    def test_closed_only(self):
        self.assertLess(dr.cutoff(self.end-timedelta(minutes=1)),self.end)
        self.assertEqual(dr.cutoff(self.end+timedelta(minutes=5)),self.end)
        rows = bars(self.end)
        future = dict(rows[-1],time=int(self.end.timestamp()*1000),low=.01)
        result = dr.evaluate(MockMarket(self.end), {"X":rows+[future], "Y":bars(self.end,True)},self.end)
        self.assertEqual(result["X"]["side"],"Long")
        self.assertEqual(result["Y"]["side"],"Short")
        self.assertEqual(result["X"]["extreme"],.9)
        for idea in result.values():
            self.assertEqual(len(idea["stops"]),3)
            self.assertEqual([t["id"] for t in idea["targets"]],[1,2,3,4,5])
            self.assertTrue(all(min(s["ratios"])>0 for s in idea["stops"]))

    def test_no_equal_or_failed_reclaim(self):
        rows = bars(self.end)
        self.assertFalse(dr.calculate({"E":rows[:-1]+[dict(rows[-1],low=1)],
                                       "F":rows[:-1]+[dict(rows[-1],close=1)]}))

    async def test_priority_without_csma(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            await dr.refresh(directory,MockMarket(self.end),self.end+timedelta(minutes=6))
            idea = dr.board(directory)["rows"][0]
            self.assertEqual(idea["symbol"],"XYZ")
            self.assertEqual(dr.board(directory,"XYZ")["day"],"2026-12-30")
            price = idea["targets"][2]["price"]
            state = dr.progress(idea,[dict(high=price,low=.9)])
            self.assertTrue(state["reached"][0])
            self.assertFalse(state["reached"][2])
            self.assertIn("tap",state["marks"][2])
            self.assertTrue(dr.progress(idea,[dict(high=price+.01,low=1.2)])["reached"][2])
            self.assertEqual(state["state"],"Swing breached")
            self.assertEqual(dr.progress(idea,[dict(high=price,low=.89)])["state"],"Invalidated")

    def test_freeze_and_follow_in_order(self):
        rows = bars(self.end)
        plan = dr.calculate({"X":rows})["X"]
        self.assertEqual(plan["targets"][1]["price"],rows[-1]["high"])
        self.assertEqual(plan["targets"][3]["price"],rows[-2]["high"])
        self.assertAlmostEqual(plan["targets"][4]["price"],sum(x["close"] for x in rows[-50:])/50,6)
        touch = dict(time=300000,low=1.21,high=1.5,close=1.49)
        reverse = dict(time=600000,low=.89,high=4,close=3)
        later = dict(time=900000,low=1.4,high=5,close=4)
        result = dr.progress(plan,[later,reverse,touch])
        self.assertEqual(result["state"],"Invalidated")
        self.assertEqual(result["confirmed"],600000)
        self.assertFalse(result["reached"][2])
        self.assertEqual(dr.progress(dict(plan,**result),[later]),{})
        self.assertEqual(dr.progress(plan,[later])["state"],"Completed")

    async def test_rollover_keeps_both_plans(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            await dr.refresh(directory,MockMarket(self.end),self.end+timedelta(minutes=6))
            first = dr.board(directory,"XYZ")
            tomorrow = self.end+timedelta(days=1)
            m = MockMarket(tomorrow)
            old = m.get_bulk_bars
            async def fetch(symbols, **kwargs):
                if kwargs["timeframe"]=="5Min":
                    return {"XYZ":[dict(time=int((tomorrow.timestamp()-3600)*1000),high=1.3,low=1.2,close=1.28)]}
                return await old(symbols,**kwargs)
            m.get_bulk_bars = fetch
            await dr.refresh(directory,m,tomorrow+timedelta(minutes=6))
            result=dr.board(directory,"XYZ")
            plans = {p["day"]:p for p in [result,*result["other"]]}
            self.assertEqual(len(plans),2)
            self.assertEqual(plans[first["day"]]["targets"],first["targets"])
            self.assertEqual(plans[first["day"]]["state"],"Body held")

    def test_tape_volume_and_rank(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory=Path(tmp)
            plans={s:dict(symbol=s,targets=[],state="Body held",day="2026-12-29",
                         side="Long",observed=1) for s in ("A","B","C")}
            for file,statement in [("scanner_story","CREATE TABLE events(symbol,observed,text,key)"),
                                   ("daily_tape","CREATE TABLE signals(symbol,at,warning)")]:
                with dr.closing(dr.sqlite3.connect(directory/(file+".sqlite3"))) as db, db:
                    db.execute(statement)
                    if file=="scanner_story":
                        db.execute("INSERT INTO events VALUES('B',?,'Expansion','expansion:1m')",(self.end.timestamp()-30,))
                    else:
                        db.execute("INSERT INTO signals VALUES('B',?,'strong')",(self.end.timestamp()-15,))
            dr.evidence(directory,plans,self.end)
            self.assertEqual(plans["B"]["tape"]["text"],"BUYERS+")
            self.assertEqual(plans["B"]["volume"]["text"],"Expansion")
            plans["C"]["confirmed"]=1
            dr.write(directory/"daily_reversals.json",dict(model=2,plans=plans,day="2026-12-29",scanned=3))
            queue=[dict(symbol="B",scanners=["first","second"])]
            self.assertEqual([p["symbol"] for p in dr.board(directory,queue=queue)["rows"]],["C","B","A"])

    def test_watch_outlives_primary_targets(self):
        plan = dict(side="Long", swing=1.45, entry=1.65, extreme=1.32,
                    targets=[dict(id=2, price=2.11)], squeeze=[dict(bottom=3.11, top=3.39)])
        plan.update(dr.progress(plan,[dict(time=300000,low=1.67,high=2.8,close=2.5)]))
        self.assertEqual(plan["state"], "Completed")
        self.assertFalse(dr.finished(plan))
        plan.update(dr.progress(plan,[dict(time=600000,low=3,high=3.39,close=3.2)]))
        self.assertEqual(plan["squeeze"][0]["entered"], 900000)
        self.assertFalse(dr.finished(plan))
        for close, reaction in [(3.2,"Rejected below"), (3.4,"Closed above")]:
            result = dr.progress(plan,[dict(time=900000,low=3,high=3.41,close=close)])
            self.assertEqual(result["squeeze"][0]["reaction"], reaction)
            self.assertTrue(dr.finished(result))
        expired = dr.progress(plan,[dict(time=900000,low=1.31,high=2,close=1.4)])
        self.assertTrue(dr.finished(expired))
        self.assertIn("expired",expired["squeeze"][0])
