// src/components/chart/PositionOverlayManager.ts

import {
  LineStyle,
  type IPriceLine,
  type ISeriesApi,
} from "lightweight-charts";

import type { PositionProtectionState } from "../../trading/position/PositionProtectionEngine";
import { roundToTick } from "../../trading/pricing/TickSizeManager";
import { sameOrderSnapshot, canEditVelaLevel, canCancelVelaOrder } from "./vela/VelaOrderPolicy";

type CandleSeriesApi = ISeriesApi<"Candlestick">;

export type PositionOverlayLevel = "entry" | "stop" | "target";
export type DraggablePositionOverlayLevel = "entry" | "stop" | "target";

export type PositionOverlaySnapshot = {
  symbol: string;
  hasPosition: boolean;
  entry: number;
  stop: number;
  target: number;
  stopIsLive: boolean;
  targetIsLive: boolean;
  stopOrderId: string | null;
  targetOrderId: string | null;
  entryIsLive?: boolean;
  entryOrderId?: string | null;
  entryCanDrag?: boolean;
  entryCanCancel?: boolean;
  stopCanDrag?: boolean;
  targetCanDrag?: boolean;
  protectedOrderPhase?: string;
};

export type PositionOverlayCommit = {
  symbol: string;
  level: DraggablePositionOverlayLevel;
  price: number;
  orderId: string | null;
  isLive: boolean;
};

export type PositionOverlayManagerOptions = {
  container?: HTMLDivElement;
  hitTolerancePx?: number;
  onCommit?: (
    change: PositionOverlayCommit,
  ) => void | boolean | Promise<void | boolean>;
  onDragStateChange?: (
    dragging: boolean,
    level: DraggablePositionOverlayLevel | null,
  ) => void;
  onCancelOrder?: (orderId: string) => void | boolean | Promise<void | boolean>;
};

type OverlayLineDefinition = {
  level: PositionOverlayLevel;
  price: number;
  title: string;
  color: string;
  lineStyle: LineStyle;
  lineWidth: 1 | 2 | 3 | 4;
};

type ActiveDrag = {
  level: DraggablePositionOverlayLevel;
  originalPrice: number;
  previewPrice: number;
};

type PendingPrice = {
  price: number;
  expiresAt: number;
};

const ENTRY_COLOR = "#60a5fa";
const LIVE_STOP_COLOR = "#ef4444";
const LOCAL_STOP_COLOR = "#f59e0b";
const LIVE_TARGET_COLOR = "#22c55e";
const LOCAL_TARGET_COLOR = "#eab308";
const DRAG_COLOR = "#f8fafc";
const BRACKET_REPLACEMENT_HOLD_MS = 10_000;

function safePrice(value: unknown): number {
  const price = Number(value);
  return Number.isFinite(price) && price > 0 ? price : 0;
}

function cleanSymbol(value: unknown): string {
  return String(value ?? "")
    .trim()
    .toUpperCase();
}

function formatPrice(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "—";
  if (Math.abs(value) >= 100) return value.toFixed(2);
  if (Math.abs(value) >= 10) return value.toFixed(3);
  return value.toFixed(4);
}

function buildSnapshot(
  protection: PositionProtectionState | null,
): PositionOverlaySnapshot {
  if (!protection || protection.position.shares <= 0) {
    return {
      symbol: cleanSymbol(protection?.symbol),
      hasPosition: false,
      entry: 0,
      stop: 0,
      target: 0,
      stopIsLive: false,
      targetIsLive: false,
      stopOrderId: null,
      targetOrderId: null,
      entryIsLive: false,
      entryOrderId: null,
      entryCanDrag: false,
      entryCanCancel: false,
      stopCanDrag: false,
      targetCanDrag: false,
    };
  }

  return {
    symbol: cleanSymbol(protection.symbol),
    hasPosition: true,
    entry: safePrice(protection.position.entry),
    stop: safePrice(protection.stopPrice || protection.position.stop),
    target: safePrice(protection.targetPrice || protection.position.target),
    stopIsLive: Boolean(protection.stopOrderId),
    targetIsLive: Boolean(protection.targetOrderId),
    stopOrderId: protection.stopOrderId ?? null,
    targetOrderId: protection.targetOrderId ?? null,
    entryIsLive: false,
    entryOrderId: null,
    entryCanDrag: false,
    entryCanCancel: false,
    stopCanDrag: Boolean(protection.stopOrderId),
    targetCanDrag: Boolean(protection.targetOrderId),
  };
}

