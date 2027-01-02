"""Read-only Dec 31 CPOP replay. No order, watch, journal, or notification writes."""
import asyncio
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from app.scanners.early_volume import signal, session
from app.services.csma_alert_gate import calculate_levels, in_range
from app.services.demand_watch import FRAMES, build_watch

PT = ZoneInfo("America/Los_Angeles")


async def main():
    from app.services.alpaca_market_service import AlpacaMarketService
    market = AlpacaMarketService()
    start = datetime(2026,12,31,1,tzinfo=PT)
    end = start.replace(hour=11)
    async def history(tf, days, feed):
        return await market._historical_bars(symbol="CPOP",timeframe=tf,feed=feed,
                                             start=start-timedelta(days=days),end=end)
    daily = market._filter_session(await history("1Day",850,"boats")+await history("1Day",850,"sip"),
                                   market._session_name("extended"))
    print("CPOP PT | completed SIP bars | close proxy for fresh price | no live delivery assumed")
    hits = []
    minutes = []
    for tf in ("1m","5m"):
        native,seconds,*_ = FRAMES[tf]
        bars = await history(native,6,"sip")
        if tf=="1m":
            minutes=bars
        count=0
        for i,b in enumerate(bars):
            at = b["time"]//1000+seconds
            if not start.timestamp()<at<=end.timestamp() or not session(at):
                continue
            prior=[x for x in bars[max(0,i-20):i+1] if x["time"] >= (at-5*86400)*1000]
            hit=signal(prior,at*1000,seconds*1000)
            if hit:
                hits.append(at)
                if count==0:
                    print(tf,"first expansion",datetime.fromtimestamp(at,PT).strftime("%H:%M"),
                          "close",hit["price"],"relative volume",hit["rvol"])
                count+=1
        print(tf,"hits",count)
    # Include actual recorded scanner discoveries through 11 AM PT.
    hits.extend(start.replace(hour=h,minute=m,second=s).timestamp()
                for h,m,s in [(6,44,14),(7,18,23),(8,34,59)])
    for b in minutes:
        at=b["time"]//1000+60
        if not any(0<=at-hit<=3600 for hit in hits):
            continue
        when=datetime.fromtimestamp(at,PT)
        pair=calculate_levels(daily,when)
        if not pair or not in_range(b["close"],*pair):
            continue
        print("First eligible minute close",when.strftime("%H:%M"),b["close"],"50/200",pair)
        for tf,(native,seconds,days,_) in FRAMES.items():
            combined={}
            for feed in ("boats","sip"):
                combined.update({r["time"]:r for r in await history(native,days,feed)
                                 if (at-days*86400)*1000<=r["time"]<=(at-seconds)*1000})
            data=build_watch({"CPOP":[combined[t] for t in sorted(combined)]},
                             ["CPOP"],1499,at*1000,tf,True)["CPOP"]
            idea=data.get("idea") or {}
            if data.get("reviewError") or at*1000-data.get("closedAt",0)>(seconds+90)*1000:
                print(tf,"review unavailable or stale")
            else:
                print(tf,idea.get("stage","Watching"),"watch",idea.get("watch",False),
                      idea.get("guide","Waiting for confirmed demand"))
        return
    print("No verified eligible minute close through 11 AM PT. Check bar and daily coverage.")


if __name__=="__main__":
    asyncio.run(main())
