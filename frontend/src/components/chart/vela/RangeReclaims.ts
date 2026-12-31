type Bar = { time:number; high:number; low:number; close:number; volume:number }
type Hit = { label:string; high:boolean; price:number; opposite?:number; until?:number }
type Event = { time:number; high:number; low:number; hits:Hit[] }

// Keep raw wick events in the list. Only a completed candle can confirm
// a return into a known prior range. The feed reserves its final bar as live.
export function rangeReclaims(bars:readonly Bar[], events:readonly Event[]): Event[] {
  const live = bars.at(-1)
  if (!live) return []
  const index = new Map(bars.map((bar,i)=>[bar.time,i]))
  const shown = new Map<number,Event>()
  const seen = new Set<string>()
  for (const event of events) {
    const start = index.get(event.time)
    if (start === undefined || start >= bars.length-1) continue
    for (const hit of event.hits) {
      if (!/^P[DW][HL]$/.test(hit.label) || hit.opposite === undefined ||
          live.time >= (hit.until ?? Infinity)) continue
      const bottom = hit.high ? hit.opposite : hit.price
      const top = hit.high ? hit.price : hit.opposite
      if (!(bottom < top) || (event.low < bottom && event.high > top)) continue
      if (hit.high ? event.high <= top || event.low > top : event.low >= bottom || event.high < bottom) continue
      let confirmation:Bar|undefined
      for (let i=start;i<bars.length-1;i++) {
        const bar=bars[i]!
        if (!confirmation && i>start+1) break
        if (!(bar.volume>0)) continue
        if (!confirmation) {
          if (hit.high ? bar.low < bottom : bar.high > top) break
          if (bar.close>bottom && bar.close<top) confirmation=bar
        } else if (bar.close<bottom || bar.close>top) {
          confirmation=undefined
          break
        }
      }
      if (!confirmation) continue
      const key=confirmation.time+":"+hit.high+":"+hit.price
      if (seen.has(key)) continue
      seen.add(key)
      const row=shown.get(confirmation.time) ?? {
        time:confirmation.time,high:confirmation.high,low:confirmation.low,hits:[] as Hit[],
      }
      row.hits.push({...hit,label:hit.label+(hit.high?" rejected":" reclaimed")})
      shown.set(row.time,row)
    }
  }
  return [...shown.values()].sort((a,b)=>b.time-a.time)
}