export class PositionOverlayManager {
  private readonly priceSeries: CandleSeriesApi;
  private readonly hitTolerancePx: number;
  private readonly onCommit?: PositionOverlayManagerOptions["onCommit"];
  private readonly onDragStateChange?: PositionOverlayManagerOptions["onDragStateChange"];
  private readonly onCancelOrder?: PositionOverlayManagerOptions["onCancelOrder"];

  private entryLine: IPriceLine | null = null;
  private stopLine: IPriceLine | null = null;
  private targetLine: IPriceLine | null = null;
  private rewardShade: HTMLDivElement | null = null;
  private riskShade: HTMLDivElement | null = null;
  private orderControls: HTMLDivElement | null = null;
  private stopDragControl: HTMLButtonElement | null = null;
  private targetDragControl: HTMLButtonElement | null = null;
  private animationFrame: number | null = null;
  private activeDrag: ActiveDrag | null = null;
  private committing = false;
  private externalCanceling = false;
  private pendingPrices: Partial<Record<DraggablePositionOverlayLevel, PendingPrice>> = {};
  // Alpaca replaces bracket legs rather than mutating them in place. During
  // that handoff snapshots can temporarily contain the parent entry with one
  // or both child prices missing. Keep the last complete overlay authoritative
  // until the replacement settles instead of tearing the risk/reward setup down.
  private transientBracketHoldUntil = 0;

  private snapshot: PositionOverlaySnapshot = {
    symbol: "",
    hasPosition: false,
    entry: 0,
    stop: 0,
    target: 0,
    stopIsLive: false,
    targetIsLive: false,
    stopOrderId: null,
    targetOrderId: null,
    entryIsLive: false,
    entryOrderId: null,
    entryCanDrag: false,
    entryCanCancel: false,
    stopCanDrag: false,
    targetCanDrag: false,
  };

  constructor(
    priceSeries: CandleSeriesApi,
    options: PositionOverlayManagerOptions = {},
  ) {
    this.priceSeries = priceSeries;
    this.hitTolerancePx = Math.max(12, options.hitTolerancePx ?? 20);
    this.onCommit = options.onCommit;
    this.onDragStateChange = options.onDragStateChange;
    this.onCancelOrder = options.onCancelOrder;

    if (options.container) {
      this.rewardShade = this.createShade(options.container, "rgba(34,197,94,.14)");
      this.riskShade = this.createShade(options.container, "rgba(239,68,68,.14)");
      this.orderControls = this.createOrderControls(options.container);
      this.stopDragControl = this.createLevelDragControl(
        options.container,
        "stop",
        "↕ STOP",
        LIVE_STOP_COLOR,
      );
      this.targetDragControl = this.createLevelDragControl(
        options.container,
        "target",
        "↕ TARGET",
        LIVE_TARGET_COLOR,
      );
      this.startShadeLoop();
    }
  }

  getSnapshot(): PositionOverlaySnapshot {
    return { ...this.snapshot };
  }

  isDragging(): boolean {
    return this.activeDrag !== null;
  }

  getDraggingLevel(): DraggablePositionOverlayLevel | null {
    return this.activeDrag?.level ?? null;
  }

  update(protection: PositionProtectionState | null): void {
    const next = buildSnapshot(protection);

    this.applyPendingPrices(next);

    if (this.activeDrag) {
      next[this.activeDrag.level] = this.activeDrag.previewPrice;
    }

    if (!next.hasPosition) {
      // If the actual position disappears, honor that immediately. The broker
      // replacement race only drops child stop/target legs; it should not make
      // an existing filled position itself disappear.
      this.snapshot = next;
      this.cancelDrag();
      this.clear();
      this.snapshot = next;
      return;
    }

    // A live position can remain present while Alpaca briefly drops one of the
    // replacement child legs from openOrders. Preserve the last complete level
    // set during that broker handoff.
    this.mergeTransientBracketSnapshot(next);
    this.snapshot = next;
    this.render();
  }

