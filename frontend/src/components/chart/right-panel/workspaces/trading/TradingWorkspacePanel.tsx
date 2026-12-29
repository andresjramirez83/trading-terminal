import CollapsibleCard from "../CollapsibleCard";
import { lazy, Suspense, useEffect, useState, type CSSProperties } from "react";
import AccountWidget from "./AccountWidget";
import { formatTickPrice } from "../../../../../trading/pricing/TickSizeManager";
import QuickOrderWidget from "./QuickOrderWidget";
import CurrentPositionWidget from "./CurrentPositionWidget";
import OrdersCenterWidget from "./OrdersCenterWidget";
import FilledOrdersWidget from "./FilledOrdersWidget";
import TradeJournalWidget from "./TradeJournalWidget";
import PerformanceWidget from "./PerformanceWidget";
import { useTradeEngineStore } from "../../../../../trading/hooks/useTradeEngineStore";
import { useTradeHistoryStore } from "../../../../../trading/hooks/useTradeHistoryStore";

type TradingTab = "quick" | "auto" | "plan";

type TradingWorkspacePanelProps = {
  symbol: string;
  currentPrice: number;
};

const AutoTradeWidget = lazy(() => import("./AutoTradeWidget"));
const TradePlanWidget = lazy(() => import("./TradePlanWidget"));

const DailyPracticeUniverseWidget = lazy(
  () => import("./DailyPracticeUniverseWidget"),
);

const TABS: { id: TradingTab; label: string }[] = [
  { id: "quick", label: "Quick Trade" },
  { id: "auto", label: "Auto Trade" },
  { id: "plan", label: "Plan Trade" },
];

