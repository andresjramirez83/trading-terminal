const sessionClock = new Intl.DateTimeFormat("en-US", {
  timeZone:"America/Los_Angeles", year:"numeric", month:"2-digit", day:"2-digit",
  hour:"2-digit", minute:"2-digit", hourCycle:"h23"
});
// NYSE scheduled 1 PM Eastern closes. The feed determines which bars exist.
const shortSessions = new Set([
  "2025-07-03","2025-11-28","2025-12-24","2026-11-27","2026-12-24",
  "2027-11-26","2028-07-03","2028-11-24","2029-07-03","2029-11-23","2029-12-24"
]);
type SessionStamp = { day:number; minute:number; early:boolean };
const sessionStamps=new Map<number,SessionStamp>();
export function sessionStamp(time:number):SessionStamp {
  const cached=sessionStamps.get(time);
  if(cached) return cached;
  const v:Record<string,string>={};
  for(const part of sessionClock.formatToParts(time)) v[part.type]=part.value;
  const stamp={
    day:Date.UTC(+v.year,+v.month-1,+v.day)/86400000,
    minute:(+v.hour%24)*60 + +v.minute,
    early:shortSessions.has([v.year,v.month,v.day].join("-"))
  };
  if(sessionStamps.size>=6000) sessionStamps.clear();
  sessionStamps.set(time,stamp);
  return stamp;
}