  updateWorkingOrder(order: {
    id: string;
    symbol: string;
    entry: number;
    stop: number;
    target: number;
    stopOrderId?: string | null;
    targetOrderId?: string | null;
    entryIsLive?: boolean;
    entryCanDrag?: boolean;
    entryCanCancel?: boolean;
    stopCanDrag?: boolean;
    targetCanDrag?: boolean;
    protectedOrderPhase?: string;
  } | null): void {
    if (!order || safePrice(order.entry) <= 0) {
      // A bracket parent itself can disappear for a snapshot while Alpaca swaps
      // a child leg. Never clear a complete visible setup during that known
      // replacement window.
      if (this.isTransientBracketHoldActive() && this.snapshot.hasPosition) {
        this.render();
        return;
      }

      this.update(null);
      return;
    }

    const next: PositionOverlaySnapshot = {
      symbol: cleanSymbol(order.symbol),
      hasPosition: true,
      entry: safePrice(order.entry),
      stop: safePrice(order.stop),
      target: safePrice(order.target),
      stopIsLive: Boolean(order.stopOrderId),
      targetIsLive: Boolean(order.targetOrderId),
      stopOrderId: order.stopOrderId ?? null,
      targetOrderId: order.targetOrderId ?? null,
      entryIsLive: order.entryIsLive ?? true,
      entryOrderId: order.id,
      entryCanDrag: order.entryCanDrag ?? true,
      entryCanCancel: order.entryCanCancel ?? true,
      // A bracket parent can expose the stop/target price before Alpaca
      // exposes the held child-leg ids. The line must still be draggable;
      // ChartPanel resolves the real child id at commit time.
      stopCanDrag: order.stopCanDrag ?? safePrice(order.stop) > 0,
      targetCanDrag: order.targetCanDrag ?? safePrice(order.target) > 0,
      protectedOrderPhase: order.protectedOrderPhase,
    };

    this.applyPendingPrices(next);

    if (this.activeDrag) {
      next[this.activeDrag.level] = this.activeDrag.previewPrice;
    }

    this.mergeTransientBracketSnapshot(next);
    this.snapshot = next;
    this.render();
  }

  // Vela supplies a price from its native drawing, not legacy pixel coordinates.
  // Require the same order identity/permissions at Apply time and use the existing
  // commit path (including tick rounding, optimistic lock and broker reconciliation).
  async applyExternalPrice(expected: PositionOverlaySnapshot, level: DraggablePositionOverlayLevel, value: number): Promise<boolean> {
    if (this.activeDrag || this.committing || this.externalCanceling || !this.onCommit || !sameOrderSnapshot(expected,this.snapshot) || !canEditVelaLevel(this.snapshot,level)) return false;
    if (!Number.isFinite(value) || value <= 0) return false;
    const price=roundToTick(value);
    if (!Number.isFinite(price) || price<=0 || price===this.snapshot[level]) return false;
    this.activeDrag={level,originalPrice:this.snapshot[level],previewPrice:price};
    return this.endDrag();
  }

  async cancelExternalOrder(expected: PositionOverlaySnapshot): Promise<boolean> {
    if (this.activeDrag || this.committing || this.externalCanceling || !this.onCancelOrder || !sameOrderSnapshot(expected,this.snapshot) || !canCancelVelaOrder(this.snapshot)) return false;
    const id=this.snapshot.entryOrderId;
    if(!id)return false;
    this.externalCanceling=true;
    try {
      const result=await this.onCancelOrder(id);
      if(result===false)return false;
      if(sameOrderSnapshot(expected,this.snapshot))this.clear();
      return true;
    } finally {this.externalCanceling=false;}
  }

