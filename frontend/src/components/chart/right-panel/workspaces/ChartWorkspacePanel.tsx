import CollapsibleCard from "./CollapsibleCard";
import MarketObjectsWidget from "../widgets/MarketObjectsWidget";
import LiquidityWidget from "../widgets/LiquidityWidget";
import PerformanceIndicatorsWidget from "../widgets/PerformanceIndicatorsWidget";
import StructureWidget from "../widgets/StructureWidget";
import MomentumWidget from "../widgets/MomentumWidget";
import CompressionWidget from "../widgets/CompressionWidget";
import TrendStrengthWidget from "../widgets/TrendStrengthWidget";
import BalanceWidget from "../widgets/BalanceWidget";
import RiskWidget from "../widgets/RiskWidget";
import VWAPWidget from "../widgets/VWAPWidget";
import KeyStatsWidget from "../widgets/KeyStatsWidget";

export default function ChartWorkspacePanel() {
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 10,
      }}
    >
      {/* ==========================================================
          Supporting studies
      ========================================================== */}



      <CollapsibleCard workspace="chart" id="MarketObjectsWidget" title="Market Objects"><MarketObjectsWidget /></CollapsibleCard>

      <CollapsibleCard workspace="chart" id="LiquidityWidget" title="Liquidity"><LiquidityWidget /></CollapsibleCard>


      <CollapsibleCard workspace="chart" id="PerformanceIndicatorsWidget" title="Performance Indicators"><PerformanceIndicatorsWidget /></CollapsibleCard>

      {/* ==========================================================
          Market Analysis
      ========================================================== */}

      <CollapsibleCard workspace="chart" id="StructureWidget" title="Structure"><StructureWidget /></CollapsibleCard>

      <CollapsibleCard workspace="chart" id="MomentumWidget" title="Momentum"><MomentumWidget /></CollapsibleCard>

      <CollapsibleCard workspace="chart" id="CompressionWidget" title="Compression"><CompressionWidget /></CollapsibleCard>

      <CollapsibleCard workspace="chart" id="TrendStrengthWidget" title="Trend Strength"><TrendStrengthWidget /></CollapsibleCard>

      <CollapsibleCard workspace="chart" id="BalanceWidget" title="Balance"><BalanceWidget /></CollapsibleCard>

      {/* ==========================================================
          Trade Analysis
      ========================================================== */}


      <CollapsibleCard workspace="chart" id="RiskWidget" title="Risk"><RiskWidget /></CollapsibleCard>

      {/* ==========================================================
          Reference
      ========================================================== */}

      <CollapsibleCard workspace="chart" id="VWAPWidget" title="VWAP"><VWAPWidget /></CollapsibleCard>

      <CollapsibleCard workspace="chart" id="KeyStatsWidget" title="Key Stats"><KeyStatsWidget /></CollapsibleCard>
    </div>
  );
}
