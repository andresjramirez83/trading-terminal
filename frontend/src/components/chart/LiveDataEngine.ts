import { buildHigherTimeframeLiquidityLevels, buildSessionLiquidityLevels, type ExternalLiquidityLevel } from "./analysis/LiquiditySweepEngine";
// src/components/chart/LiveDataEngine.ts

import type { Time } from "lightweight-charts";

import {
  connectChartV2BarsSocket,
  fetchBars,
  peekCachedBars,
  type LiveBarMessage,
} from "../../services/api";

import type { Candle } from "../../types/market";
import type { CleanBar, LiveStatus } from "./ChartTypes";

export function normalizeBarTime(value: number | string): Time {
  const rawTime = Number(value);
  return (rawTime > 10_000_000_000 ? Math.floor(rawTime / 1000) : rawTime) as Time;
}

export function normalizeLiveBar(bar: LiveBarMessage | any): CleanBar | null {
  const cleanBar: CleanBar = {
    time: normalizeBarTime(bar.time),
    open: Number(bar.open),
    high: Number(bar.high),
    low: Number(bar.low),
    close: Number(bar.close),
    volume: Number(bar.volume ?? bar.v ?? 0),
  };

  if (
    !Number.isFinite(cleanBar.open) ||
    !Number.isFinite(cleanBar.high) ||
    !Number.isFinite(cleanBar.low) ||
    !Number.isFinite(cleanBar.close) ||
    !Number.isFinite(cleanBar.volume)
  ) {
    return null;
  }

  return cleanBar;
}

// A synchronous read permits the chart to paint existing history before any
// fetch starts. Replay history remains on its separate code path.
export function peekHistoricalBars(params: {
  symbol: string;
  timeframe: string;
  lookback?: string;
  limit?: number;
}): { bars: CleanBar[]; fresh: boolean } | null {
  const snapshot = peekCachedBars(params.symbol, params.timeframe, {
    lookback: params.lookback ?? "5d",
    session: "extended",
    limit: params.limit ?? 500,
  });
  if (!snapshot) return null;
  const rawBars = Array.isArray(snapshot.data) ? snapshot.data : snapshot.data?.bars ?? [];
  const bars = rawBars.map((bar: any) => normalizeLiveBar(bar)).filter(Boolean) as CleanBar[];
  return bars.length ? { bars, fresh: snapshot.fresh } : null;
}

export async function loadHistoricalBars(params: {
  symbol: string;
  timeframe: string;

  /**
   * Optional exchange trading day in YYYY-MM-DD format.
   * When present, the backend returns bars for that specific session.
   */
  date?: string;

   lookback?: string;
  limit?: number;
  signal?: AbortSignal;
}): Promise<CleanBar[]> {
  const cleanSymbol = String(params.symbol || "SPY").trim().toUpperCase();
  const cleanTimeframe = String(params.timeframe || "5m").trim().toLowerCase();

  const cleanDate = String(params.date ?? "").trim();

  const response = await fetchBars(cleanSymbol, cleanTimeframe, {
    date: cleanDate || undefined,
    lookback: cleanDate ? undefined : params.lookback ?? "5d",
    session: "extended",
    limit: params.limit ?? 500,
    forceRefresh: false,
    signal: params.signal,
  });


  const rawBars = Array.isArray(response) ? response : response?.bars ?? [];

  return rawBars
    .map((bar: any) => normalizeLiveBar(bar))
    .filter(Boolean) as CleanBar[];
}