  hitTest(y: number): DraggablePositionOverlayLevel | null {
    if (!this.snapshot.hasPosition || this.committing || this.externalCanceling) return null;

    const candidates: Array<{
      level: DraggablePositionOverlayLevel;
      price: number;
    }> = [
      ...(this.snapshot.entryCanDrag
        ? [{ level: "entry" as const, price: this.snapshot.entry }]
        : []),
      ...(this.snapshot.stopCanDrag
        ? [{ level: "stop" as const, price: this.snapshot.stop }]
        : []),
      ...(this.snapshot.targetCanDrag
        ? [{ level: "target" as const, price: this.snapshot.target }]
        : []),
    ];

    let best:
      | {
          level: DraggablePositionOverlayLevel;
          distance: number;
        }
      | undefined;

    for (const candidate of candidates) {
      if (candidate.price <= 0) continue;

      const coordinate = this.priceSeries.priceToCoordinate(candidate.price);
      if (coordinate == null) continue;

      const distance = Math.abs(coordinate - y);
      if (distance > this.hitTolerancePx) continue;

      if (!best || distance < best.distance) {
        best = {
          level: candidate.level,
          distance,
        };
      }
    }

    return best?.level ?? null;
  }

  beginDrag(y: number): boolean {
    if (this.activeDrag || this.committing) return false;

    const level = this.hitTest(y);
    if (!level) return false;

    const originalPrice = this.snapshot[level];

    if (originalPrice <= 0) return false;

    this.activeDrag = {
      level,
      originalPrice,
      previewPrice: originalPrice,
    };

    this.onDragStateChange?.(true, level);
    this.render();
    return true;
  }

  moveDrag(y: number): boolean {
    if (!this.activeDrag || this.committing) return false;

    const price = this.priceSeries.coordinateToPrice(y);
    const roundedPrice = roundToTick(safePrice(price));

    if (roundedPrice <= 0) return false;

    this.activeDrag.previewPrice = roundedPrice;

    this.snapshot = { ...this.snapshot, [this.activeDrag.level]: roundedPrice };

    this.render();
    return true;
  }

  async endDrag(): Promise<boolean> {
    if (!this.activeDrag || this.committing) return false;

    const drag = this.activeDrag;
    const level = drag.level;
    const price = drag.previewPrice;

    const change: PositionOverlayCommit = {
      symbol: this.snapshot.symbol,
      level,
      price,
      orderId:
        level === "entry"
          ? this.snapshot.entryOrderId ?? null
          : level === "stop"
          ? this.snapshot.stopOrderId
          : this.snapshot.targetOrderId,
      isLive:
        level === "entry"
          ? Boolean(this.snapshot.entryIsLive)
          : level === "stop"
          ? this.snapshot.stopIsLive
          : this.snapshot.targetIsLive,
    };

    this.committing = true;
    this.activeDrag = null;
    this.onDragStateChange?.(false, null);

    // Lock the optimistic drag price before the network request starts.
    // Broker/AutoTrade subscriptions can emit a stale snapshot while the
    // replacement request is in flight; without this lock the controls can
    // briefly jump back to the old price and make two entry levels appear.
    this.pendingPrices[level] = {
      price,
      expiresAt: Date.now() + 30_000,
    };
    if (level === "stop" || level === "target") {
      this.transientBracketHoldUntil = Math.max(
        this.transientBracketHoldUntil,
        Date.now() + BRACKET_REPLACEMENT_HOLD_MS,
      );
    }
    this.restorePrice(level, price);
    this.render();

    try {
      const result = await this.onCommit?.(change);
      const accepted = result !== false;
      if (this.snapshot.symbol !== change.symbol || !this.snapshot.hasPosition) return accepted;

      if (!accepted) {
        delete this.pendingPrices[level];
        this.releaseTransientBracketHoldIfIdle();
        this.restorePrice(level, drag.originalPrice);
      } else {
        // Keep the optimistic price pinned while Alpaca/AutoTrade finish
        // propagating the replacement through their next snapshots.
        this.pendingPrices[level] = {
          price,
          expiresAt: Date.now() + 30_000,
        };
        if (level === "stop" || level === "target") {
          this.transientBracketHoldUntil = Math.max(
            this.transientBracketHoldUntil,
            Date.now() + BRACKET_REPLACEMENT_HOLD_MS,
          );
        }
        this.restorePrice(level, price);
      }
      return accepted;
    } catch (error) {
      console.error("[PositionOverlayManager] drag commit failed", error);
      if (this.snapshot.symbol !== change.symbol || !this.snapshot.hasPosition) return false;
      delete this.pendingPrices[level];
      this.releaseTransientBracketHoldIfIdle();
      this.restorePrice(level, drag.originalPrice);
      return false;
    } finally {
      this.committing = false;
      this.render();
    }
  }

