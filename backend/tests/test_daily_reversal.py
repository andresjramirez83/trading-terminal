import math
import tempfile
import unittest
from pathlib import Path
from datetime import datetime, timedelta

from app.services import daily_reversal as dr
from app.services.alpaca_market_service import AlpacaMarketService


def bars(end, flip=False):
    rows = []
    for i in range(40):
        v = 1 if i == 8 else .9 if i == 39 else 2 + math.sin(i/3)*.4
        o,h,l,c = v+.1,v+.5,v,v+.3
        if flip:
            o,h,l,c = 6-o,6-l,6-h,6-c
        stamp = end-timedelta(days=39-i,hours=16)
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
            self.assertEqual(len(idea["targets"]),3)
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
            price = idea["targets"][1]["price"]
            state = dr.progress(idea,[dict(high=price,low=.9)])
            self.assertEqual(state["reached"],[True,False,False])
            self.assertEqual(state["state"],"Swing breached")
            self.assertEqual(dr.progress(idea,[dict(high=price,low=.89)])["state"],"Invalidated")
