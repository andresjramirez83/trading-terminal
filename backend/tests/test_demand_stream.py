import asyncio
from pathlib import Path
import tempfile
import unittest

from app.services.demand_watch import phone_title, build_watch
from app.services.demand_relay import DemandRelay
from app.services.trade_flags import minute_trade_update_flags
from scripts.replay_demand import stream_simulation

T = 1800000000000
ZONE = dict(id="vela15:0:1.95:2.8",tf="15m",confirmed=T-1000,top=2.8,bottom=1.95)


def snapshot(zone, change=None):
    return dict(zones=[zone] if zone else [],change=change)


def change(dt):
    return dict(at=T+dt,price=2.9,close=3,label="iCHoCH")


class StreamTest(unittest.TestCase):
    def test_new_warning_then_only_first_lower_close(self):
        history = {"15m":[(T,snapshot(ZONE))],
                   "1m":[(T,snapshot(None,change(-1))),(T+70000,snapshot(None,change(60000)))],
                   "5m":[(T+310000,snapshot(None,change(300000)))]}
        ticks = [(T,3.1),(T+500,2.88),(T+900,2.77),(T+1200,2.79),(T+71000,3),(T+312000,3.1)]
        def replay(gate):
            return stream_simulation("XYZ",history,ticks,T,T+320000,gate)
        events = replay(lambda p:True)
        self.assertEqual([row[3] for row in events],["NEAR","INSIDE","1m iCHoCH"])
        self.assertEqual(events[2][0],T+71000)
        self.assertIn("1 min Bullish iCHoCH",phone_title("15m","XYZ","break",events[2][2]["change"]))
        self.assertFalse(replay(lambda p:False))
        history["1m"] = []
        self.assertEqual(replay(lambda p:True)[-1][3],"5m iCHoCH")
        self.assertFalse("change" in ZONE)

    def test_no_break_before_touch_or_after_invalidation(self):
        h = {"15m":[(T,snapshot(ZONE)),(T+65000,snapshot(None))],
             "1m":[(T+70000,snapshot(None,change(60000)))]}
        ticks = [(T,2.79),(T+70000,3)]
        self.assertEqual([x[3] for x in stream_simulation("XYZ",h,ticks,T,T+90000,lambda p:True)],["INSIDE"])

    def test_trade_filter_and_snapshot_bridge(self):
        self.assertFalse(minute_trade_update_flags({"c":["I"]})[0])
        self.assertTrue(minute_trade_update_flags({"c":["@"]})[0])
        self.assertEqual(build_watch({},["XYZ"],1499,T,"1m",True),{"XYZ":snapshot(None)})


@unittest.skipUnless(hasattr(asyncio,"start_unix_server"),"Unix worker relay")
class RelayTest(unittest.IsolatedAsyncioTestCase):
    async def test_chart_worker_forwards_prints_and_releases_observer(self):
        class Manager:
            _desired_symbols = {"CHART"}
            watch_ack = {"XYZ"}
            callback = None
            async def watch_trades(self,symbols,callback):
                self.callback = callback
        manager = Manager()
        with tempfile.TemporaryDirectory() as folder:
            server = DemandRelay(Path(folder)/"relay.sock")
            client = DemandRelay(Path(folder)/"relay.sock")
            received = asyncio.Queue()
            await server.listen(lambda *row:received.put_nowait(row))
            try:
                join = asyncio.create_task(client.join(manager))
                for _ in range(100):
                    server.publish({"XYZ"})
                    if manager.callback:
                        break
                    await asyncio.sleep(.01)
                await join
                manager.callback("XYZ",2.8,T)
                self.assertEqual(await asyncio.wait_for(received.get(),1),("XYZ",2.8,T))
                await client.leave()
                self.assertIsNone(manager.callback)
            finally:
                await server.stop()

class CompareTest(unittest.TestCase):
    def test_compare_reports_before_and_after(self):
        from scripts.replay_demand import comparison
        from io import StringIO
        from contextlib import redirect_stdout
        h = {"15m":[(T,snapshot(ZONE))],"1m":[(T+70000,snapshot(None,change(60000)))]}
        ticks = [(T,3.08),(T+1000,2.87),(T+3000,2.77),(T+71000,3.05)]
        out = StringIO()
        with redirect_stdout(out):
            comparison("XYZ",h,ticks,ticks,T,T+90000,lambda p:True,(1.95,2.8))
        self.assertIn("prior NEAR 0/15", out.getvalue())
        self.assertIn("prior NEAR 1/1 lead 2.0-2.0s", out.getvalue())
        self.assertIn("prior NEAR 1/1 lead 3.0-3.0s", out.getvalue())
        self.assertIn("New [1, 1, 1] total 3",out.getvalue())

    def test_ten_percent_boundary_and_no_repeated_warning(self):
        history = {"15m":[(T,snapshot(ZONE))]}
        ticks = [(T,3.0801),(T+1000,3.08),(T+2000,2.88),(T+3000,2.80)]
        events = stream_simulation("XYZ",history,ticks,T,T+4000,lambda p:True)
        self.assertEqual([(e[0],e[3]) for e in events],[(T+1000,"NEAR"),(T+3000,"INSIDE")])