  cancelDrag(): void {
    if (!this.activeDrag) return;

    const drag = this.activeDrag;
    this.activeDrag = null;
    this.restorePrice(drag.level, drag.originalPrice);
    this.onDragStateChange?.(false, null);
    this.render();
  }

  clear(): void {
    this.entryLine = this.removeLine(this.entryLine);
    this.stopLine = this.removeLine(this.stopLine);
    this.targetLine = this.removeLine(this.targetLine);
    this.pendingPrices = {};
    this.transientBracketHoldUntil = 0;
    this.snapshot = {
      ...this.snapshot,
      hasPosition: false,
      entryCanDrag: false,
      entryCanCancel: false,
      stopCanDrag: false,
      targetCanDrag: false,
    };
    this.hideShades();
  }

  destroy(): void {
    this.cancelDrag();
    this.clear();
    if (this.animationFrame != null) cancelAnimationFrame(this.animationFrame);
    this.animationFrame = null;
    this.rewardShade?.remove();
    this.riskShade?.remove();
    this.orderControls?.remove();
    this.stopDragControl?.remove();
    this.targetDragControl?.remove();
    this.rewardShade = null;
    this.riskShade = null;
    this.orderControls = null;
    this.stopDragControl = null;
    this.targetDragControl = null;

    this.snapshot = {
      symbol: "",
      hasPosition: false,
      entry: 0,
      stop: 0,
      target: 0,
      stopIsLive: false,
      targetIsLive: false,
      stopOrderId: null,
      targetOrderId: null,
      entryIsLive: false,
      entryOrderId: null,
      entryCanDrag: false,
      entryCanCancel: false,
      stopCanDrag: false,
      targetCanDrag: false,
    };
  }

  private restorePrice(
    level: DraggablePositionOverlayLevel,
    price: number,
  ): void {
    this.snapshot = { ...this.snapshot, [level]: price };
  }

  private applyPendingPrices(snapshot: PositionOverlaySnapshot): void {
    const now = Date.now();

    for (const level of ["entry", "stop", "target"] as const) {
      const pending = this.pendingPrices[level];
      if (!pending) continue;

      if (Math.abs(snapshot[level] - pending.price) < 0.000001) {
        delete this.pendingPrices[level];
      } else if (now < pending.expiresAt) {
        snapshot[level] = pending.price;
      } else {
        delete this.pendingPrices[level];
      }
    }
  }

  private hasActivePendingPrice(): boolean {
    const now = Date.now();
    let active = false;

    for (const level of ["entry", "stop", "target"] as const) {
      const pending = this.pendingPrices[level];
      if (!pending) continue;

      if (now >= pending.expiresAt) {
        delete this.pendingPrices[level];
      } else {
        active = true;
      }
    }

    return active;
  }

  private isTransientBracketHoldActive(): boolean {
    return Date.now() < this.transientBracketHoldUntil;
  }

  private releaseTransientBracketHoldIfIdle(): void {
    if (!this.hasActivePendingPrice()) {
      this.transientBracketHoldUntil = 0;
    }
  }

