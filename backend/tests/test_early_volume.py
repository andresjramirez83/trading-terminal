import os
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
import time
import unittest
from unittest.mock import AsyncMock, patch

from app.scanners.early_volume import EarlyVolume, signal, session
from app.services import scanner_story as stories, idea_search as search
from app.services.demand_watch import build_watch

END=1798727700


def candles(seconds=60, end=END):
    bars=[dict(time=(end-n*seconds)*1000, open=1, high=1.5, low=.9, close=1.2, volume=100)
          for n in range(21,0,-1)]
    bars[-1].update(high=2,close=1.99,volume=301)
    return bars


class Volume(unittest.IsolatedAsyncioTestCase):
    def test_closed_only(self):
        for seconds in (60,300):
            bars=candles(seconds)
            check=lambda rows:signal(rows,END*1000,seconds*1000)
            self.assertEqual(check(bars)['rvol'],3.01)
            self.assertIsNone(check(bars[1:]))
            for patch_row in [dict(volume=300),dict(high=1.5,close=1.4),dict(close=.99)]:
                self.assertIsNone(check(bars[:-1]+[dict(bars[-1],**patch_row)]))
            self.assertEqual(check(bars+[dict(bars[-1],time=END*1000,volume=5000)]),check(bars))
            self.assertIsNone(check(bars[:-1]))
        self.assertTrue(session(END))
        self.assertFalse(session(END+2*86400))

    async def test_independent_universe_and_sparse(self):
        class Market:
            feed='sip'
            async def get_ticker_universe(self,limit):
                return [{'symbol':'ABC'},{'symbol':'CPOP'}]
            async def get_bulk_bars(self,names,*,timeframe,start,end,**kw):
                bars=candles(60 if timeframe=='1Min' else 300)
                bars[0]['time']-=3600000
                return {'CPOP':[b for b in bars if start.timestamp()*1000<=b['time']<=end.timestamp()*1000]}
        result=await EarlyVolume().run(Market(),None,end=END)
        self.assertEqual(result['count'],1)
        self.assertEqual({h['timeframe'] for h in result['rows'][0]['signals']},{'1m','5m'})
        self.assertEqual(result['meta']['checked'],2)

    async def test_single_scanner_handoff_and_retest(self):
        with TemporaryDirectory() as tmp,patch.object(stories,'levels_for',AsyncMock(return_value=(2,4))):
            p=Path(tmp)
            t=time.time()-3
            await stories.detected(p,'historical_range_rebound',{'rows':[{'symbol':'CPOP'}]},
                                   datetime.fromtimestamp(t,timezone.utc))
            market=AsyncMock()
            market.get_bulk_latest_trades.return_value={'CPOP':dict(price=1,time=t*1000)}
            q=stories.Queue()
            await q.refresh(p,market,[],background=True)
            self.assertFalse(search.needed(q.ranks,{},time.time(),'1m'))
            q.trade('CPOP',1.99,(t+1)*1000)
            await q.refresh(p,market,[],background=True)
            self.assertEqual(search.report(p,'CPOP',time.time())['status'],'Analyzing')
            since=q.ranks['CPOP']['searchSince']
            for tf in search.PERIODS:
                self.assertEqual(search.needed(q.ranks,{},time.time(),tf),['CPOP'])
                self.assertFalse(search.needed(q.ranks,{'CPOP':since},since,tf))
                search.store(p,tf,{'CPOP':dict(closedAt=t*1000)},q.ranks,since,time.time())
            result=search.report(p,'CPOP',time.time())
            self.assertEqual(result['status'],'Watching')
            self.assertEqual(len(result['frames']),4)
            stories.scan(p,'early_volume',['CPOP'],t+2)
            await q.refresh(p,market,[],background=True)
            self.assertEqual(q.ranks['CPOP']['searchSince'],since)
            self.assertEqual(len(stories.recent(p,time.time())['CPOP']),2)
            self.assertIsNone(search.report(p,'UNKNOWN',time.time()))

    def test_review_bridge_and_stale(self):
        with TemporaryDirectory() as tmp:
            p=Path(tmp)
            ranks={'CPOP':dict(scanners=['early_volume'],tier=1,searchSince=END-5,band='Inside')}
            stories.save(p,ranks,END)
            for tf,seconds in search.PERIODS.items():
                batch=build_watch({'CPOP':candles(seconds)},['CPOP'],1499,END*1000,tf,True)
                self.assertEqual(batch['CPOP']['closedAt'],END*1000)
                search.store(p,tf,batch,ranks,END,END)
            self.assertEqual(len(search.report(p,'CPOP',END)['frames']),4)
            self.assertIsNone(search.report(p,'CPOP',END+100))

    async def test_scanner_to_chart_no_shortlist_dependency(self):
        with TemporaryDirectory() as tmp,patch.object(stories,'levels_for',AsyncMock(return_value=(2,4))):
            p=Path(tmp)
            t=time.time()-2
            hit=signal(candles(),END*1000,60000)
            await stories.detected(p,'early_volume',dict(rows=[dict(symbol='XYZ',signals=[hit])]),
                                   datetime.fromtimestamp(t,timezone.utc))
            market=AsyncMock()
            market.get_bulk_latest_trades.return_value={'XYZ':dict(price=1.99,time=t*1000)}
            q=stories.Queue()
            await q.refresh(p,market,[],background=True)
            row=q.ranks['XYZ']
            self.assertEqual(row['tier'],4)
            self.assertEqual(row['scanners'],['early_volume'])
            now=time.time()
            idea=dict(watch=True,stage='Near demand',priority=1,guide='Wait for a test')
            search.store(p,'5m',{'XYZ':dict(idea=idea,closedAt=t*1000)},q.ranks,now,now)
            report=search.report(p,'XYZ',now)
            self.assertEqual(report['best']['guide'],idea['guide'])
            self.assertEqual(report['status'],'Setup on watch')
            self.assertTrue(any('3.01×' in x['text'] for x in stories.timeline(p,'XYZ',now)))
            q.trade('XYZ',1,(t+1)*1000)
            await q.refresh(p,market,[],background=True)
            self.assertEqual(search.report(p,'XYZ',time.time())['status'],'Waiting for CSMA eligibility')
