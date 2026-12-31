// src/components/chart/ChartToolbarV2.tsx

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { Link, useLocation } from "react-router-dom";
import type {
  CrosshairInfo,
  LiveStatus,
  StudyVisibility,
} from "../chart/ChartTypes";
import type {
  MarketDataMode,
  ReplaySnapshot,
  ReplaySpeed,
} from "../../trading/replay/ReplayTypes";
import CrosshairInfoBox from "./CrosshairInfoBox";
import ChartStudyToggles from "./ChartStudyToggles";
import TapeWarnings from "./TapeWarnings";
import TimeframeButton from "./TimeframeButton";
import TimeframeMenu from "./TimeframeMenu";
import {
  loadTimeframeFavorites,
  saveTimeframeFavorites,
} from "./TimeframeFavorites";
import {
  getTimeframeOption,
  getTimeframeShortLabel,
  normalizeTimeframeId,
} from "./TimeframeRegistry";
import { useWatchlists } from "../watchlists/WatchlistContext";
import "./right-panel/vela-rail.css";

const REPLAY_SPEEDS: ReplaySpeed[] = [
  0.25,
  0.5,
  1,
  2,
  5,
  10,
  25,
  50,
  100,
];

type Props = {
  symbol: string;
  timeframe: string;
  liveStatus: LiveStatus;
  crosshairInfo: CrosshairInfo | null;
  studyVisibility: StudyVisibility;

  marketDataMode: MarketDataMode;
  replaySnapshot: ReplaySnapshot;
  practiceTradingDate: string;

  onSymbolChange: (symbol: string) => void;
  onTimeframeChange: (timeframe: string) => void;
  onStudyVisibilityChange: (visibility: StudyVisibility) => void;

  onMarketDataModeChange: (mode: MarketDataMode) => void;
  onReplayPlay: () => void;
  onReplayPause: () => void;
  onReplayReset: () => void;
  onReplayStepBackward: () => void;
  onReplayStepForward: () => void;
  onReplaySeek: (index: number) => void;
  onReplaySpeedChange: (speed: ReplaySpeed) => void;
  onPracticeTradingDateChange: (tradingDate: string) => void;
};

const compactButton: CSSProperties = {
  height: 27,
  minWidth: 28,
  padding: "0 8px",
  borderRadius: 7,
  border: "1px solid rgba(148,163,184,.22)",
  background: "#080c13",
  color: "#e2e8f0",
  cursor: "pointer",
  fontSize: 11,
  fontWeight: 900,
  lineHeight: 1,
  flexShrink: 0,
};

function formatReplayTime(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return "Waiting for data";

  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(new Date(value * 1000));
}

function normalizeNavigatorSymbol(value: unknown): string {
  return String(value ?? "").trim().toUpperCase();
}

function navigatorWatchlistLabel(name: string): string {
  const trimmed = String(name || "Watchlist").trim();
  if (/^manual watchlist$/i.test(trimmed)) return "Manual";
  if (/^scanner watchlist$/i.test(trimmed)) return "Scanner";
  if (/^vwap \+3 target$/i.test(trimmed)) return "VWAP +3";
  return trimmed.replace(/\s+watchlist$/i, "");
}