  private mergeTransientBracketSnapshot(
    next: PositionOverlaySnapshot,
  ): void {
    if (!this.isTransientBracketHoldActive()) return;
    if (!this.snapshot.hasPosition) return;

    const currentSymbol = cleanSymbol(this.snapshot.symbol);
    const nextSymbol = cleanSymbol(next.symbol);
    if (currentSymbol && nextSymbol && currentSymbol !== nextSymbol) return;

    // The entry parent generally survives a child replacement, but preserve it
    // too if one transient normalized snapshot omits it.
    if (next.entry <= 0 && this.snapshot.entry > 0) {
      next.entry = this.snapshot.entry;
      next.entryIsLive = this.snapshot.entryIsLive;
      next.entryOrderId = this.snapshot.entryOrderId;
      next.entryCanDrag = this.snapshot.entryCanDrag;
      next.entryCanCancel = this.snapshot.entryCanCancel;
    }

    if (next.stop <= 0 && this.snapshot.stop > 0) {
      next.stop = this.snapshot.stop;
      next.stopIsLive = this.snapshot.stopIsLive;
      next.stopOrderId = this.snapshot.stopOrderId;
      next.stopCanDrag = this.snapshot.stopCanDrag;
    }

    if (next.target <= 0 && this.snapshot.target > 0) {
      next.target = this.snapshot.target;
      next.targetIsLive = this.snapshot.targetIsLive;
      next.targetOrderId = this.snapshot.targetOrderId;
      next.targetCanDrag = this.snapshot.targetCanDrag;
    }

  }

  private render(): void {
    this.entryLine = this.syncLine(
      this.entryLine,
      this.buildEntryDefinition(this.snapshot),
    );

    this.stopLine = this.syncLine(
      this.stopLine,
      this.buildStopDefinition(this.snapshot),
    );

    this.targetLine = this.syncLine(
      this.targetLine,
      this.buildTargetDefinition(this.snapshot),
    );

    this.renderShades();
  }

  private buildEntryDefinition(
    snapshot: PositionOverlaySnapshot,
  ): OverlayLineDefinition | null {
    if (snapshot.entry <= 0) return null;

    return {
      level: "entry",
      price: snapshot.entry,
      title: `${this.activeDrag?.level === "entry" ? "MOVE ORDER" : snapshot.entryIsLive ? "ORDER" : "ENTRY"} ${formatPrice(snapshot.entry)}`,
      color: this.activeDrag?.level === "entry" ? DRAG_COLOR : snapshot.entryIsLive ? "#facc15" : ENTRY_COLOR,
      lineStyle: this.activeDrag?.level === "entry" ? LineStyle.Dotted : LineStyle.Solid,
      lineWidth: this.activeDrag?.level === "entry" ? 3 : 2,
    };
  }

  private buildStopDefinition(
    snapshot: PositionOverlaySnapshot,
  ): OverlayLineDefinition | null {
    if (snapshot.stop <= 0) return null;

    const dragging = this.activeDrag?.level === "stop";

    return {
      level: "stop",
      price: snapshot.stop,
      title: `${dragging ? "MOVE STOP" : snapshot.entryIsLive ? "STOP" : snapshot.stopIsLive ? "LIVE STOP" : "LOCAL STOP"} ${formatPrice(
        snapshot.stop,
      )}`,
      color: dragging
        ? DRAG_COLOR
        : snapshot.entryIsLive
          ? LIVE_STOP_COLOR
        : snapshot.stopIsLive
          ? LIVE_STOP_COLOR
          : LOCAL_STOP_COLOR,
      lineStyle: dragging
        ? LineStyle.Dotted
        : snapshot.entryIsLive
          ? LineStyle.Dashed
        : snapshot.stopIsLive
          ? LineStyle.Solid
          : LineStyle.Dashed,
      lineWidth: dragging ? 3 : snapshot.entryIsLive || snapshot.stopIsLive ? 2 : 1,
    };
  }

  private buildTargetDefinition(
    snapshot: PositionOverlaySnapshot,
  ): OverlayLineDefinition | null {
    if (snapshot.target <= 0) return null;

    const dragging = this.activeDrag?.level === "target";

    return {
      level: "target",
      price: snapshot.target,
      title: `${dragging ? "MOVE TARGET" : snapshot.entryIsLive ? "TARGET" : snapshot.targetIsLive ? "LIVE TARGET" : "LOCAL TARGET"} ${formatPrice(
        snapshot.target,
      )}`,
      color: dragging
        ? DRAG_COLOR
        : snapshot.entryIsLive
          ? LIVE_TARGET_COLOR
        : snapshot.targetIsLive
          ? LIVE_TARGET_COLOR
          : LOCAL_TARGET_COLOR,
      lineStyle: dragging
        ? LineStyle.Dotted
        : snapshot.entryIsLive
          ? LineStyle.Dashed
        : snapshot.targetIsLive
          ? LineStyle.Solid
          : LineStyle.Dashed,
      lineWidth: dragging ? 3 : snapshot.entryIsLive || snapshot.targetIsLive ? 2 : 1,
    };
  }

