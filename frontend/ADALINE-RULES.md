# Adaline chart and Coach rules

## Implemented

The Vela chart and demand scanner call MarketNarrativeEngine.reviewDemand.
Coach reads recorded observations. Existing snapshots lack newer fields.
These are deterministic observations. No model is trained by a conversation.

- A supply origin needs a completed bearish BOS closing below the referenced low, including its wick. Equality, a wick alone, a pending line and CHoCH alone do not qualify. The latest green before the break supplies the full range. An immediately following red with a higher high replaces it. A still higher intervening wick disqualifies the proposed origin.
- Reverse the test for bullish BOS. Keep existing demand and notification boundaries. Report the green lower-wick alternative as context and use it as a fallback if that BOS has no existing demand. On the CPOP 5m fixture, replacing the primary band changes the upper edge from 2.80 to 3.30.
- Chart the nearest eligible supply in red under the demand visibility setting. Keep contained internal supply in analysis. The narrative can therefore describe a smaller band within the displayed parent.
- Only a later candle can count as a visit. Consecutive overlapping bars count once. A close through the far edge disables the band. A close back through the opposite edge reactivates the BOS observation. The original demand story retains its separate failure and reclaim rules.
- The last test reports wick and body fractions. A rejection requires a wick at least half the range and a close back outside. A directional body of at least 65% flags pressure into the band. Both cutoffs are provisional. A wick cannot identify positions or stop orders.
- Track current and prior reaction highs, nearby equal lows, supply and internal demand. The watch text can change on a fresh supply reaction, a weaker rebound or equal lows above demand.
- Protected seller zones remain separate from supply. In 4H, the sweep and adjacent completed high define the band. Only a later touch activates a possible wick target. A strict higher high consumes it. Preview only the newest untapped zone. The chart uses up to 1,500 bars. A demand story freezes its tapped targets before the first demand visit in its own input window, so a later target cannot be backfilled.
- Individual chart stories support 1m, 5m, 15m, 30m, 1h, 4h and 1d. Scanner and Coach capture qualifying 1m, 5m, 15m and 1h ideas. Chart, scanner and Coach do not submit orders through this analysis.

## Pending validation and development

1. Run tests/bos-zones.test.mjs with BOS_REPLAY=1 on the server. Compare default and reversal origins for CPOP and POAS on December 29–31, 2026. Count qualifying examples, failures and visits over up to 12 future bars. A missing BOS produces no candidate. A small sample cannot establish predictive accuracy.
2. Validate the CPOP 4.93 wick, 4.26 rejection and 3.04 equal lows against feed candles. Check whether a strict bearish BOS actually preceded the retest. Verify POAS demand around 1.07 independently on 15m and 4h.
3. Combine daily, 4h and 1h context with lower-timeframe setups using only candles closed at the decision time. Test whether repeated weak rebounds and higher-timeframe overlap improve outcomes.
4. Link equal-low sweeps, reclaims, tape evidence and follow-through in a chronological event history. Compare body and wick progression across visits. Track new targets separately from the original frozen idea.
5. Measure misses, false signals, time to target and failures on unseen symbols and dates. Validate before changing alert boundaries, confidence scoring or execution.
