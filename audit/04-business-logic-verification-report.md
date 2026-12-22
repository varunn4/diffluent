# 04 — Business Logic Verification Report

## Independent Calculation & Methodology Checks

1. **Monetary Precision & Currency (`src/engines/finance/fx.ts`, `m07-gross-profit.ts`, `m07-financial-sim.ts`, `frontend/src/payload.ts`):**
   - Zero `parseFloat` calls across `src/`.
   - `fx.ts` uses `BigInt` rationals (`parseDecimal`) with conservative rounding (inflows rounded down, outflows rounded up).
   - `m07-gross-profit.ts` uses `BigInt` half-up division (`divRoundHalfUp`) for weighted-average COGS.
   - `frontend/src/payload.ts` (`majorToMinor`) converts decimal strings (`^\d+(?:\.\d{1,2})?$`) using string padding to integer minor units without binary floating-point math.

2. **BL01 / BL02 / BL03 Master Fixture (`audit_verify.mjs`):**
   - **Inputs:** Opening cash `60L`, W1 outflow `5L`, W2 inflow `20L`, buffer `15L`, free budget `40L`, opening stock `100`, capacity `550`, W1 demand `100`, W2 demand `200`. Proposals `A(180, 18L)`, `B(120, 12L)`, `C(150, 15L)`.
   - **Verified Outputs:**
     - `A+B+C` combined: `combinedFeasible = false`, `combinedCashGapMinor = 5L`, `combinedBudgetGapMinor = 5L`, `combinedPeakStock = 550`.
     - Leave-one-out marginal relief: `[5L, 5L, 5L]` (non-additive, not summed).
     - `M12` repair on `C` (`[150, 100, 90]`, `unitPriceMinor = 1,000,000`): `150` rejected, `90` and `100` feasible, `optimalityClaimed = false`.
     - **Observation:** When `generateRepairCandidates` is called directly without `incrementalGrossProfitMinor` supplied, `ECONOMIC_BENEFIT` falls back to `relevantCostMinor`, ranking `90` (`9L`) ahead of `100` (`10L`) rather than `100` ahead of `90` (where GP is equal and `MINIMUM_DISRUPTION` favours `100`). When `analysis-pipeline.ts` supplies M07 GP, equal-GP tie-breaking applies.

3. **Weighted-Average COGS & Customer Returns (`m07-gross-profit.ts`):**
   - Opening `100 @ 10L` + receipt `100 @ 12L` → weighted average `0.11L/unit`; sale `50` → `cogsMinor = 5.5L`, `closingInventoryCostMinor = 16.5L` (exact match).
   - `NON_RESALEABLE` return computes `Math.max(0, Math.min(originalCost, estimatedProceedsMinor - (recoveryCostsMinor ?? 0)))` and quarantines returned stock outside available-to-sell inventory.

4. **Missing Data & Safeguards:**
   - Missing cost/price components or `UNKNOWN` return condition mark GP `available = false` and list exact `missing` keys (never defaulted to `0`).
   - Unconfigured `stock.safetyStockPolicy` never defaults to `SOFT`.
   - `D06_SALES_DEMAND` rejects `UNKNOWN` `orderStatus` and unreconciled `orderedQty` at ingestion, while `CANCELLED`/`FULFILLED` take precedence in `M02` (`DEMAND_EXCLUDED_STATUS`).