  private syncLine(
    currentLine: IPriceLine | null,
    definition: OverlayLineDefinition | null,
  ): IPriceLine | null {
    if (!definition) {
      return this.removeLine(currentLine);
    }

    const options = {
      price: definition.price,
      color: definition.color,
      lineWidth: definition.lineWidth,
      lineStyle: definition.lineStyle,
      axisLabelVisible: false,
      title: definition.title,
    };

    if (currentLine) {
      currentLine.applyOptions(options);
      return currentLine;
    }

    return this.priceSeries.createPriceLine(options);
  }

  private removeLine(line: IPriceLine | null): null {
    if (line) {
      try {
        this.priceSeries.removePriceLine(line);
      } catch {
        // The chart or series may already be disposing. Treat removal as done.
      }
    }

    return null;
  }

  private createShade(container: HTMLDivElement, color: string): HTMLDivElement {
    const shade = document.createElement("div");
    shade.style.position = "absolute";
    shade.style.left = "0";
    shade.style.right = "64px";
    shade.style.background = color;
    shade.style.pointerEvents = "none";
    shade.style.zIndex = "2";
    shade.style.display = "none";
    container.appendChild(shade);
    return shade;
  }

  private startShadeLoop(): void {
    const frame = () => {
      this.renderShades();
      this.animationFrame = requestAnimationFrame(frame);
    };
    this.animationFrame = requestAnimationFrame(frame);
  }

  private renderShades(): void {
    if (!this.snapshot.hasPosition || this.snapshot.entry <= 0) {
      this.hideShades();
      return;
    }

    this.placeShade(this.rewardShade, this.snapshot.entry, this.snapshot.target);
    this.placeShade(this.riskShade, this.snapshot.entry, this.snapshot.stop);
    this.placeOrderControls();
    this.placeLevelDragControl(this.stopDragControl, "stop");
    this.placeLevelDragControl(this.targetDragControl, "target");
  }

  private placeShade(shade: HTMLDivElement | null, first: number, second: number): void {
    if (!shade || first <= 0 || second <= 0) {
      if (shade) shade.style.display = "none";
      return;
    }

    const firstY = this.priceSeries.priceToCoordinate(first);
    const secondY = this.priceSeries.priceToCoordinate(second);
    if (firstY == null || secondY == null) {
      // Lightweight Charts can briefly return null while its price scale is
      // recalculating during a live order drag/replacement. Hiding the shade
      // here makes the entire risk/reward setup flash off and then back on.
      // Keep the last valid geometry until coordinates are available again.
      return;
    }

    shade.style.top = `${Math.min(firstY, secondY)}px`;
    shade.style.height = `${Math.max(1, Math.abs(secondY - firstY))}px`;
    shade.style.display = "block";
  }

  private hideShades(): void {
    if (this.rewardShade) this.rewardShade.style.display = "none";
    if (this.riskShade) this.riskShade.style.display = "none";
    if (this.orderControls) this.orderControls.style.display = "none";
    if (this.stopDragControl) this.stopDragControl.style.display = "none";
    if (this.targetDragControl) this.targetDragControl.style.display = "none";
  }