function formatTime(value: number | null): string {
  if (!value) return "—";

  return new Date(value).toLocaleTimeString([], {
    timeZone: "America/Los_Angeles",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function getConnectionLabel(status: string): string {
  switch (status) {
    case "connected":
      return "Connected";
    case "connecting":
      return "Connecting";
    case "reconnecting":
      return "Reconnecting";
    case "error":
      return "Error";
    default:
      return "Disconnected";
  }
}

function getActionLabel(action: string): string {
  switch (action) {
    case "refreshing":
      return "Refreshing Alpaca";
    case "submitting-order":
      return "Submitting Order";
    case "canceling-order":
      return "Canceling Order";
    case "modifying-order":
      return "Modifying Order";
    case "closing-position":
      return "Closing Position";
    case "flattening-positions":
      return "Flattening Positions";
    default:
      return "Idle";
  }
}

export default function TradingWorkspacePanel({
  symbol,
  currentPrice,
}: TradingWorkspacePanelProps) {
  const [activeTab, setActiveTab] = useState<TradingTab>("quick");
  const [autoChartPlan, setAutoChartPlan] = useState<{
    entry: number;
    stop: number;
    target: number;
  } | null>(null);
  const [practiceCenterOpen, setPracticeCenterOpen] = useState(false);

  const safeSymbol = symbol || "—";
  const safePrice = Number.isFinite(currentPrice) ? currentPrice : 0;
  const store = useTradeEngineStore(safeSymbol, safePrice);
  const historyStore = useTradeHistoryStore();

  // MOBILE_CHART_TRADE_PHASE13
  // MOBILE_CHART_TRADE_PHASE16_PRICE_ROUNDING
  // MOBILE_CHART_TRADE_PHASE18_TYPES
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          destination?: "quick" | "auto" | "plan";
          symbol?: string;
          side?: "buy" | "sell";
          entry?: number;
          stop?: number;
          target?: number;
        }>
      ).detail;

      if (!detail) return;

      const eventSymbol = String(detail.symbol ?? "").trim().toUpperCase();
      if (
        eventSymbol &&
        safeSymbol !== "—" &&
        eventSymbol !== safeSymbol.trim().toUpperCase()
      ) {
        return;
      }

      const normalizeTradePrice = (value: number): number => {
        const decimals = value < 1 ? 4 : 2;
        const factor = 10 ** decimals;
        return Math.round((value + Number.EPSILON) * factor) / factor;
      };

      const rawEntry = Number(detail.entry);
      const rawStop = Number(detail.stop);
      const rawTarget = Number(detail.target);

      if (
        !Number.isFinite(rawEntry) ||
        !Number.isFinite(rawStop) ||
        !Number.isFinite(rawTarget)
      ) {
        return;
      }

      const entry = normalizeTradePrice(rawEntry);
      const stop = normalizeTradePrice(rawStop);
      const target = normalizeTradePrice(rawTarget);
      const destination = detail.destination ?? "plan";

      if (destination === "quick") {
        store.updateQuickOrder({
          side: detail.side === "sell" ? "sell" : "buy",
          sizingMode: "shares",
          shares:
            Number(store.quickOrder.shares) > 0
              ? Math.floor(Number(store.quickOrder.shares))
              : 100,
          orderType: "limit",
          limitPrice: entry,
          bracketEnabled: true,
          bracketStop: stop,
          bracketTarget: target,
        });
        setActiveTab("quick");
        return;
      }

      if (destination === "auto") {
        setAutoChartPlan({ entry, stop, target });
        setActiveTab("auto");
        return;
      }

      store.updateTradePlan({
        side: detail.side === "sell" ? "short" : "long",
        entry,
        stop,
        target,
        shares:
          Number(store.tradePlan.shares) > 0
            ? Math.floor(Number(store.tradePlan.shares))
            : 100,
      });
      setActiveTab("plan");
    };

    window.addEventListener("trading-terminal:quick-trade-plan", handler);
    return () =>
      window.removeEventListener("trading-terminal:quick-trade-plan", handler);
  }, [
    safeSymbol,
    store.quickOrder.shares,
    store.tradePlan.shares,
    store.updateQuickOrder,
    store.updateTradePlan,
  ]);

  const connected = store.connectionStatus === "connected";
  const busy = store.executionLoading;
  const hasError = Boolean(store.executionError);
  const actionLabel = getActionLabel(store.executionAction);
  const connectionLabel = getConnectionLabel(store.connectionStatus);
  const isLiveMode = store.executionMode === "live";

  const handleModeChange = async (mode: "paper" | "live") => {
    if (mode === store.executionMode || busy) return;

    if (
      mode === "live" &&
      !window.confirm(
        "Switch to LIVE trading? Orders will be sent to your real Alpaca account.",
      )
    ) {
      return;
    }

    await store.switchTradingMode(mode);
  };

  const selectedTradeOrderIds = new Set(
    store.selectedTrade?.links.alpacaOrderIds ?? [],
  );

  const activeAlpacaOrderCount = store.openOrders.filter((order) => {
    if (selectedTradeOrderIds.has(order.id)) return true;

    return (
      store.selectedTrade != null &&
      order.symbol.trim().toUpperCase() ===
        store.selectedTrade.symbol.trim().toUpperCase()
    );
  }).length;

  const handleSendPlanToOrder = async () => {
    await store.submitTradePlan();
  };

  return (
    <div className="vr-workspace" style={styles.panel}>
      <div className="vr-trading-heading" style={styles.header}>
        <div>
          <div className="vr-kicker" style={styles.kicker}>Trading Module</div>
          <div className="vr-symbol-title" style={styles.title}>{safeSymbol}</div>
        </div>

        <div className="vr-price-box" style={styles.priceBox}>
          <div className="vr-kicker" style={styles.priceLabel}>Last</div>
          <div className="vr-price" style={styles.price}>
            {safePrice > 0 ? `$${formatTickPrice(safePrice)}` : "—"}
          </div>
        </div>
      </div>

      <CollapsibleCard workspace="trade" id="execution" title="Execution Hub">
<section className="vr-execution" style={styles.statusCard}>
        <div className="vr-segments" style={styles.modeSelector}>
          {(["paper", "live"] as const).map((mode) => {
            const active = store.executionMode === mode;
            const live = mode === "live";

            return (
              <button
                key={mode}
                className="vr-segment vr-mode"
                aria-pressed={active}
                data-mode={mode}
                type="button"
                onClick={() => void handleModeChange(mode)}
                disabled={busy}
                style={{
                  ...styles.modeButton,
                  color: active
                    ? live
                      ? "#fecaca"
                      : "#bfdbfe"
                    : "#94a3b8",
                  borderColor: active
                    ? live
                      ? "rgba(248,113,113,.55)"
                      : "rgba(96,165,250,.55)"
                    : "rgba(148,163,184,.16)",
                  background: active
                    ? live
                      ? "rgba(127,29,29,.28)"
                      : "rgba(37,99,235,.22)"
                    : "rgba(15,23,42,.6)",
                  opacity: busy ? 0.55 : 1,
                }}
              >
                {mode.toUpperCase()}
              </button>
            );
          })}
        </div>

        <div className="vr-status-top" style={styles.statusTop}>
          <div>
            <div className="vr-kicker" style={styles.statusLabel}>Execution Hub</div>
            <div className="vr-status-title" style={styles.statusTitle}>
              {busy
                ? actionLabel
                : hasError
                  ? "Action Needed"
                  : connected
                    ? "Alpaca Connected"
                    : connectionLabel}
            </div>
          </div>

          <div
            style={{
              ...styles.statusPill,
              color: busy
                ? "#facc15"
                : hasError
                  ? "#fecaca"
                  : connected
                    ? "#bbf7d0"
                    : "#cbd5e1",
              borderColor: busy
                ? "rgba(250,204,21,.45)"
                : hasError
                  ? "rgba(248,113,113,.45)"
                  : connected
                    ? "rgba(34,197,94,.45)"
                    : "rgba(148,163,184,.25)",
              background: busy
                ? "rgba(250,204,21,.1)"
                : hasError
                  ? "rgba(127,29,29,.18)"
                  : connected
                    ? "rgba(22,163,74,.14)"
                    : "rgba(15,23,42,.8)",
            }}
          >
            {busy
              ? "WORKING"
              : hasError
                ? "ERROR"
                : connected
                  ? isLiveMode
                    ? "LIVE"
                    : "PAPER"
                  : connectionLabel.toUpperCase()}
          </div>
        </div>

        <div className="vr-metric-grid" style={styles.statusGrid}>
          <StatusMetric label="Connection" value={connectionLabel} />
          <StatusMetric label="Action" value={actionLabel} />
          <StatusMetric
            label="Refreshes"
            value={String(store.executionRefreshCount)}
          />
          <StatusMetric
            label="Updated"
            value={formatTime(store.executionUpdatedAt)}
          />
        </div>

        {store.executionMessage && !store.executionError && (
          <div className="vr-info-message" style={styles.messageGood}>{store.executionMessage}</div>
        )}

        {store.executionError && (
          <div className="vr-error-message" style={styles.messageBad}>{store.executionError}</div>
        )}

        <button
          type="button"
          className="vr-refresh"
          onClick={store.refreshTradingData}
          disabled={busy}
          style={{
            ...styles.refreshButton,
            opacity: busy ? 0.55 : 1,
            cursor: busy ? "not-allowed" : "pointer",
          }}
        >
          Refresh Alpaca
        </button>
      </section>
</CollapsibleCard>

      <CollapsibleCard workspace="trade" id="account" title="Account"><AccountWidget account={store.account} /></CollapsibleCard>

      <CollapsibleCard workspace="trade" id="orderEntry" title="Order Entry">
<section className="vr-module" style={styles.moduleCard}>
        <div className="vr-segments" style={styles.tabRow}>
          {TABS.map((tab) => {
            const active = activeTab === tab.id;

            return (
              <button
                key={tab.id}
                className="vr-segment"
                aria-pressed={active}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                style={{
                  ...styles.tabButton,
                  color: active ? "#ffffff" : "#94a3b8",
                  background: active
                    ? "rgba(37, 99, 235, 0.22)"
                    : "rgba(15, 23, 42, 0.65)",
                  borderColor: active
                    ? "rgba(96, 165, 250, 0.55)"
                    : "rgba(148, 163, 184, 0.16)",
                }}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div style={styles.moduleBody}>
          {activeTab === "quick" && (
            <QuickOrderWidget
              order={store.quickOrder}
              mode={store.executionMode}
              notice={store.quickNotice}
              currentPrice={safePrice}
              onChange={store.updateQuickOrder}
              onSubmit={store.submitQuickOrder}
            />
          )}

          {activeTab === "auto" && (
            <Suspense fallback={<ModuleLoading label="Auto Trade" />}>
              <AutoTradeWidget
                symbol={safeSymbol}
                currentPrice={safePrice}
                mode={store.executionMode === "live" ? "live" : "paper"}
                chartPlan={autoChartPlan}
              />
            </Suspense>
          )}

          {activeTab === "plan" && (
            <Suspense fallback={<ModuleLoading label="Plan Trade" />}>
              <TradePlanWidget
                plan={store.tradePlan}
                stats={store.tradePlanStats}
                currentPrice={safePrice}
                tradeStatus={store.selectedTrade?.status ?? null}
                alpacaOrderCount={activeAlpacaOrderCount}
                executionLoading={store.executionLoading}
                executionMessage={store.executionMessage}
                onChange={store.updateTradePlan}
                onSendToOrder={handleSendPlanToOrder}
                onSendToPosition={store.syncPlanToPosition}
              />
            </Suspense>
          )}
        </div>
      </section>
</CollapsibleCard>

      <CollapsibleCard workspace="trade" id="position" title="Current Position">
<CurrentPositionWidget
        position={store.currentPosition}
        stats={store.currentPositionStats}
        currentPrice={safePrice}
        protection={store.positionProtection}
        positionStage={store.positionStage}
        protectionOwner={store.positionProtectionOwner}
        workingOrderStatus={store.workingOrderStatus}
        executionLoading={store.executionLoading}
        trailEnabled={store.serverTrailEnabled}
        extendedProtectionLoading={store.extendedProtectionLoading}
        canConvertToExtendedProtection={
          store.executionMode !== "practice" &&
          store.positionStage === "live" &&
          store.positionProtectionOwner === "alpaca" &&
          store.currentPosition.side === "long"
        }
        onChange={store.updateCurrentPosition}
        onEditStop={store.editLiveStop}
        onMoveStopToBreakEven={store.moveStopToBreakEven}
        onToggleTrailingStop={store.toggleTrailingStop}
        onConvertToExtendedProtection={store.convertToExtendedProtection}
        onClosePosition={store.closePosition}
        onClosePositionPercent={store.closePositionPercent}
        onFlattenAllPositions={store.flattenAllPositions}
      />
</CollapsibleCard>

      <CollapsibleCard workspace="trade" id="orders" title="Working Orders & Positions">
<OrdersCenterWidget
        orders={store.allOpenOrders}
        positions={store.allPositions}
        rawPositions={store.allRawPositions}
        recentBrokerOrders={store.recentBrokerOrders}
        autoTradeStatus={store.autoTradeStatus}
        mode={store.executionMode === "live" ? "live" : "paper"}
        onCancelOrder={store.cancelOpenOrder}
      />
</CollapsibleCard>

      <CollapsibleCard workspace="trade" id="fills" title="Order Fills"><FilledOrdersWidget orders={historyStore.filledOrders} /></CollapsibleCard>

      <section className="vr-practice-card" style={styles.practiceToggleCard}>
        <div>
          <div className="vr-kicker" style={styles.statusLabel}>Practice Center</div>
          <div style={styles.practiceToggleText}>
            {practiceCenterOpen
              ? "Practice tools are loaded."
              : "Load practice analysis only when you need it."}
          </div>
        </div>

        <button
          type="button"
          onClick={() => setPracticeCenterOpen((current) => !current)}
          style={styles.practiceToggleButton}
        >
          {practiceCenterOpen ? "Close" : "Open"}
        </button>
      </section>

      {practiceCenterOpen && (
        <Suspense
          fallback={
            <section style={styles.practiceLoadingCard}>
              Loading Practice Center…
            </section>
          }
        >
          <DailyPracticeUniverseWidget />
        </Suspense>
      )}

      <CollapsibleCard workspace="trade" id="performance" title="Trade Performance">
<PerformanceWidget
        symbol={safeSymbol}
        performance={historyStore.performance}
      />
</CollapsibleCard>

      <CollapsibleCard workspace="trade" id="journal" title="Trade History">
<TradeJournalWidget
        trades={historyStore.journalTrades}
        coachReviews={historyStore.vwap3CoachReviews}
        coachStudy={historyStore.vwap3CoachStudy}
        personalSummary={historyStore.vwap3CoachPersonalSummary}
      />
</CollapsibleCard>
    </div>
  );
}

function ModuleLoading({ label }: { label: string }) {
  return (
    <div style={styles.moduleLoading}>
      Loading {label}…
    </div>
  );
}

function StatusMetric({ label, value }: { label: string; value: string }) {
  return (
    <div className="vr-metric" style={styles.statusMetric}>
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

const styles: Record<string, CSSProperties> = {
  moduleLoading: {
    minHeight: 90,
    display: "grid",
    placeItems: "center",
    color: "#94a3b8",
    fontSize: 11,
    fontWeight: 700,
  },
  practiceToggleCard: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    padding: 12,
    border: "1px solid rgba(148,163,184,.18)",
    borderRadius: 12,
    background: "rgba(15,23,42,.62)",
  },
  practiceToggleText: {
    marginTop: 4,
    fontSize: 11,
    color: "#94a3b8",
    lineHeight: 1.4,
  },
  practiceToggleButton: {
    minWidth: 72,
    padding: "7px 10px",
    borderRadius: 9,
    border: "1px solid rgba(96,165,250,.4)",
    background: "rgba(37,99,235,.18)",
    color: "#bfdbfe",
    fontSize: 11,
    fontWeight: 800,
    cursor: "pointer",
  },
  practiceLoadingCard: {
    padding: 12,
    border: "1px solid rgba(148,163,184,.14)",
    borderRadius: 12,
    background: "rgba(15,23,42,.5)",
    color: "#94a3b8",
    fontSize: 11,
  },
  panel: {
    display: "flex",
    flexDirection: "column",
    gap: 12,
    padding: 12,
    color: "#e5e7eb",
  },
  header: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  kicker: {
    fontSize: 11,
    color: "#94a3b8",
    textTransform: "uppercase",
    letterSpacing: 0.8,
  },
  title: {
    fontSize: 22,
    fontWeight: 800,
  },
  priceBox: {
    textAlign: "right",
    background: "rgba(15, 23, 42, 0.9)",
    border: "1px solid rgba(148, 163, 184, 0.25)",
    borderRadius: 12,
    padding: "8px 10px",
  },
  priceLabel: {
    fontSize: 10,
    color: "#94a3b8",
    textTransform: "uppercase",
  },
  price: {
    fontSize: 16,
    fontWeight: 800,
  },
  statusCard: {
    border: "1px solid rgba(148, 163, 184, 0.22)",
    borderRadius: 16,
    background:
      "linear-gradient(180deg, rgba(15, 23, 42, 0.94), rgba(2, 6, 23, 0.94))",
    padding: 12,
  },
  statusTop: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  modeSelector: {
    display: "grid",
    gridTemplateColumns: "1fr 1fr",
    gap: 8,
    marginBottom: 12,
  },
  modeButton: {
    border: "1px solid",
    borderRadius: 10,
    padding: "8px 10px",
    fontSize: 11,
    fontWeight: 950,
    cursor: "pointer",
  },
  statusLabel: {
    fontSize: 10,
    color: "#94a3b8",
    textTransform: "uppercase",
    letterSpacing: 0.8,
  },
  statusTitle: {
    fontSize: 15,
    fontWeight: 900,
  },
  statusPill: {
    border: "1px solid",
    borderRadius: 999,
    padding: "5px 9px",
    fontSize: 10,
    fontWeight: 950,
    whiteSpace: "nowrap",
  },
  statusGrid: {
    display: "grid",
    gridTemplateColumns: "1fr 1fr",
    gap: 8,
    marginTop: 10,
  },
  statusMetric: {
    display: "grid",
    gap: 3,
    border: "1px solid rgba(148,163,184,.14)",
    background: "rgba(15,23,42,.72)",
    borderRadius: 11,
    padding: "8px 9px",
    fontSize: 10,
    color: "#94a3b8",
  },
  messageGood: {
    marginTop: 10,
    border: "1px solid rgba(34,197,94,.22)",
    background: "rgba(22,163,74,.1)",
    color: "#bbf7d0",
    borderRadius: 11,
    padding: "8px 10px",
    fontSize: 11,
    lineHeight: 1.35,
  },
  messageBad: {
    marginTop: 10,
    border: "1px solid rgba(248,113,113,.3)",
    background: "rgba(127,29,29,.18)",
    color: "#fecaca",
    borderRadius: 11,
    padding: "8px 10px",
    fontSize: 11,
    lineHeight: 1.35,
  },
  refreshButton: {
    width: "100%",
    marginTop: 10,
    border: "1px solid rgba(96,165,250,.35)",
    background: "rgba(37,99,235,.16)",
    color: "#bfdbfe",
    borderRadius: 12,
    padding: "9px",
    fontSize: 11,
    fontWeight: 900,
  },
  moduleCard: {
    border: "1px solid rgba(148, 163, 184, 0.22)",
    borderRadius: 18,
    background:
      "linear-gradient(180deg, rgba(15, 23, 42, 0.96), rgba(2, 6, 23, 0.96))",
    padding: 10,
    boxShadow: "0 20px 50px rgba(0,0,0,.22)",
  },
  tabRow: {
    display: "grid",
    gridTemplateColumns: "1fr 1fr 1fr",
    gap: 8,
    marginBottom: 10,
  },
  tabButton: {
    border: "1px solid",
    borderRadius: 12,
    padding: "10px 6px",
    fontSize: 11,
    fontWeight: 900,
    cursor: "pointer",
  },
  moduleBody: {
    display: "grid",
  },
};