export default function ChartToolbarV2({
  symbol,
  timeframe,
  liveStatus,
  crosshairInfo,
  studyVisibility,
  marketDataMode,
  replaySnapshot,
  practiceTradingDate,
  onSymbolChange,
  onTimeframeChange,
  onStudyVisibilityChange,
  onMarketDataModeChange,
  onReplayPlay,
  onReplayPause,
  onReplayReset,
  onReplayStepBackward,
  onReplayStepForward,
  onReplaySeek,
  onReplaySpeedChange,
  onPracticeTradingDateChange,
}: Props) {
  const location = useLocation();
  const onScanner = location.pathname === "/scanner";
  const isConnected =
    liveStatus === "live" || liveStatus === "connected";
  const isReplay = marketDataMode === "replay";
  const isPlaying = replaySnapshot.state === "playing";
  const replayReady =
    replaySnapshot.bars.length > 0 &&
    replaySnapshot.state !== "loading";

  // WATCHLIST NAVIGATOR: keep symbol browsing available while the user stays
  // inside Chart, Level 2, Trading, Coach, News, or any other right workspace.
  const {
    watchlists,
    activeWatchlist,
    activeWatchlistId,
    setActiveWatchlist,
  } = useWatchlists();

  const navigatorWatchlist = activeWatchlist ?? watchlists[0];
  const navigatorSymbols = useMemo(() => {
    const rows = [...(navigatorWatchlist?.symbols ?? [])];

    // Match the Lists workspace: manual symbols keep their saved order, while
    // scanner lists browse from highest score to lowest score.
    if (navigatorWatchlist && !["manual", "custom", "favorites"].includes(navigatorWatchlist.type) && !/manual/i.test(`${navigatorWatchlist.id} ${navigatorWatchlist.name}`)) {
      rows.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
    }

    return Array.from(
      new Set(
        rows
          .map((item) => normalizeNavigatorSymbol(item.symbol))
          .filter(Boolean),
      ),
    );
  }, [navigatorWatchlist]);

  const normalizedNavigatorSymbol = normalizeNavigatorSymbol(symbol);
  const navigatorIndex = navigatorSymbols.indexOf(normalizedNavigatorSymbol);
  const navigatorPosition =
    navigatorIndex >= 0
      ? `${navigatorIndex + 1}/${navigatorSymbols.length}`
      : navigatorSymbols.length > 0
        ? `—/${navigatorSymbols.length}`
        : "—/0";

  const navigateWatchlist = useCallback(
    (direction: -1 | 1) => {
      if (navigatorSymbols.length === 0) return;

      const currentIndex = navigatorSymbols.indexOf(
        normalizeNavigatorSymbol(symbol),
      );
      const nextIndex =
        currentIndex < 0
          ? direction > 0
            ? 0
            : navigatorSymbols.length - 1
          : (currentIndex + direction + navigatorSymbols.length) %
            navigatorSymbols.length;
      const nextSymbol = navigatorSymbols[nextIndex];

      if (nextSymbol && nextSymbol !== normalizeNavigatorSymbol(symbol)) {
        onSymbolChange(nextSymbol);
      }
    },
    [navigatorSymbols, onSymbolChange, symbol],
  );

  const [menuOpen, setMenuOpen] = useState(false);
  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  const modeMenuRef = useRef<HTMLDivElement | null>(null);
  const [favorites, setFavorites] = useState<string[]>(() =>
    loadTimeframeFavorites(),
  );

  const activeId = normalizeTimeframeId(timeframe);
  const maxReplayIndex = Math.max(
    0,
    replaySnapshot.bars.length - 1,
  );

  useEffect(() => {
    saveTimeframeFavorites(favorites);
  }, [favorites]);

  useEffect(() => {
    function handleDocumentPointerDown(event: PointerEvent) {
      if (
        modeMenuRef.current &&
        !modeMenuRef.current.contains(event.target as Node)
      ) {
        setModeMenuOpen(false);
      }
    }

    document.addEventListener(
      "pointerdown",
      handleDocumentPointerDown,
    );

    return () => {
      document.removeEventListener(
        "pointerdown",
        handleDocumentPointerDown,
      );
    };
  }, []);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      ) {
        return;
      }

      if (
        event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLTextAreaElement ||
        event.target instanceof HTMLSelectElement
      ) {
        return;
      }

      const value = Number(event.key);
      if (!Number.isInteger(value) || value < 1 || value > 9) {
        return;
      }

      const target = favorites[value - 1];
      if (!target) return;

      onTimeframeChange(target);
    }

    window.addEventListener("keydown", handleKeyDown);

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [favorites, onTimeframeChange]);

  // Vela's WebGL surface may live in a shadow root. Use the composed event
  // path and capture shortcuts before the renderer's own keyboard handlers.
  const chartBrowseArmed = useRef(false);
  useEffect(() => {
    const velaSelector = '[data-adaline-vela="true"]';
    const interactiveSelector = 'input,textarea,select,button,a,[contenteditable]:not([contenteditable="false"]),[role="button"],[role="dialog"],[role="menu"],[role="listbox"],[role="combobox"],[role="textbox"],[role="slider"]';
    const pathElements = (event: Event) => event.composedPath().filter((node): node is Element => node instanceof Element);
    const isInteractive = (nodes: Element[]) => nodes.some(node => Boolean(node.closest(interactiveSelector)));
    const inChart = (nodes: Element[]) => nodes.some(node => Boolean(node.closest(velaSelector)));
    const navButton = (nodes: Element[]) => nodes.some(node => Boolean(node.closest('[data-adaline-stock-nav="true"]')));
    const handlePointer = (event: PointerEvent) => {
      const nodes = pathElements(event);
      chartBrowseArmed.current = (inChart(nodes) && !isInteractive(nodes)) || navButton(nodes);
      if (chartBrowseArmed.current && inChart(nodes)) {
        const focused = document.activeElement;
        if (focused instanceof HTMLElement && !focused.closest(velaSelector)) focused.blur();
      }
    };
    const handleFocus = (event: FocusEvent) => {
      const nodes = pathElements(event);
      if (!navButton(nodes) && (isInteractive(nodes) || !inChart(nodes))) chartBrowseArmed.current = false;
    };
    const handleWatchlistShortcut = (event: KeyboardEvent) => {
      if (event.key === "Escape") { chartBrowseArmed.current = false; return; }
      const nodes = pathElements(event);
      const onNav = navButton(nodes);
      if (onScanner || event.defaultPrevented || event.repeat || event.isComposing ||
          event.ctrlKey || event.metaKey || (!onNav && isInteractive(nodes)) ||
          document.querySelector('[role="dialog"][aria-modal="true"]') ||
          navigatorSymbols.length < 2) return;
      const chartAvailable = Boolean(document.querySelector(velaSelector));
      const browsing = chartBrowseArmed.current && (onNav || chartAvailable);
      const altArrow = event.altKey && !event.shiftKey &&
        (event.key === "ArrowUp" || event.key === "ArrowDown");
      const plotTab = browsing && event.key === "Tab" && !event.altKey;
      const pageKey = browsing && !event.altKey && !event.shiftKey &&
        (event.key === "PageUp" || event.key === "PageDown");
      if (!plotTab && !pageKey && !(browsing && altArrow)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      navigateWatchlist(event.key === "ArrowUp" || event.key === "PageUp" || (plotTab && event.shiftKey) ? -1 : 1);
    };
    document.addEventListener("pointerdown", handlePointer, true);
    document.addEventListener("focusin", handleFocus, true);
    window.addEventListener("keydown", handleWatchlistShortcut, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointer, true);
      document.removeEventListener("focusin", handleFocus, true);
      window.removeEventListener("keydown", handleWatchlistShortcut, true);
    };
  }, [navigateWatchlist, navigatorSymbols.length, onScanner]);

  const favoriteOptions = useMemo(
    () =>
      favorites
        .map((id) => getTimeframeOption(id))
        .filter(Boolean),
    [favorites],
  );

  function handleTimeframeChange(nextTimeframe: string) {
    onTimeframeChange(normalizeTimeframeId(nextTimeframe));
  }

  function selectMode(mode: MarketDataMode) {
    setModeMenuOpen(false);
    onMarketDataModeChange(mode);
  }

  return (
    <div
      className="chart-toolbar-v2"
      style={{
        position: "relative",
        height: 42,
        display: "flex",
        alignItems: "center",
        gap: 7,
        padding: "0 10px",
        background:
          "linear-gradient(180deg, #171b22 0%, #11151b 100%)",
        borderBottom: "1px solid rgba(255,255,255,.08)",
        color: "#e5e7eb",
        flexShrink: 0,
        zIndex: 30,
        overflow: "visible",
      }}
    >
      <div
        className="mobile-watchlist-navigator"
        style={{
          display: "flex",
          alignItems: "center",
          gap: 4,
          flexShrink: 0,
          padding: "2px 4px",
          borderRadius: 9,
          border: "1px solid rgba(56,189,248,.18)",
          background: "rgba(2,6,23,.72)",
        }}
        title="Watchlist navigator: Prev / Next; click chart for Tab, Shift+Tab, PageDown or PageUp"
      >
        <button
          className="mobile-watchlist-arrow mobile-watchlist-arrow--prev"
          type="button"
          data-adaline-stock-nav="true"
          onClick={() => navigateWatchlist(-1)}
          disabled={navigatorSymbols.length === 0 || (navigatorSymbols.length === 1 && navigatorIndex >= 0)}
          title={`Previous ${navigatorWatchlist?.name ?? "watchlist"} symbol (Alt+↑)`}
          aria-label="Previous watchlist symbol"
          style={{
            ...compactButton,
            width: 54,
            minWidth: 54,
            height: 24,
            padding: "0 4px",
            fontSize: 12,
            color: navigatorSymbols.length ? "#67e8f9" : "#475569",
            opacity: navigatorSymbols.length ? 1 : 0.5,
          }}
        >
          ‹ Prev
        </button>

        <input
          className="mobile-watchlist-symbol"
          value={symbol}
          onChange={(event) =>
            onSymbolChange(event.target.value.toUpperCase())
          }
          aria-label="Chart symbol"
          style={{
            width: 68,
            height: 24,
            background: "#070b12",
            color: "white",
            border: "1px solid rgba(148,163,184,.28)",
            borderRadius: 6,
            padding: "0 7px",
            fontSize: 11,
            fontWeight: 950,
            flexShrink: 0,
            outline: "none",
          }}
        />

        <button
          className="mobile-watchlist-arrow mobile-watchlist-arrow--next"
          type="button"
          data-adaline-stock-nav="true"
          onClick={() => navigateWatchlist(1)}
          disabled={navigatorSymbols.length === 0 || (navigatorSymbols.length === 1 && navigatorIndex >= 0)}
          title={`Next ${navigatorWatchlist?.name ?? "watchlist"} symbol (Tab on Vela plot or Alt+↓)`}
          aria-label="Next watchlist symbol"
          style={{
            ...compactButton,
            width: 54,
            minWidth: 54,
            height: 24,
            padding: "0 4px",
            fontSize: 12,
            color: navigatorSymbols.length ? "#67e8f9" : "#475569",
            opacity: navigatorSymbols.length ? 1 : 0.5,
          }}
        >
          Next ›
        </button>

        <span
          className="mobile-watchlist-position"
          title={
            navigatorIndex >= 0
              ? `${symbol} is ${navigatorPosition} in ${navigatorWatchlist?.name ?? "the active watchlist"}`
              : `${symbol} is not in ${navigatorWatchlist?.name ?? "the active watchlist"}`
          }
          style={{
            minWidth: 34,
            textAlign: "center",
            color: navigatorIndex >= 0 ? "#cbd5e1" : "#64748b",
            fontSize: 9,
            fontWeight: 900,
            fontVariantNumeric: "tabular-nums",
            whiteSpace: "nowrap",
          }}
        >
          {navigatorPosition}
        </span>

        <select
          className="mobile-watchlist-selector"
          value={navigatorWatchlist?.id ?? activeWatchlistId}
          onChange={(event) => setActiveWatchlist(event.target.value)}
          aria-label="Choose watchlist"
          title="Choose the watchlist used by the previous/next symbol buttons"
          style={{
            height: 24,
            width: 88,
            minWidth: 76,
            maxWidth: 104,
            borderRadius: 6,
            border: "1px solid rgba(148,163,184,.22)",
            background: "#080c13",
            color: "#cbd5e1",
            padding: "0 5px",
            fontSize: 9,
            fontWeight: 850,
            outline: "none",
            cursor: "pointer",
          }}
        >
          {watchlists.map((watchlist) => (
            <option key={watchlist.id} value={watchlist.id}>
              {navigatorWatchlistLabel(watchlist.name)}
            </option>
          ))}
        </select>
        <select
          className="vr-symbol-picker"
          aria-label="Choose stock from selected watchlist"
          title="Jump to a stock in this watchlist. Click the Vela plot to browse with Tab / Shift+Tab."
          value={navigatorIndex >= 0 ? normalizedNavigatorSymbol : ""}
          disabled={navigatorSymbols.length === 0}
          onChange={(event) => {
            const next = event.target.value;
            if (navigatorSymbols.includes(next) && next !== normalizedNavigatorSymbol) onSymbolChange(next);
          }}
        >
          <option value="" disabled>{navigatorSymbols.length ? "Pick stock" : "Empty list"}</option>
          {navigatorSymbols.map((ticker) => <option key={ticker} value={ticker}>{ticker}</option>)}
        </select>
      </div>

      {favoriteOptions.map((option) => {
        if (!option) return null;

        const active = activeId === option.id;

        return (
          <TimeframeButton
            key={option.id}
            label={option.shortLabel}
            title={`${option.label} • shortcut ${
              favorites.indexOf(option.id) + 1
            }`}
            active={active}
            onClick={() =>
              handleTimeframeChange(option.id)
            }
          />
        );
      })}

      <button
        type="button"
        onClick={() =>
          setMenuOpen((current) => !current)
        }
        title="More timeframes"
        style={{
          height: 28,
          padding: "0 10px",
          borderRadius: 7,
          border: menuOpen
            ? "1px solid rgba(56,189,248,.55)"
            : "1px solid rgba(255,255,255,.11)",
          background: menuOpen
            ? "rgba(14,165,233,.16)"
            : "#080c13",
          color: "white",
          cursor: "pointer",
          fontWeight: 950,
          flexShrink: 0,
          lineHeight: 1,
        }}
      >
        {getTimeframeOption(activeId)
          ? "More ▾"
          : `${getTimeframeShortLabel(activeId)} ▾`}
      </button>

      <TimeframeMenu
        open={menuOpen}
        activeTimeframe={timeframe}
        favorites={favorites}
        onClose={() => setMenuOpen(false)}
        onSelect={handleTimeframeChange}
        onFavoritesChange={setFavorites}
      />

      <CrosshairInfoBox info={crosshairInfo} />

      <ChartStudyToggles
        visibility={studyVisibility}
        onChange={onStudyVisibilityChange}
      />

      <div style={{ flex: 1, minWidth: 8 }} />

      {!isReplay && <TapeWarnings symbol={symbol} connected={isConnected} />}

      {isReplay ? (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 5,
            minWidth: 0,
            padding: "3px 6px",
            borderRadius: 9,
            border: "1px solid rgba(59,130,246,.25)",
            background: "rgba(15,23,42,.66)",
            boxShadow:
              "inset 0 1px 0 rgba(255,255,255,.035)",
          }}
        >
          <button
            type="button"
            style={compactButton}
            disabled={!replayReady}
            onClick={onReplayStepBackward}
            title="Previous candle"
          >
            ◀
          </button>

          <button
            type="button"
            style={{
              ...compactButton,
              minWidth: 52,
              color: isPlaying ? "#fca5a5" : "#86efac",
              borderColor: isPlaying
                ? "rgba(239,68,68,.34)"
                : "rgba(34,197,94,.34)",
            }}
            disabled={!replayReady}
            onClick={
              isPlaying
                ? onReplayPause
                : onReplayPlay
            }
          >
            {isPlaying ? "Pause" : "Play"}
          </button>

          <button
            type="button"
            style={compactButton}
            disabled={!replayReady}
            onClick={onReplayStepForward}
            title="Next candle"
          >
            ▶
          </button>

          <button
            type="button"
            style={{
              ...compactButton,
              padding: "0 7px",
              color: "#94a3b8",
            }}
            disabled={!replayReady}
            onClick={onReplayReset}
          >
            Reset
          </button>

          <select
            value={replaySnapshot.speed}
            onChange={(event) =>
              onReplaySpeedChange(
                Number(event.target.value) as ReplaySpeed,
              )
            }
            title="Replay speed"
            style={{
              ...compactButton,
              minWidth: 58,
              appearance: "auto",
              padding: "0 5px",
            }}
          >
            {REPLAY_SPEEDS.map((speed) => (
              <option key={speed} value={speed}>
                {speed}x
              </option>
            ))}
          </select>

          <input
            type="range"
            min={0}
            max={maxReplayIndex}
            value={Math.min(
              replaySnapshot.currentIndex,
              maxReplayIndex,
            )}
            disabled={!replayReady}
            onChange={(event) =>
              onReplaySeek(Number(event.target.value))
            }
            aria-label="Replay timeline"
            title="Replay timeline"
            style={{
              width: 122,
              minWidth: 70,
              accentColor: "#38bdf8",
              cursor: replayReady ? "pointer" : "default",
            }}
          />

          <input
            type="date"
            value={practiceTradingDate}
            onChange={(event) =>
              onPracticeTradingDateChange(event.target.value)
            }
            title="Replay trading date"
            aria-label="Replay trading date"
            style={{
              ...compactButton,
              width: 126,
              minWidth: 126,
              padding: "0 7px",
              colorScheme: "dark",
              color: "#bfdbfe",
              borderColor: "rgba(59,130,246,.42)",
              background: "#080c13",
            }}
          />

          <span
            title={
              replaySnapshot.bars.length
                ? `${replaySnapshot.currentIndex + 1} of ${
                    replaySnapshot.bars.length
                  } candles`
                : "Replay data"
            }
            style={{
              minWidth: 116,
              maxWidth: 140,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              color: "#bfdbfe",
              fontSize: 10,
              fontWeight: 850,
              letterSpacing: 0.15,
            }}
          >
            {replaySnapshot.state === "loading"
              ? "Loading replay…"
              : formatReplayTime(
                  replaySnapshot.currentTime,
                )}
          </span>
        </div>
      ) : null}

      <div
        ref={modeMenuRef}
        style={{
          position: "relative",
          flexShrink: 0,
        }}
      >
        <button
          type="button"
          onClick={() =>
            setModeMenuOpen((current) => !current)
          }
          title="Market data mode"
          style={{
            height: 30,
            padding: "0 11px",
            borderRadius: 999,
            border: isReplay
              ? "1px solid rgba(59,130,246,.62)"
              : isConnected
                ? "1px solid rgba(34,197,94,.55)"
                : "1px solid rgba(245,158,11,.55)",
            background: isReplay
              ? "rgba(37,99,235,.20)"
              : isConnected
                ? "rgba(34,197,94,.14)"
                : "rgba(245,158,11,.14)",
            color: isReplay
              ? "#93c5fd"
              : isConnected
                ? "#4ade80"
                : "#fbbf24",
            cursor: "pointer",
            fontSize: 10,
            fontWeight: 950,
            letterSpacing: 0.75,
            lineHeight: 1,
          }}
        >
          {isReplay
            ? "REPLAY ▾"
            : isConnected
              ? "LIVE ▾"
              : "CONNECTING ▾"}
        </button>

        {modeMenuOpen ? (
          <div
            style={{
              position: "absolute",
              top: 35,
              right: 0,
              width: 154,
              padding: 6,
              borderRadius: 9,
              border:
                "1px solid rgba(148,163,184,.22)",
              background: "rgba(8,12,19,.98)",
              boxShadow:
                "0 16px 38px rgba(0,0,0,.48)",
              zIndex: 100,
            }}
          >
            <button
              type="button"
              onClick={() => selectMode("live")}
              style={{
                ...compactButton,
                width: "100%",
                height: 34,
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                border: "none",
                background:
                  marketDataMode === "live"
                    ? "rgba(34,197,94,.14)"
                    : "transparent",
                color:
                  marketDataMode === "live"
                    ? "#86efac"
                    : "#cbd5e1",
              }}
            >
              <span>Live market</span>
              <span>
                {marketDataMode === "live" ? "●" : ""}
              </span>
            </button>

            <button
              type="button"
              onClick={() => selectMode("replay")}
              style={{
                ...compactButton,
                width: "100%",
                height: 34,
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                border: "none",
                background:
                  marketDataMode === "replay"
                    ? "rgba(59,130,246,.16)"
                    : "transparent",
                color:
                  marketDataMode === "replay"
                    ? "#93c5fd"
                    : "#cbd5e1",
              }}
            >
              <span>Trade replay</span>
              <span>
                {marketDataMode === "replay" ? "●" : ""}
              </span>
            </button>

            <div
              style={{
                marginTop: 4,
                padding: "7px 9px 3px",
                borderTop:
                  "1px solid rgba(148,163,184,.12)",
                color: "#64748b",
                fontSize: 9,
                fontWeight: 800,
              }}
            >
              Practice mode coming next
            </div>
          </div>
        ) : null}
      </div>

      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 3,
          padding: 3,
          borderRadius: 999,
          background: "rgba(2,6,23,.96)",
          border: "1px solid rgba(56,189,248,.22)",
          boxShadow:
            "inset 0 1px 0 rgba(255,255,255,.07)",
          flexShrink: 0,
        }}
      >
        <Link
          to="/chart"
          style={{
            padding: "7px 13px",
            borderRadius: 999,
            textDecoration: "none",
            fontSize: 11,
            fontWeight: 950,
            color: !onScanner ? "#031525" : "#cbd5e1",
            background: !onScanner
              ? "linear-gradient(180deg, #67e8f9 0%, #38bdf8 100%)"
              : "transparent",
            boxShadow: !onScanner
              ? "0 0 14px rgba(56,189,248,.2)"
              : "none",
            lineHeight: 1,
          }}
        >
          Chart
        </Link>

        <a href="/paper-bot" style={{padding:"7px 13px",borderRadius:999,textDecoration:"none",fontSize:11,fontWeight:950,color:"#cbd5e1",background:"#111827",whiteSpace:"nowrap",lineHeight:1}}>
          Paper Bot
        </a>
        <Link
          to="/scanner"
          style={{
            padding: "7px 13px",
            borderRadius: 999,
            textDecoration: "none",
            fontSize: 11,
            fontWeight: 950,
            color: onScanner ? "#031525" : "#cbd5e1",
            background: onScanner
              ? "linear-gradient(180deg, #67e8f9 0%, #38bdf8 100%)"
              : "transparent",
            boxShadow: onScanner
              ? "0 0 14px rgba(56,189,248,.2)"
              : "none",
            lineHeight: 1,
          }}
        >
          Scanner
        </Link>
      </div>
    </div>
  );
}