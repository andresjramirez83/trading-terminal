import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from app.services.demand_ideas import history, publish, shortlist


class Ideas(unittest.TestCase):
    def test_first_version_and_expiration(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp)
            frames = {"5m": ("5Min",300), "1m": ("1Min",60)}
            row = dict(tf="5m", watch=True, priority=4, distance=.02, asOf=1000000)
            publish(path,"5m",{"TEST":{"idea":row}},1010)
            publish(path,"5m",{"TEST":{"idea":dict(row,priority=8)}},1020)
            publish(path,"1m",{"TEST":{"idea":dict(row,tf="1m")}},1020)
            self.assertEqual(len(history(path,"TEST")),2)
            self.assertEqual({r["priority"] for r in history(path,"TEST")},{4})
            self.assertEqual(len(shortlist(path,frames,1030)["ideas"]),1)
            self.assertFalse(shortlist(path,frames,1500)["ideas"])
            self.assertFalse(history(path,"OTHER"))
