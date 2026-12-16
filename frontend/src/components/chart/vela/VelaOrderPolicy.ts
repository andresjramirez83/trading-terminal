import type { PositionOverlaySnapshot, DraggablePositionOverlayLevel } from "../PositionOverlayManager";

export type VelaOrderView = { mode: string; editable: boolean; snapshot: PositionOverlaySnapshot | null };
export type VelaOrderPort = {
  read: () => VelaOrderView;
  apply: (expected: PositionOverlaySnapshot, level: DraggablePositionOverlayLevel, price: number, expectedMode: string) => Promise<boolean>;
  cancel: (expected: PositionOverlaySnapshot, expectedMode: string) => Promise<boolean>;
};
export function sameOrderSnapshot(a: PositionOverlaySnapshot | null, b: PositionOverlaySnapshot | null): boolean {
  if (!a || !b) return a === b;
  return a.symbol === b.symbol && a.hasPosition === b.hasPosition &&
    a.entry === b.entry && a.stop === b.stop && a.target === b.target &&
    a.entryOrderId === b.entryOrderId && a.stopOrderId === b.stopOrderId && a.targetOrderId === b.targetOrderId &&
    a.entryIsLive === b.entryIsLive && a.stopIsLive === b.stopIsLive && a.targetIsLive === b.targetIsLive &&
    a.entryCanDrag === b.entryCanDrag && a.stopCanDrag === b.stopCanDrag && a.targetCanDrag === b.targetCanDrag &&
    a.entryCanCancel === b.entryCanCancel && a.protectedOrderPhase === b.protectedOrderPhase;
}
export function canEditVelaLevel(s: PositionOverlaySnapshot, level: DraggablePositionOverlayLevel): boolean {
  if (!s.hasPosition || !s.symbol || !Number.isFinite(s[level]) || s[level] <= 0) return false;
  // Worker-managed protection has real prices but intentionally no broker child IDs.
  // Never extend these permissions to an ordinary broker snapshot.
  if (s.protectedOrderPhase !== undefined) {
    if (!s.entryOrderId) return false;
    const phase = s.protectedOrderPhase;
    const working = ["queued", "entry_submitted", "entry_cancel_requested"].includes(phase);
    if (level === "entry") return working && !!s.entryCanDrag;
    if (!working && phase !== "active_synthetic") return false;
    return level === "stop" ? !!s.stopCanDrag : !!s.targetCanDrag;
  }
  if (level === "entry") return !!(s.entryCanDrag && s.entryIsLive && s.entryOrderId);
  if (level === "stop") return !!(s.stopCanDrag && s.stopIsLive && s.stopOrderId);
  return !!(s.targetCanDrag && s.targetIsLive && s.targetOrderId);
}
export function canCancelVelaOrder(s: PositionOverlaySnapshot): boolean {
  if (s.protectedOrderPhase !== undefined &&
      (!['entry_submitted', 'entry_cancel_requested'].includes(s.protectedOrderPhase) ||
       !s.entryOrderId || s.entryOrderId.startsWith('autotrade-'))) return false;
  return !!(s.hasPosition && s.symbol && s.entryCanCancel && s.entryIsLive && s.entryOrderId);
}
export function canUseVelaPaper(mode: string, protectedOrder: boolean, expected: PositionOverlaySnapshot, current: PositionOverlaySnapshot | null, symbol: string): boolean {
  return mode === "paper" && !protectedOrder && expected.protectedOrderPhase === undefined && current?.protectedOrderPhase === undefined && expected.symbol === symbol.trim().toUpperCase() && expected.hasPosition && sameOrderSnapshot(expected, current);
}
// The gesture must belong to the same execution mode as the current broker snapshot.
export function canUseVelaBroker(mode: string, expectedMode: string, protectedOrder: boolean, expected: PositionOverlaySnapshot, current: PositionOverlaySnapshot | null, symbol: string): boolean {
  return (mode === "paper" || mode === "live") && mode === expectedMode && !protectedOrder && expected.protectedOrderPhase === undefined && current?.protectedOrderPhase === undefined && expected.symbol === symbol.trim().toUpperCase() && expected.hasPosition && sameOrderSnapshot(expected,current);
}
// Protected orders use the worker's phase and plan identity rather than fake broker legs.
export function canUseVelaProtected(
  mode: string, expectedMode: string,
  context: { symbol: string; phase: string } | null,
  expected: PositionOverlaySnapshot, current: PositionOverlaySnapshot | null, symbol: string,
): boolean {
  return (mode === "paper" || mode === "live") && mode === expectedMode &&
    !!context && expected.symbol === symbol.trim().toUpperCase() &&
    context.symbol === expected.symbol && expected.hasPosition && !!expected.entryOrderId &&
    expected.protectedOrderPhase === context.phase &&
    ["queued", "entry_submitted", "entry_cancel_requested", "active_synthetic"].includes(context.phase) &&
    sameOrderSnapshot(expected, current);
}
// Require the exact current broker order and original price, never a
// guessed child order or synthetic AutoTrade identifier.
export function velaPaperOrderMatches(rows: readonly unknown[], id: string, symbol: string, level: DraggablePositionOverlayLevel, price: number): boolean {
  const visit=(items:readonly unknown[], inherited=""):boolean=>items.some(value=>{
    if(!value||typeof value!=="object")return false;
    const row=value as Record<string,unknown>;
    const ticker=String(row.symbol??inherited).trim().toUpperCase();
    const status=String(row.status??"").toLowerCase();
    const candidate=Number(level==="stop"?row.stop_price:row.limit_price);
    if(String(row.id??row.order_id??"")===id&&ticker===symbol&&["new","accepted","partially_filled","held","pending_new","accepted_for_bidding"].includes(status)&&Number.isFinite(candidate)&&Math.abs(candidate-price)<1e-8)return true;
    return Array.isArray(row.legs)&&visit(row.legs,ticker);
  });
  return !!id&&!id.startsWith("autotrade-")&&Array.isArray(rows)&&visit(rows);
}
