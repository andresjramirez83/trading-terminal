"""Deterministic Level 2 replay. No broker, SDK, network or real order entry."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from app.services.breakout_pressure import Confirmation, Pressure
from app.services.moomoo_level2_service import MoomooLevel2Service, _Subscription


class GateTests(unittest.TestCase):
    def test_short_spikes_and_intermittent_tape_cannot_confirm(self):
        gate = Confirmation()
        for t in range(50):
            self.assertEqual(gate.update(t / 10, 97, True, False), "ARMED")
        gate.update(5, 74.9, True, False)
        gate.update(6, 90, True, False)
        gate.update(10, 92, False, False)
        gate.update(11, 75, True, False)
        self.assertEqual(gate.update(15.99, 75, True, False), "ARMED")
        self.assertEqual(gate.update(16, 75, True, False), "CONFIRMED")

    def test_exit_hold_recovery_and_immediate_invalidation(self):
        gate = Confirmation(confirmed=True)
        for ts, score in [(0, 54), (2.9, 42), (3, 55), (5, 10), (7.99, 40)]:
            self.assertEqual(gate.update(ts, score, False, False), "CONFIRMED")
        self.assertEqual(gate.update(8, 54.9, False, False), "BUILDING")
        gate.update(9, 94, True, False)
        self.assertEqual(gate.update(14, 96, True, False), "STRONG")
        self.assertEqual(gate.update(15, 88, True, False), "STRONG")
        gate.update(16, 96, True, True)
        self.assertFalse(gate.confirmed)

    def test_rolling_tape_uses_elapsed_time_and_expires_hits(self):
        state = Pressure()
        for t, side in [(0, "buy"), (13, "sell"), (25, "neutral"), (29, "buy")]:
            state.trade(t, side, 11, 100, {"received_at": t, "best_bid": 10, "best_ask": 11})
        for tape in state.tapes.values():
            tape.expire(29)
        self.assertEqual([len(t.prints) for t in state.tapes.values()], [2, 2, 4])
        self.assertEqual([t.buy for t in state.tapes.values()], [100, 100, 200])
        self.assertEqual([t.sell for t in state.tapes.values()], [0, 0, 100])
        for tape in state.tapes.values():
            tape.expire(59)
            self.assertFalse(tape.at_price)
            self.assertFalse(tape.classified)


class ReplayTests(unittest.TestCase):
    def setUp(self):
        self.svc = MoomooLevel2Service()
        self.svc.research_enabled = False
        self.svc.depth = 5
        self.svc.history_seconds = 30
        clock = patch("app.services.moomoo_level2_service.time.time")
        self.clock = clock.start()
        self.addCleanup(clock.stop)
        self.start = 1800000000

    def frame(self, t, symbol="TEST", tick=None, bid_size=3000, ask_size=1000,
              side="BUY", volume=1500, spread=1, repeats=1):
        self.clock.return_value = self.start + t
        bid = round(0.15 + (t if tick is None else tick) / 10000, 4)
        ask = round(bid + spread / 10000, 4)
        if side:
            self.svc._ingest_tickers([dict(code="US." + symbol, price=ask if side == "BUY" else bid,
                                           volume=volume, ticker_direction=side)] * repeats)
        self.svc._ingest_book(dict(code="US." + symbol, Bid=[(bid, bid_size)],
                                   Ask=[(ask, ask_size)] if ask_size else []))
        snap = self.svc.get_snapshot(symbol)
        json.dumps(snap, allow_nan=False)
        return snap["breakout"]

    def feed(self, end=35, **kwargs):
        return [self.frame(t, **kwargs) for t in range(end + 1)]

    def test_subdollar_warmup_and_full_confirmation(self):
        rows = self.feed()
        self.assertIsNone(rows[4]["windows"]["5"])
        self.assertIsNotNone(rows[5]["windows"]["5"])
        self.assertIsNone(rows[14]["windows"]["15"])
        self.assertIsNotNone(rows[15]["windows"]["15"])
        self.assertFalse(rows[29]["ready"])
        self.assertEqual(rows[30]["qualifying_seconds"], 0)
        self.assertFalse(any(r["confirmed"] for r in rows[:35]))
        self.assertEqual(rows[35]["event"], "confirmed")
        self.assertEqual(rows[35]["label"], "CONFIRMED")
        self.assertEqual(self.frame(36)["event"], "")

    def test_different_windows_and_exact_weights_with_irregular_quotes(self):
        self.feed(28, tick=0)
        self.frame(29.8, tick=5)
        result = self.frame(30.6, tick=10, bid_size=6000, side="SELL", volume=9000)
        w = result["windows"]
        self.assertTrue(result["ready"])
        self.assertLess(w["5"], w["15"])
        self.assertEqual(result["score"], round(.2 * w["5"] + .5 * w["15"] + .3 * w["30"], 1))

    def test_cancellations_and_bid_wall_cannot_confirm_without_tape(self):
        self.feed(32, side=None)
        row = self.frame(33, bid_size=500000, ask_size=5, side=None)
        self.assertFalse(row["confirmed"])
        self.assertEqual(row["label"], "NO TAPE")
        self.assertEqual(row["metrics"]["ask_consumption_5s"], 0)

    def test_replenishing_ask_and_buy_volume_without_progress(self):
        row = self.feed(50, tick=0)[-1]
        self.assertTrue(row["metrics"]["seller_absorption"])
        self.assertEqual(row["metrics"]["ask_consumption_5s"], 0)
        self.assertFalse(row["confirmed"])

    def test_absorption_blocks_high_score_before_confirmation(self):
        self.feed(29)
        rows = [self.frame(i, tick=29) for i in range(30, 36)]
        self.assertGreaterEqual(rows[-1]["score"], 75)
        self.assertTrue(rows[-1]["metrics"]["seller_absorption"])
        self.assertIsNone(rows[-1]["qualifying_seconds"])
        self.assertFalse(rows[-1]["confirmed"])

    def test_bid_persistence_uses_seconds_not_number_of_updates(self):
        self.feed(30, tick=0)
        for i in range(80):
            self.frame(30 + i / 1000, tick=0, bid_size=30000)
        row = self.frame(30.1, tick=0)
        self.assertLess(row["metrics"]["bid_persistence_15s"], 1)

    def test_stale_snapshot_and_quote_gap_require_new_history(self):
        self.feed()
        self.clock.return_value += 3.1
        stale = self.svc.get_snapshot("TEST")
        self.assertEqual(stale["pressure_valid_ms"], 0)
        self.assertFalse(stale["breakout"]["confirmed"])
        self.assertEqual(stale["breakout"]["label"], "STALE")
        row = self.frame(40)
        self.assertEqual(row["event"], "cleared")
        self.assertEqual(row["label"], "WARMING UP")
        self.assertIsNone(row["windows"]["5"])

    def test_invalid_book_spread_and_reversal_clear_immediately(self):
        for kwargs, label in [({"ask_size": 0}, "INVALID BOOK"), ({"spread": -1}, "INVALID BOOK"),
                              ({"spread": 0}, "INVALID BOOK"), ({"spread": 40}, "WIDE SPREAD"),
                              ({"tick": 1, "side": "SELL", "volume": 80000}, "INVALIDATED")]:
            with self.subTest(label=label):
                self.svc.close()
                self.feed()
                row = self.frame(36, **kwargs)
                self.assertEqual(row["label"], label)
                self.assertEqual(row["event"], "cleared")
                self.assertFalse(row["confirmed"])

    def test_symbol_isolation_cleanup_and_tape_loss(self):
        self.feed()
        self.assertFalse(self.frame(35, symbol="OTHER")["confirmed"])
        for t in range(36, 41):
            row = self.frame(t, side=None)
        self.assertEqual(row["label"], "NO TAPE")
        self.assertFalse(row["confirmed"])
        self.svc._subscriptions["TEST"] = _Subscription(refs=1)
        self.svc.remove_consumer("TEST")
        self.assertNotIn("TEST", self.svc._pressure)
        self.assertIn("OTHER", self.svc._pressure)
        self.svc.close()
        self.assertFalse(self.svc._pressure)

    def test_research_records_exact_transitions_and_later_midquotes(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.svc.record_dir = Path(tmp)
            self.svc.research_enabled = True
            self.svc._research_symbols.add("TEST")
            self.svc.record_interval_seconds = 10
            self.feed(95)
            samples = self.svc._load_recorded_samples("TEST", self.start, self.start + 95)
            events = [s for s in samples if s["event"]]
            self.assertEqual([r["ts"] - self.start for r in events], [35])
            self.assertTrue(events[0]["confirmed"])
            results = [o for r in samples for o in r.get("outcomes", [])]
            self.assertEqual([r["seconds"] for r in results], [15, 30, 60])
            self.assertTrue(all(r["signal_ts"] == self.start + 35 for r in results))
            self.assertAlmostEqual(results[0]["mid_change_pct"], 100 * .0015 / .15355, places=4)
            review = self.svc.summarize_recorded_breakout("TEST", self.start + 32)
            self.assertGreater(review["score_at_entry"], 75)
            self.assertEqual(review["state_at_entry"], "ARMED")
            self.assertFalse(review["confirmed_at_entry"])
            self.assertEqual(review["first_breakout_seconds_from_entry"], 3.0)
            self.assertIsNone(review["first_strong_seconds_from_entry"])

    def test_legacy_record_thresholds(self):
        rows = [{"ts": self.start, "score": 86, "label": "BREAKOUT PRESSURE"}]
        with patch.object(self.svc, "_load_recorded_samples", return_value=rows):
            review = self.svc.summarize_recorded_breakout("TEST", self.start)
            self.assertEqual(review["first_breakout_seconds_from_entry"], 0)
            self.assertEqual(review["state_at_entry"], "BREAKOUT PRESSURE")


if __name__ == "__main__":
    unittest.main()
