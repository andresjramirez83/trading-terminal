import unittest
from scripts.replay_demand import simulate, snapshots

T = 1800000000000


class ReplayTest(unittest.TestCase):
    def test_poll_timing_and_break(self):
        zone = dict(id="vela15:0:2:2.8", tf="15m", confirmed=T-900000, top=2.8, bottom=2)
        closed = dict(zone, change=dict(at=T+900000, label="iCHoCH", price=3, close=3.2))
        history = [(T,[zone]),(T+910000,[closed])]
        tape = [(T,3.4),(T+15000,2.82),(T+18000,2.77),(T+40000,3.1),(T+900000,3.2)]
        results, denied, touches = simulate("XYZ","15m",history,tape,T,T+940000,lambda p:True)
        self.assertEqual(touches[zone["id"]],tape[2])
        self.assertFalse(denied)
        self.assertEqual([len(v) for v in results.values()],[3,15,15])
        self.assertEqual(min(v[0] for v in results[zone["id"],"iCHoCH"].values()),T+910000)
        denied_only = simulate("XYZ","15m",history,tape,T,T+940000,lambda p:False)
        self.assertFalse(denied_only[0])
        self.assertTrue(denied_only[1])

    def test_snapshot_prefixes(self):
        bars = [dict(time=T+i*60000,open=2.1,high=2.3,low=2,close=2.2,volume=1000) for i in range(50)]
        a = snapshots(bars,"1m",T,T+120000)
        self.assertEqual(a,snapshots(bars[:1],"1m",T,T+120000))
        self.assertEqual(a[-1][0],T+70000)
