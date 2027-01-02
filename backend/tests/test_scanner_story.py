import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch, AsyncMock
from app.services import scanner_story as st, demand_ideas as ideas


class StoryTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name)
        self.now = 1800000000

    def test_unique_hits_refresh_expire_and_burst(self):
        t = self.now
        for scanner, offset in [('momentum',0),('momentum',120),('reclaim',150)]:
            st.scan(self.path, scanner, ['A','A'], t+offset)
        hits = st.recent(self.path, t+200)['A']
        self.assertEqual(len(hits), 2)
        self.assertEqual(st.rank(hits,(10,t+200),(12,9),t+200)['burst'], 2)
        self.assertEqual(len(st.timeline(self.path,'A',t+130)),1)
        self.assertEqual(len(st.recent(self.path,t+3721)['A']),1)
        self.assertFalse(st.recent(self.path,t+3751))
        self.assertEqual(len(st.timeline(self.path,'A',t+3751)),2)

    def test_boundaries_missing_stale_promotion(self):
        t=self.now
        hits=[(s,t,t) for s in "ABC"]
        def tier(p, pair=(20,10), age=0):
            return st.rank(hits,(p,t-age),pair,t)['tier']
        self.assertEqual([tier(p) for p in [8,9,10,20,22,23]], [5,4,1,1,4,5])
        self.assertEqual(tier(12,None),6)
        self.assertEqual(tier(12,age=241),6)

    def test_real_shortlist_prioritizes_without_erasing(self):
        t=self.now
        q=st.Queue()
        q.ranks={s:st.rank([(x,t,t) for x in scanners],(10,t),(9,12),t)
                 for s,scanners in [('A','123'),('B','12'),('C','1')]}
        self.assertEqual(q.groups(['C','B','A','D']),[['A','B'],['C','D']])
        st.save(self.path,q.ranks,t)
        data={s:dict(idea=dict(tf='5m',watch=True,priority=i,distance=.1,asOf=t*1000))
              for i,s in enumerate('ABC')}
        ideas.publish(self.path,'5m',data,t)
        rows=ideas.shortlist(self.path,{'5m':('5Min',300)},t)
        self.assertEqual([x['symbol'] for x in rows['ideas']],list('ABC'))
        self.assertEqual(len(ideas.history(self.path,'C')),1)
        self.assertFalse(st.read(self.path,t+61))

    def test_no_future_or_duplicate_zone_events(self):
        t=self.now
        zone=dict(id='x',bottom=2.34,top=2.45,confirmed=t*1000,touch=None)
        data={'CPOP':dict(zones=[zone],radar=dict(asOf=t*1000,reasons=['New high']))}
        for at in [t-1,t,t+1]:
            st.capture(self.path,'5m',data,at)
        self.assertEqual(st.timeline(self.path,'CPOP',t-1),[])
        self.assertEqual(len(st.timeline(self.path,'CPOP',t+1)),2)
        zone['touch']=t*1000
        st.capture(self.path,'5m',data,t+300)
        self.assertIn('tested',st.timeline(self.path,'CPOP',t+300)[-1]['text'])


class LiveRanking(unittest.IsolatedAsyncioTestCase):
    async def test_promotion_on_next_price_without_reloading_levels(self):
        import time
        with TemporaryDirectory() as tmp, patch.object(st,'levels_for',new=AsyncMock(return_value=(10,20))) as levels:
            q=st.Queue()
            t=time.time()-1
            for scanner in ['momentum','reclaim']:
                st.scan(Path(tmp),scanner,['ABC'],t)
            for i,p in enumerate([7,10]):
                q.trade('ABC',p,int((t+i)*1000))
                await q.refresh(Path(tmp),None,['ABC'])
                self.assertEqual(q.ranks['ABC']['tier'],[5,2][i])
            levels.assert_awaited_once()