  private createLevelDragControl(
    container: HTMLDivElement,
    level: "stop" | "target",
    label: string,
    borderColor: string,
  ): HTMLButtonElement {
    const control = document.createElement("button");
    control.type = "button";
    control.dataset.positionOrderControls = "true";
    control.textContent = label;
    control.title = `Drag ${level} price`;
    control.style.position = "absolute";
    control.style.right = "70px";
    control.style.zIndex = "12";
    control.style.display = "none";
    control.style.transform = "translateY(-50%)";
    control.style.height = "24px";
    control.style.padding = "0 8px";
    control.style.border = `1px solid ${borderColor}`;
    control.style.borderRadius = "4px";
    control.style.background = "#15181c";
    control.style.color = borderColor;
    control.style.font = "700 11px Inter,system-ui";
    control.style.cursor = "ns-resize";
    control.style.pointerEvents = "auto";

    control.addEventListener("pointerdown", (event) => {
      const canDrag =
        level === "stop"
          ? Boolean(this.snapshot.stopCanDrag)
          : Boolean(this.snapshot.targetCanDrag);
      const price = this.snapshot[level];

      if (!canDrag || this.committing || price <= 0) return;

      const y = this.priceSeries.priceToCoordinate(price);
      if (y == null || !this.beginDrag(y)) return;

      event.preventDefault();
      event.stopPropagation();
    });

    container.appendChild(control);
    return control;
  }

  private placeLevelDragControl(
    control: HTMLButtonElement | null,
    level: "stop" | "target",
  ): void {
    if (!control) return;

    const canDrag =
      level === "stop"
        ? Boolean(this.snapshot.stopCanDrag)
        : Boolean(this.snapshot.targetCanDrag);
    const price = this.snapshot[level];

    if (!this.snapshot.hasPosition || !canDrag || price <= 0) {
      control.style.display = "none";
      return;
    }

    const y = this.priceSeries.priceToCoordinate(price);
    if (y == null) {
      // Preserve the last valid control position across a transient chart-scale
      // recalculation instead of making the stop/target control blink away.
      return;
    }

    control.style.top = `${y}px`;
    control.style.display = "block";
  }

  private createOrderControls(container: HTMLDivElement): HTMLDivElement {
    const controls = document.createElement("div");
    controls.dataset.positionOrderControls = "true";
    controls.style.position = "absolute";
    controls.style.right = "70px";
    controls.style.zIndex = "12";
    controls.style.display = "none";
    controls.style.alignItems = "center";
    controls.style.gap = "4px";
    controls.style.transform = "translateY(-50%)";
    controls.style.pointerEvents = "auto";

    const drag = document.createElement("button");
    drag.type = "button";
    drag.textContent = "↕ Drag order";
    drag.title = "Drag to change the working order price";
    drag.style.cssText = "height:24px;padding:0 8px;border:1px solid #facc15;border-radius:4px;background:#29220a;color:#fde047;font:600 11px Inter,system-ui;cursor:ns-resize";
    drag.addEventListener("pointerdown", (event) => {
      if (!this.snapshot.entryCanDrag || this.committing) return;
      const y = this.priceSeries.priceToCoordinate(this.snapshot.entry);
      if (y == null || !this.beginDrag(y)) return;
      event.preventDefault();
      event.stopPropagation();
    });

    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    cancel.title = "Cancel this working order";
    cancel.style.cssText = "height:24px;padding:0 8px;border:1px solid #ef4444;border-radius:4px;background:#301315;color:#fca5a5;font:700 11px Inter,system-ui;cursor:pointer";
    cancel.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    cancel.addEventListener("click", async (event) => {
      event.preventDefault();
      event.stopPropagation();
      const orderId = this.snapshot.entryOrderId;
      if (!this.snapshot.entryCanCancel || !orderId || !this.onCancelOrder) return;
      cancel.disabled = true;
      cancel.textContent = "Canceling…";
      try {
        const result = await this.onCancelOrder(orderId);
        if (result !== false) this.clear();
      } finally {
        cancel.disabled = false;
        cancel.textContent = "Cancel";
      }
    });

    controls.append(drag, cancel);
    container.appendChild(controls);
    return controls;
  }

  private placeOrderControls(): void {
    const controls = this.orderControls;
    if (
      !controls ||
      !this.snapshot.entryOrderId ||
      (!this.snapshot.entryCanDrag && !this.snapshot.entryCanCancel)
    ) {
      if (controls) controls.style.display = "none";
      return;
    }

    const y = this.priceSeries.priceToCoordinate(this.snapshot.entry);
    if (y == null) {
      // Keep the working-order controls at their last valid coordinate while
      // Lightweight Charts refreshes the scale during a drag/replace cycle.
      return;
    }

    controls.style.top = `${y}px`;
    controls.style.display = "flex";
  }
}