export function connectLiveBars(params: {
  symbol: string;
  timeframe: string;
  onStatus: (status: LiveStatus) => void;
  onBar: (bar: CleanBar) => void;
}): () => void {
  const cleanSymbol = String(params.symbol || "SPY").trim().toUpperCase();
  const cleanTimeframe = String(params.timeframe || "5m").trim().toLowerCase();

  const BASE_RECONNECT_DELAY_MS = 750;
  const MAX_RECONNECT_DELAY_MS = 10_000;
  const HEARTBEAT_INTERVAL_MS = 20_000;

  let disposed = false;
  let ws: WebSocket | null = null;
  let reconnectTimer: number | null = null;
  let heartbeatTimer: number | null = null;
  let reconnectAttempt = 0;

  const clearReconnectTimer = () => {
    if (reconnectTimer != null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const stopHeartbeat = () => {
    if (heartbeatTimer != null) {
      window.clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  const startHeartbeat = () => {
    stopHeartbeat();
    heartbeatTimer = window.setInterval(() => {
      if (disposed || !ws || ws.readyState !== WebSocket.OPEN) return;
      try {
        ws.send("ping");
      } catch {
        // onclose handles reconnection if the socket has actually failed.
      }
    }, HEARTBEAT_INTERVAL_MS);
  };

  const scheduleReconnect = () => {
    if (disposed || reconnectTimer != null) return;

    const delay = Math.min(
      MAX_RECONNECT_DELAY_MS,
      BASE_RECONNECT_DELAY_MS * Math.pow(2, Math.min(reconnectAttempt, 4)),
    );
    reconnectAttempt += 1;

    params.onStatus("connecting");
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  };

  const connect = () => {
    if (disposed) return;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    params.onStatus("connecting");

    let nextWs: WebSocket;
    nextWs = connectChartV2BarsSocket({
      symbol: cleanSymbol,
      timeframe: cleanTimeframe,
      onOpen: () => {
        if (disposed || ws !== nextWs) {
          try {
            nextWs.close();
          } catch {
            // Safe to ignore during cleanup races.
          }
          return;
        }

        clearReconnectTimer();
        reconnectAttempt = 0;
        params.onStatus("live");
        startHeartbeat();
      },
      onClose: () => {
        if (ws !== nextWs) return;

        stopHeartbeat();
        ws = null;

        if (disposed) return;

        params.onStatus("disconnected");
        scheduleReconnect();
      },
      onError: () => {
        if (disposed || ws !== nextWs) return;

        params.onStatus("disconnected");
        // The browser fires onclose after an unrecoverable socket error.
        // Reconnect from onclose so duplicate sockets are never created.
      },
      onBar: (bar) => {
        if (disposed || ws !== nextWs) return;

        const cleanBar = normalizeLiveBar(bar);
        if (!cleanBar) return;

        params.onBar(cleanBar);
      },
    });

    ws = nextWs;
  };

  const reconnectNow = () => {
    if (disposed) return;

    if (
      typeof document !== "undefined" &&
      document.visibilityState === "hidden"
    ) {
      return;
    }

    if (
      ws &&
      (ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    clearReconnectTimer();
    reconnectAttempt = 0;
    connect();
  };

  const handleVisibilityChange = () => {
    if (document.visibilityState === "visible") {
      reconnectNow();
    }
  };

  const handleOnline = () => {
    reconnectNow();
  };

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibilityChange);
  }

  if (typeof window !== "undefined") {
    window.addEventListener("online", handleOnline);
  }

  connect();

  return () => {
    disposed = true;

    clearReconnectTimer();
    stopHeartbeat();

    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    }

    if (typeof window !== "undefined") {
      window.removeEventListener("online", handleOnline);
    }

    const currentWs = ws;
    ws = null;

    if (currentWs) {
      try {
        currentWs.close(1000, "chart-live-cleanup");
      } catch {
        // Safe to ignore if the socket is already closed.
      }
    }
  };
}

/* Legacy lightweight in-memory live update bus.
   Keep this for existing chart engines that may still import liveDataEngine. */
export interface LiveUpdate {
  symbol: string;
  candle: Candle;
}

type Listener = (candle: Candle) => void;

export class LiveDataEngine {
  private pending = new Map<string, Candle>();
  private listeners = new Set<Listener>();
  private raf = 0;

  subscribe(listener: Listener) {
    this.listeners.add(listener);

    return () => {
      this.listeners.delete(listener);
    };
  }

  push(update: LiveUpdate) {
    this.pending.set(update.symbol, update.candle);

    if (this.raf) return;

    this.raf = requestAnimationFrame(this.flush);
  }

  private flush = () => {
    this.raf = 0;

    if (!this.pending.size) return;

    const updates = [...this.pending.values()];

    this.pending.clear();

    for (const candle of updates) {
      for (const listener of this.listeners) {
        listener(candle);
      }
    }
  };

  clear() {
    this.pending.clear();
  }

  destroy() {
    cancelAnimationFrame(this.raf);

    this.pending.clear();
    this.listeners.clear();
  }
}

export const liveDataEngine = new LiveDataEngine();

export interface LiquidityContextHistory {
  timeframe:"15m"|"1h"|"4h"|"1d"|"1w";
  bars:{bar:CleanBar;closedAt:number}[];
  error?:string;
}

export async function loadLiquidityContextBars(params:{symbol:string;asOf:number;signal?:AbortSignal}):Promise<LiquidityContextHistory[]>{
  const requests=[{timeframe:"15m",seconds:900,lookback:"10d",limit:1200},{timeframe:"1h",seconds:3600,lookback:"60d",limit:1200}] as const;
  const histories=await Promise.all(requests.map(async(request):Promise<LiquidityContextHistory>=>{
    try{
      const history=await loadHistoricalBars({symbol:params.symbol,timeframe:request.timeframe,lookback:request.lookback,limit:request.limit,signal:params.signal});
      const sorted=history.filter(bar=>Number.isFinite(Number(bar.time))&&bar.volume>0&&bar.low>0&&bar.high>=bar.low).sort((a,b)=>Number(a.time)-Number(b.time));
      const unique=sorted.filter((bar,index)=>index===0||Number(bar.time)!==Number(sorted[index-1].time));
      const bars=unique.map(bar=>({bar,closedAt:Number(bar.time)+request.seconds})).filter(item=>item.closedAt<=params.asOf);
      return {timeframe:request.timeframe,bars};
    }catch(error){
      if(params.signal?.aborted) throw error;
      return {timeframe:request.timeframe,bars:[],error:error instanceof Error?error.message:String(error)};
    }
  }));
  const hourly=histories.find(item=>item.timeframe==="1h");
  if(hourly&&!hourly.error){
    for(const timeframe of ["4h","1d","1w"] as const){
      histories.push({timeframe,bars:aggregateLiquidityHistory(hourly.bars,timeframe,params.asOf)});
    }
  }
  return histories;
}

function aggregateLiquidityHistory(input:LiquidityContextHistory["bars"],timeframe:"4h"|"1d"|"1w",asOf:number):LiquidityContextHistory["bars"]{
  const formatter=new Intl.DateTimeFormat("en-US",{timeZone:"America/New_York",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"});
  const sorted=input.filter(item=>item.closedAt<=asOf&&item.bar.volume>0).slice().sort((a,b)=>Number(a.bar.time)-Number(b.bar.time));
  if(!sorted.length) return [];
  const coveredThrough=sorted[sorted.length-1].closedAt;
  const groups=new Map<number,{bar:CleanBar;closedAt:number}>();
  for(const item of sorted){
    const time=Number(item.bar.time);
    const parts=formatter.formatToParts(new Date(time*1000));
    const part=(name:string)=>Number(parts.find(p=>p.type===name)?.value);
    const hour=part("hour");
    if(hour<4||hour>=20||part("minute")!==0||part("second")!==0) continue;
    const weekday=new Date(Date.UTC(part("year"),part("month")-1,part("day"))).getUTCDay();
    if(weekday===0||weekday===6) continue;
    const dayStart=time-(hour-4)*3600;
    const start=timeframe==="4h"?time-(hour%4)*3600:timeframe==="1d"?dayStart:dayStart-(weekday-1)*86400;
    const end=start+(timeframe==="4h"?14400:timeframe==="1d"?57600:403200);
    // Daily liquidity is locked by the exchange session close, even if
    // there were no trades in the last hour (or no overnight trades yet).
    if(end>asOf||(timeframe!=="1d"&&end>coveredThrough)||item.closedAt>end) continue;
    const existing=groups.get(start);
    if(existing){
      existing.bar.high=Math.max(existing.bar.high,item.bar.high);
      existing.bar.low=Math.min(existing.bar.low,item.bar.low);
      existing.bar.close=item.bar.close;
      existing.bar.volume+=item.bar.volume;
    }else{
      groups.set(start,{bar:{...item.bar,time:start as CleanBar["time"]},closedAt:end});
    }
  }
  const results=[...groups.values()].sort((a,b)=>Number(a.bar.time)-Number(b.bar.time));
  return results.slice(1);
}

export function buildReplayLiquidityLevels(visibleBars:readonly CleanBar[],timeframe:string):ExternalLiquidityLevel[]{
  const seconds:Record<string,number>={"1m":60,"5m":300,"15m":900,"30m":1800,"1h":3600};
  const sourceSeconds=seconds[timeframe.toLowerCase()];
  const asOf=Number(visibleBars.at(-1)?.time);
  if(!sourceSeconds||!Number.isFinite(asOf)||visibleBars.length<2) return [];
  const raw=visibleBars.slice(0,-1).filter(bar=>Number.isFinite(Number(bar.time))&&Number(bar.time)+sourceSeconds<=asOf&&bar.volume>0&&bar.low>0&&bar.high>=bar.low).sort((a,b)=>Number(a.time)-Number(b.time));
  const completed=raw.filter((bar,index)=>index===0||Number(bar.time)!==Number(raw[index-1].time));
  if(!completed.length) return [];
  const levels:ExternalLiquidityLevel[]=[];
  if([60,300,900].includes(sourceSeconds)) levels.push(...buildSessionLiquidityLevels(completed,sourceSeconds,asOf));
  let hourly:LiquidityContextHistory["bars"]=[];
  for(const target of ["15m","1h"] as const){
    const duration=seconds[target];
    if(duration<sourceSeconds||duration%sourceSeconds!==0) continue;
    const groups=new Map<number,{bar:CleanBar;closedAt:number}>();
    for(const bar of completed){
      const time=Number(bar.time);
      const start=Math.floor(time/duration)*duration;
      const end=start+duration;
      if(start<Number(completed[0].time)||end>asOf||time+sourceSeconds>end||time%sourceSeconds!==0) continue;
      const group=groups.get(start);
      if(group){
        group.bar.high=Math.max(group.bar.high,bar.high);
        group.bar.low=Math.min(group.bar.low,bar.low);
        group.bar.close=bar.close;
        group.bar.volume+=bar.volume;
      }else groups.set(start,{bar:{...bar,time:start as CleanBar["time"]},closedAt:end});
    }
    const history=[...groups.values()].sort((a,b)=>Number(a.bar.time)-Number(b.bar.time));
    if(target==="1h") hourly=history;
    levels.push(...buildHigherTimeframeLiquidityLevels(history,target,asOf));
  }
  for(const target of ["4h","1d","1w"] as const){
    levels.push(...buildHigherTimeframeLiquidityLevels(aggregateLiquidityHistory(hourly,target,asOf),target,asOf));
  }
  return levels.filter(level=>level.availableAt<=asOf);
}
