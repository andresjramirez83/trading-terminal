import asyncio
import unittest
from datetime import datetime, timedelta, timezone
from app.services import csma_alert_gate as gate

NOW = datetime(2026, 12, 12, 18, tzinfo=timezone.utc)


def rows(n=200):
    cutoff = NOW.astimezone(gate.ET).replace(hour=0).timestamp()
    return [dict(time=int((cutoff - (n-i)*86400)*1000), open=2, high=4, low=1, close=2 if i < n-50 else 4, volume=1) for i in range(n)]


class FakeMarket:
    feed = "sip"
    overnight_feed = "boats"
    include_overnight = True
    price = 3.0
    age = 30
    fail = False

    def _timeframe_config(self, tf):
        return "1Min", timedelta(days=400), tf, -1
    def _session_name(self, session):
        return session
    def _resolve_history_window(self, **kwargs):
        return NOW - timedelta(days=850), NOW, None
    async def _historical_bars(self, **kwargs):
        if kwargs["timeframe"] != "1Day":
            raise AssertionError("CSMA requires native daily records")
        if kwargs['feed'] == 'boats':
            if self.fail:
                raise RuntimeError('mock BOATS failure')
            return []
        return rows()
    def _merge_rows(self, *groups):
        return [r for group in groups for r in group]
    def _filter_session(self, rows, session):
        return rows
    async def get_bulk_latest_trades(self, symbols):
        return {symbols[0]: {'price': self.price, 'time': int((NOW.timestamp()-self.age)*1000)}}


class GateTests(unittest.TestCase):
    def setUp(self):
        gate._CACHE.clear()
    def test_between(self):
        self.assertTrue(gate.in_range(3, 2, 4))
    def test_reversed(self):
        self.assertTrue(gate.in_range(3, 4, 2))
    def test_boundaries(self):
        self.assertTrue(gate.in_range(2, 2, 4))
        self.assertTrue(gate.in_range(4, 2, 4))
    def test_outside(self):
        self.assertFalse(gate.in_range(1.799, 2, 4))
        self.assertFalse(gate.in_range(4.401, 2, 4))
    def test_buffer_boundaries(self):
        self.assertTrue(gate.in_range(1.8, 2, 4))
        self.assertTrue(gate.in_range(4.4, 2, 4))
    def test_buffer_reversed(self):
        self.assertTrue(gate.in_range(1.8, 4, 2))
        self.assertTrue(gate.in_range(4.4, 4, 2))
        self.assertFalse(gate.in_range(1.799, 4, 2))
        self.assertFalse(gate.in_range(4.401, 4, 2))
    def test_equal_levels(self):
        self.assertTrue(gate.in_range(1.8, 2, 2))
        self.assertTrue(gate.in_range(2.2, 2, 2))
        self.assertFalse(gate.in_range(2.201, 2, 2))
    def test_invalid(self):
        for p in (0, None, float('nan'), float('inf')):
            self.assertFalse(gate.in_range(p, 2, 4))
            self.assertFalse(gate.in_range(3, p, 4))
    def test_rolling_levels(self):
        data = rows()
        data.append(dict(data[-1], time=int(NOW.timestamp()*1000), close=100, high=100))
        self.assertEqual(gate.calculate_levels(data, NOW), (4.0, 2.5))
    def test_insufficient(self):
        self.assertIsNone(gate.calculate_levels(rows(199), NOW))
    def test_live_inside(self):
        self.assertTrue(asyncio.run(gate.allow_market_alert('TEST', market=FakeMarket(), now=NOW)))
    def test_live_outside(self):
        market = FakeMarket(); market.price = 4.401
        self.assertFalse(asyncio.run(gate.allow_market_alert('TEST', market=market, now=NOW)))
    def test_live_upper_buffer(self):
        market = FakeMarket(); market.price = 4.3
        self.assertTrue(asyncio.run(gate.allow_market_alert('TEST', signal_price=4.2, market=market, now=NOW)))
    def test_live_lower_buffer(self):
        market = FakeMarket(); market.price = 2.3
        self.assertTrue(asyncio.run(gate.allow_market_alert('TEST', signal_price=2.25, market=market, now=NOW)))
    def test_live_below_buffer(self):
        market = FakeMarket(); market.price = 2.249
        self.assertFalse(asyncio.run(gate.allow_market_alert('TEST', market=market, now=NOW)))
    def test_stale(self):
        market = FakeMarket(); market.age = 241
        self.assertFalse(asyncio.run(gate.allow_market_alert('TEST', market=market, now=NOW)))
    def test_old_signal_outside(self):
        self.assertFalse(asyncio.run(gate.allow_market_alert('TEST', signal_price=4.401, market=FakeMarket(), now=NOW)))
    def test_boats_failure(self):
        market = FakeMarket(); market.fail = True
        self.assertFalse(asyncio.run(gate.allow_market_alert('TEST', market=market, now=NOW)))
    def test_wrong_feed(self):
        market = FakeMarket(); market.include_overnight = False
        self.assertFalse(asyncio.run(gate.allow_market_alert('TEST', market=market, now=NOW)))

if __name__ == '__main__':
    unittest.main()
