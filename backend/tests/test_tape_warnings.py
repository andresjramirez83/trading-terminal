"""Offline market-data tests. Run from backend with python -m unittest discover -s tests -p test_tape_warnings.py."""
import asyncio
import json
import os
import unittest
from datetime import datetime, timezone
from unittest.mock import AsyncMock, patch

from app.services.tape_warnings import GRACE, NS, Interval, TapeGate, TapeStream, timestamp_ns

START = int(datetime(2026, 1, 5, 16, tzinfo=timezone.utc).timestamp())


def clock(seconds, nano=0):
    return datetime.fromtimestamp(seconds, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S") + f".{nano:09d}Z"


def base(i, high=10.01, volume=6000):
    return Interval(START + i*15, volume, 70, 3000, 2400, 500, 10, high, 10)


def surge(i=4, **changes):
    fields = dict(volume=40000, prints=70, ask=31000, bid=800,
                  largest_ask=7000, first=10, high=10.2, close=10.15)
    fields.update(changes)
    return Interval(START + i*15, **fields)


def spike(i=4, big=12000):
    return surge(i, volume=130000, prints=230, ask=96000, bid=5000,
                 largest_ask=big, first=10.2, high=10.5, close=10.5)


def ready():
    g = TapeGate()
    for i in range(4):
        assert g.finish(base(i))["state"] == "warming"
    return g


class TapeTests(unittest.TestCase):
    def test_first_minute_is_a_baseline_and_current_is_excluded(self):
        self.assertIsNone(TapeGate().finish(spike())["warning"])
        x = ready().finish(surge())
        self.assertEqual((x["warning"], x["end"], x["multiple"]), ("early", START+75, 6.67))
        self.assertEqual(ready().finish(spike())["warning"], "strong")
        self.assertEqual(ready().finish(spike(big=9999))["warning"], "early")

    def test_filters_weak_or_incomplete_pressure(self):
        for kwargs in (dict(prints=39),dict(ask=23000,bid=0),dict(bid=5000),
                       dict(close=10.01),dict(first=10.15),dict(ask=19500,bid=2000,volume=30000),
                       dict(volume=70000),dict(bid=31000,ask=800)):
            with self.subTest(kwargs=kwargs):
                self.assertIsNone(ready().finish(surge(**kwargs))["warning"])
        self.assertIsNone(ready().finish(surge(8))["warning"])
        g=ready()
        g.finish(Interval(START+60))
        self.assertEqual(g.finish(spike(5))["state"], "quiet")

    def test_cooldown_allows_upgrade_and_rearms(self):
        g=ready()
        self.assertEqual(g.finish(surge())["warning"],"early")
        for i in range(5,34):
            if i in (9,19,24,29):
                x=g.finish(surge(i) if i in (9,24) else spike(i))
                self.assertEqual(x["warning"],"strong" if i==19 else None)
            else:
                g.finish(base(i))
        for i in range(34,39):
            g.finish(base(i))
        self.assertEqual(g.finish(spike(39))["warning"],"strong")

    def test_no_overnight_or_open_baseline(self):
        g=TapeGate()
        opening=START-5400
        for i in range(-4,0):
            b=base(i)
            b.start=opening+i*15
            g.finish(b)
        s=spike()
        s.start=opening
        self.assertEqual(g.finish(s)["state"],"warming")

    def test_quote_order_nanoseconds_conditions_duplicates_and_staleness(self):
        self.assertEqual(timestamp_ns(clock(START, 123456789)), START*NS+123456789)
        stream=TapeStream(START-2)
        def trade(t, p, i, cond="@"):
            stream.push(dict(T="t",t=t,p=p,s=100,x="Q",i=i,c=[cond]))
        trade(clock(START-1),10,0)
        trade(clock(START,2),10.1,1)
        trade(clock(START,2),10.1,1)
        trade(clock(START,2),10,2,"I")
        trade(clock(START,3),10.1,3,"Z")
        trade(clock(START,4),10.15,4)
        trade(clock(START,5),10.25,5)
        trade(clock(START+1,3),10.2,6)
        trade(clock(START+3),10.2,7)
        stream.push(dict(T="q",bp=10.2,ap=10.2,t=clock(START+2,1)))
        stream.push(dict(T="q",bp=10.1,ap=10.2,t=clock(START,2)))
        stream.push(dict(T="q",bp=10,ap=10.1,t=clock(START,1)))
        stream.push(dict(T="t",t="invalid"))
        trade(clock(START+15),10.2,8)
        self.assertIsNone(stream.finish(START+15))
        x=stream.finish(START+15+GRACE)
        self.assertEqual((x["ask"],x["bid"],x["volume"]),(100,100,600))
        trade(clock(START+3),10.2,9)
        self.assertEqual(stream.finish(START+31)["volume"],100)

    def test_full_raw_stream_including_overlapping_windows(self):
        stream=TapeStream(START-8)
        for i in range(5):
            t=START+15*i
            stream.push(dict(T="q",bp=10,ap=10.15,t=clock(t)))
            for n in range(60):
                stream.push(dict(T="t",t=clock(t,n+10),s=600 if i==4 else 100,
                                 p=10.15 if i==4 and n>0 else 10,x="Q",i=n))
            result=stream.finish(t+16)
        self.assertEqual(result["warning"],"early")
        self.assertIsNone(stream.finish(t+16.5))
        self.assertIsNone(stream.finish(t+40))
        self.assertEqual(len(stream.gate.history),0)


class SocketTests(unittest.IsolatedAsyncioTestCase):
    async def test_single_feed_quotes_do_not_modify_bars_symbol_scoping_and_cleanup(self):
        with patch.dict(os.environ,APCA_API_KEY_ID_LIVE="fixture",APCA_API_SECRET_KEY_LIVE="fixture",
                        ALPACA_STOCK_FEED="sip"), patch("dotenv.load_dotenv"):
            from app.services import alpaca_ws as mod
            from app.services.live_bar_aggregator import LiveBarAggregator
            mgr=mod.AlpacaWSManager()
        client, other = AsyncMock(), AsyncMock()
        done=asyncio.Event()

        class Feed:
            send=AsyncMock()
            close=AsyncMock()
            async def __aiter__(self):
                yield json.dumps([dict(T="subscription",trades=["AAA"],quotes=["AAA"]),
                                  dict(T="q",S="AAA",bp=10,ap=10.1,t=clock(START)),
                                  dict(T="t",S="AAA",p=10,s=300,t=clock(START,1))])
                await done.wait()

        feed=Feed()
        mgr._ws=feed
        mgr._authenticated=mgr._connected=True
        mgr._desired_symbols={"AAA"}
        mgr._clients_by_key["AAA::1m"].add(client)
        mgr._clients_by_key["BBB::1m"].add(other)
        await mgr._send_subscribe(["AAA"])
        self.assertEqual(json.loads(feed.send.call_args.args[0])["quotes"],["AAA"])
        with patch.object(mod,"live_bar_aggregator",LiveBarAggregator()):
            listener=asyncio.create_task(mgr._listen_loop(feed))
            try:
                await asyncio.sleep(.02)
                self.assertEqual(client.send_text.await_count,1)
                self.assertEqual(json.loads(client.send_text.call_args.args[0])[0]["volume"],300)
                mgr._tapes["AAA"].finish=lambda t: {"end":START,"warning":"early"}
                await asyncio.sleep(.35)
                msg=json.loads(client.send_text.call_args.args[0])
                self.assertEqual((msg["type"],msg["symbol"]),("tape15","AAA"))
                other.send_text.assert_not_awaited()
                await mgr._unsubscribe_symbols({"AAA"})
                self.assertEqual(json.loads(feed.send.call_args.args[0])["quotes"],["AAA"])
                self.assertFalse(mgr._tapes)
            finally:
                mgr._desired_symbols.clear()
                done.set()
                await asyncio.wait_for(listener,2)
        self.assertFalse(mgr._tapes)
