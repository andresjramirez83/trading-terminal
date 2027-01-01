import json
import unittest
from app.services.demand_watch import build_watch, visit, sent

T = 1800000000000


class DemandWatchTest(unittest.TestCase):
    def setUp(self):
        self.entry = {}
        self.zone = dict(top=10, bottom=9, confirmed=T-300000)

    def poll(self, price, dt=0):
        return [kind for kind, _ in visit(self.entry, self.zone, price, T+dt, T+dt, 1, 600)]

    def test_separate_once_per_visit(self):
        self.assertEqual(self.poll(10.2), [])
        self.assertEqual(self.poll(10.05), ["near"])
        self.assertEqual(self.poll(10.05), ["near"])  # gate denied or push failed
        sent(self.entry, "near")
        self.assertEqual(self.poll(10.05), [])
        self.assertEqual(self.poll(10, 15000), ["inside"])
        sent(self.entry, "inside")
        self.assertEqual(self.poll(9, 30000), [])
        self.assertEqual(self.poll(10.04, 45000), [])
        self.zone["change"] = {"at": T+300000}
        self.assertEqual(self.poll(12, 300000), ["break"])
        sent(self.entry, "break")
        self.entry = json.loads(json.dumps(self.entry))
        self.assertEqual(self.poll(12, 315000), [])
        self.assertEqual(self.poll(10.02, 930000), ["near"])

    def test_direct_entry_and_old_break(self):
        self.zone["change"] = {"at": T}
        self.assertEqual(self.poll(11), [])
        self.assertEqual(self.poll(9.5, 1000), ["inside"])
        sent(self.entry, "inside")
        self.assertEqual(self.poll(11, 2000), [])
        self.zone["change"] = {"at": T+300000}
        self.assertEqual(self.poll(8, 300000), [])
        self.assertEqual(self.poll(11, 610000), [])

    def test_completed_wick_then_break_between_polls(self):
        self.zone.update(touch=T, change={"at": T+300000})
        self.assertEqual(self.poll(12, 280000), [])
        self.assertEqual(self.poll(12, 310000), ["break"])

    def test_fast_visit_reports_entry_before_confirmation(self):
        self.assertEqual(self.poll(12), [])
        self.zone.update(touch=T, change={"at": T+300000})
        self.assertEqual(self.poll(12, 310000), ["inside", "break"])
        sent(self.entry, "inside")
        sent(self.entry, "break")
        self.assertEqual(self.poll(12, 320000), [])

    def test_bridge(self):
        self.assertEqual(build_watch({}, ["EMPTY"], 1499, T), {"EMPTY": []})
