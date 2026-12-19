import { errResult, newTraceId, okResult } from '../../domain/result';
import { Result } from '../../domain/types';
import { ApprovedRulesMap, isRuleApproved } from '../registry';

/**
 * M10 — Chronological statistical forecasting (BL06; V0.3 Q6, V0.3.1 C2/C3).
 *
 * - History: weekly SKU-location demand from D08 uploads (UPLOAD or clearly labelled SYNTHETIC)
 *   plus verified outcomes recorded later. A verified outcome supersedes an upload for the same week.
 * - Eligibility: at least 26 usable weekly observations. The floor can be raised but never lowered.
 *   Below it: "Insufficient historical data" and no statistical forecast. Missing weeks are never
 *   treated as zero; they are counted and disclosed.
 * - Split: the most recent `testWeeks` observations (approved default 6) are the test set; training
 *   is all eligible history before them, or the most recent `trainingWeeks` of it when configured.
 *   Statistical safeguards: test ≥ 4 weeks and training ≥ 20 weeks.
 * - Models: naive (last training value), linear regression (OLS on time) and a constrained
 *   regression tree (depth ≤ 3, ≥ 4 observations per leaf). All are fitted on training data only.
 * - Metrics on the test set: MAE, RMSE, WAPE (only when total actual demand is non-zero) and bias
 *   (mean actual − prediction, Amendment V0.2 / DEC-007; positive = under-forecast). The model is selected on out-of-sample
 *   WAPE (MAE when WAPE is unavailable); ties go to the simpler model.
 * - Rolling-origin backtest (V0.3 Q6 "when enough history exists"; Master spec "rolling-origin
 *   validation where data supports"). Each fold moves the forecast origin forward one week
 *   (the definition of a rolling origin), refits all three models on observations strictly before
 *   the origin (all of them, or the most recent `trainingWeeks` when configured; at least 20) and
 *   forecasts the next `testWeeks` observations. Enough history = at least
 *   ROLLING_ORIGIN_MIN_FOLDS complete folds; otherwise the backtest reports INSUFFICIENT_HISTORY
 *   and nothing is estimated. The backtest is disclosed evidence: model selection stays on the
 *   approved chronological holdout, and the backtest says whether it agrees.
 * - Numerical decision confidence stays UNAVAILABLE: forecast accuracy is not decision confidence.
 */

/** Approved floor (V0.3 Q6; kept in V0.3.1 C3). Configurable upward only. */
export const FORECAST_FLOOR_WEEKS = 26;
/** Technical safeguards (Varunn to confirm); configurable values may not go below them. */
export const FORECAST_MIN_TEST_WEEKS = 4;
export const FORECAST_MIN_TRAINING_WEEKS = 20;
/** Tree complexity limits (technical safeguard against overfitting). */
export const TREE_MAX_DEPTH = 3;
export const TREE_MIN_LEAF = 4;
/**
 * Rolling-origin safeguards (technical, DEC-008). One fold is the single chronological split, so a
 * rolling-origin backtest only adds evidence with two or more folds. The origin steps one week.
 */
export const ROLLING_ORIGIN_MIN_FOLDS = 2;
export const ROLLING_ORIGIN_STEP_WEEKS = 1;

export type DemandSource = 'UPLOAD' | 'SYNTHETIC' | 'VERIFIED_OUTCOME';

export interface WeeklyDemandObservation {
  /** Monday of the ISO week, YYYY-MM-DD. */
  readonly weekStart: string;
  readonly qty: number;
  readonly source: DemandSource;
  readonly ref?: string;
}

export interface ForecastSettings {
  readonly minimumHistoryWeeks: number;
  readonly testWeeks: number;
  /** Undefined = all eligible history before the test window (V0.3.1 C3). */
  readonly trainingWeeks?: number;
}

export type ForecastModelKind = 'NAIVE' | 'LINEAR' | 'DECISION_TREE';
const MODEL_ORDER: readonly ForecastModelKind[] = ['NAIVE', 'LINEAR', 'DECISION_TREE'];

export interface ForecastMetrics {
  readonly mae: number;
  readonly rmse: number;
  /** Null when total actual test demand is zero. */
  readonly wape: number | null;
  /** Mean (actual − prediction) per Amendment V0.2 (DEC-007); positive = under-forecast. */
  readonly bias: number;
}

export interface ModelEvaluation {
  readonly model: ForecastModelKind;
  readonly metrics: ForecastMetrics;
  readonly predictions: readonly number[];
}

export interface RollingOriginFold {
  /** First forecast week of the fold (the origin). */
  readonly originWeek: string;
  readonly trainCount: number;
  readonly trainWindow: { readonly from: string; readonly to: string };
  readonly testWindow: { readonly from: string; readonly to: string };
  readonly metrics: Readonly<Record<ForecastModelKind, ForecastMetrics>>;
}

export interface RollingOriginModelSummary {
  readonly model: ForecastModelKind;
  /** Pooled over every fold forecast (fold count × horizon). */
  readonly metrics: ForecastMetrics;
  readonly forecastCount: number;
  /** MAE by steps ahead (index 0 = one week ahead), across all folds. */
  readonly maeByStepsAhead: readonly number[];
}

export type RollingOriginBacktest =
  | {
      readonly status: 'INSUFFICIENT_HISTORY';
      readonly possibleFolds: number;
      readonly minimumFolds: number;
      /** Additional usable weekly observations needed before a backtest can run. */
      readonly additionalObservationsNeeded: number;
      readonly message: string;
    }
  | {
      readonly status: 'COMPLETE';
      readonly method: 'ROLLING_ORIGIN';
      readonly windowing: 'EXPANDING' | 'SLIDING';
      readonly horizonWeeks: number;
      readonly stepWeeks: number;
      readonly foldCount: number;
      readonly folds: readonly RollingOriginFold[];
      readonly models: readonly RollingOriginModelSummary[];
      readonly selectionMetric: 'WAPE' | 'MAE';
      readonly bestModel: ForecastModelKind;
      /** True when the backtest's best model is the model selected on the chronological holdout. */
      readonly agreesWithHoldoutSelection: boolean;
      readonly note: string;
    };

export interface ForecastEvaluationResult {
  readonly modelVersion: 'm10-v0.4';
  readonly usableObservations: number;
  readonly missingWeeks: number;
  readonly supersededWeeks: readonly string[];
  readonly containsSyntheticHistory: boolean;
  readonly trainCount: number;
  readonly testCount: number;
  readonly trainWindow: { readonly from: string; readonly to: string };
  readonly testWindow: { readonly from: string; readonly to: string };
  readonly models: readonly ModelEvaluation[];
  readonly selectedModel: ForecastModelKind;
  readonly selectionMetric: 'WAPE' | 'MAE';
  /** True when the selected model is not NAIVE and strictly beats it on the selection metric. */
  readonly beatsNaive: boolean;
  readonly rollingOriginBacktest: RollingOriginBacktest;
  readonly decisionConfidence: 'UNAVAILABLE';
  readonly confidenceIntervalAvailable: false;
}

const round4 = (v: number): number => Number(v.toFixed(4));

function computeMetrics(actuals: readonly number[], preds: readonly number[]): ForecastMetrics {
  const n = actuals.length;
  let abs = 0;
  let sq = 0;
  let bias = 0;
  let totalActual = 0;
  for (let i = 0; i < n; i++) {
    const e = preds[i]! - actuals[i]!;
    abs += Math.abs(e);
    sq += e * e;
    bias += actuals[i]! - preds[i]!;
    totalActual += actuals[i]!;
  }
  return {
    mae: round4(abs / n),
    rmse: round4(Math.sqrt(sq / n)),
    wape: totalActual === 0 ? null : round4(abs / totalActual),
    bias: round4(bias / n),
  };
}

interface Point {
  readonly t: number;
  readonly y: number;
}

function fitLinear(train: readonly Point[]): (t: number) => number {
  const n = train.length;
  const mx = train.reduce((s, p) => s + p.t, 0) / n;
  const my = train.reduce((s, p) => s + p.y, 0) / n;
  let num = 0;
  let den = 0;
  for (const p of train) {
    num += (p.t - mx) * (p.y - my);
    den += (p.t - mx) ** 2;
  }
  const slope = den === 0 ? 0 : num / den;
  const intercept = my - slope * mx;
  return (t) => Math.max(0, intercept + slope * t);
}

type TreeNode = { readonly leaf: number } | { readonly split: number; readonly left: TreeNode; readonly right: TreeNode };

function sse(points: readonly Point[]): number {
  const m = points.reduce((s, p) => s + p.y, 0) / points.length;
  return points.reduce((s, p) => s + (p.y - m) ** 2, 0);
}

/** Deterministic regression tree on the time index; splits only where both sides keep ≥ TREE_MIN_LEAF points. */
function buildTree(points: readonly Point[], depth: number): TreeNode {
  const mean = points.reduce((s, p) => s + p.y, 0) / points.length;
  if (depth >= TREE_MAX_DEPTH || points.length < 2 * TREE_MIN_LEAF) return { leaf: mean };
  const parent = sse(points);
  let best: { split: number; gain: number; i: number } | null = null;
  for (let i = TREE_MIN_LEAF; i <= points.length - TREE_MIN_LEAF; i++) {
    if (points[i - 1]!.t === points[i]!.t) continue;
    const gain = parent - sse(points.slice(0, i)) - sse(points.slice(i));
    if (gain > 1e-9 && (best === null || gain > best.gain)) best = { split: (points[i - 1]!.t + points[i]!.t) / 2, gain, i };
  }
  if (!best) return { leaf: mean };
  return { split: best.split, left: buildTree(points.slice(0, best.i), depth + 1), right: buildTree(points.slice(best.i), depth + 1) };
}

function predictTree(node: TreeNode, t: number): number {
  return 'leaf' in node ? node.leaf : predictTree(t <= node.split ? node.left : node.right, t);
}

/** Fits every model on `train` only; the returned predictors never see later observations. */
function fitModels(train: readonly Point[]): Record<ForecastModelKind, (t: number) => number> {
  const lastTrain = train[train.length - 1]!.y;
  const linear = fitLinear(train);
  const tree = buildTree(train, 0);
  return { NAIVE: () => lastTrain, LINEAR: linear, DECISION_TREE: (t) => predictTree(tree, t) };
}

/** Selection rule shared by the holdout and the backtest: WAPE (MAE when unavailable); ties to the simpler model. */
function selectBest<T extends { readonly model: ForecastModelKind; readonly metrics: ForecastMetrics }>(models: readonly T[]): { best: T; metric: 'WAPE' | 'MAE'; score: (m: T) => number } {
  const metric: 'WAPE' | 'MAE' = models[0]!.metrics.wape === null ? 'MAE' : 'WAPE';
  const score = (m: T): number => (metric === 'WAPE' ? m.metrics.wape! : m.metrics.mae);
  let best = models[0]!;
  for (const m of models.slice(1)) if (score(m) < score(best)) best = m;
  return { best, metric, score };
}

interface WeekPoint extends Point {
  readonly week: string;
}

function rollingOriginBacktest(points: readonly WeekPoint[], s: ForecastSettings, holdoutSelected: ForecastModelKind): RollingOriginBacktest {
  const h = s.testWeeks;
  const step = ROLLING_ORIGIN_STEP_WEEKS;
  // Origin = index of the first forecast observation; training is everything before it.
  const firstOrigin = FORECAST_MIN_TRAINING_WEEKS;
  const lastOrigin = points.length - h;
  const possibleFolds = lastOrigin < firstOrigin ? 0 : Math.floor((lastOrigin - firstOrigin) / step) + 1;
  if (possibleFolds < ROLLING_ORIGIN_MIN_FOLDS) {
    const needed = firstOrigin + h + (ROLLING_ORIGIN_MIN_FOLDS - 1) * step - points.length;
    return {
      status: 'INSUFFICIENT_HISTORY',
      possibleFolds,
      minimumFolds: ROLLING_ORIGIN_MIN_FOLDS,
      additionalObservationsNeeded: Math.max(0, needed),
      message: `A rolling-origin backtest needs at least ${ROLLING_ORIGIN_MIN_FOLDS} folds of ${FORECAST_MIN_TRAINING_WEEKS} training and ${h} forecast weeks; ${possibleFolds} possible. Only the chronological holdout is reported.`,
    };
  }

  const folds: RollingOriginFold[] = [];
  const pooled: Record<ForecastModelKind, { actuals: number[]; preds: number[]; byStep: number[][] }> = {
    NAIVE: { actuals: [], preds: [], byStep: Array.from({ length: h }, () => []) },
    LINEAR: { actuals: [], preds: [], byStep: Array.from({ length: h }, () => []) },
    DECISION_TREE: { actuals: [], preds: [], byStep: Array.from({ length: h }, () => []) },
  };
  for (let origin = firstOrigin; origin <= lastOrigin; origin += step) {
    let train = points.slice(0, origin);
    if (s.trainingWeeks !== undefined) train = train.slice(Math.max(0, train.length - s.trainingWeeks));
    const test = points.slice(origin, origin + h);
    const predictors = fitModels(train);
    const actuals = test.map((p) => p.y);
    const metrics = {} as Record<ForecastModelKind, ForecastMetrics>;
    for (const model of MODEL_ORDER) {
      const preds = test.map((p) => predictors[model](p.t));
      metrics[model] = computeMetrics(actuals, preds);
      const acc = pooled[model];
      preds.forEach((pr, k) => {
        acc.actuals.push(actuals[k]!);
        acc.preds.push(pr);
        acc.byStep[k]!.push(Math.abs(pr - actuals[k]!));
      });
    }
    folds.push({
      originWeek: test[0]!.week,
      trainCount: train.length,
      trainWindow: { from: train[0]!.week, to: train[train.length - 1]!.week },
      testWindow: { from: test[0]!.week, to: test[test.length - 1]!.week },
      metrics,
    });
  }

  const models: RollingOriginModelSummary[] = MODEL_ORDER.map((model) => {
    const acc = pooled[model];
    return {
      model,
      metrics: computeMetrics(acc.actuals, acc.preds),
      forecastCount: acc.actuals.length,
      maeByStepsAhead: acc.byStep.map((errs) => round4(errs.reduce((a, b) => a + b, 0) / errs.length)),
    };
  });
  const { best, metric } = selectBest(models);
  return {
    status: 'COMPLETE',
    method: 'ROLLING_ORIGIN',
    windowing: s.trainingWeeks === undefined ? 'EXPANDING' : 'SLIDING',
    horizonWeeks: h,
    stepWeeks: step,
    foldCount: folds.length,
    folds,
    models,
    selectionMetric: metric,
    bestModel: best.model,
    agreesWithHoldoutSelection: best.model === holdoutSelected,
    note: 'Backtest evidence only: model selection stays on the approved chronological holdout. Forecast accuracy is not decision confidence.',
  };
}

function isMonday(iso: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const d = new Date(`${iso}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(iso) && d.getUTCDay() === 1;
}

const weekIndex = (iso: string): number => Math.round(Date.parse(`${iso}T00:00:00.000Z`) / (7 * 86_400_000));

export function evaluateForecastModel(input: {
  readonly observations: readonly WeeklyDemandObservation[];
  readonly settings: ForecastSettings;
  readonly approvedRules?: ApprovedRulesMap;
}): Result<ForecastEvaluationResult> {
  const traceId = newTraceId();
  if (!isRuleApproved(input.approvedRules, 'BL06')) {
    return errResult('PENDING_BUSINESS_RULE', [{ field: 'BL06', message: 'M10 statistical forecasting requires the active forecasting rule (BL06).' }], traceId);
  }

  const s = input.settings;
  const intOk = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
  if (!intOk(s?.minimumHistoryWeeks) || s.minimumHistoryWeeks < FORECAST_FLOOR_WEEKS) {
    return errResult('VALIDATION_ERROR', [{ field: 'minimumHistoryWeeks', message: `The minimum history is ${FORECAST_FLOOR_WEEKS} weeks and cannot be lowered.` }], traceId);
  }
  if (!intOk(s.testWeeks) || s.testWeeks < FORECAST_MIN_TEST_WEEKS) {
    return errResult('VALIDATION_ERROR', [{ field: 'testWeeks', message: `The test window must be at least ${FORECAST_MIN_TEST_WEEKS} weeks.` }], traceId);
  }
  if (s.trainingWeeks !== undefined && (!intOk(s.trainingWeeks) || s.trainingWeeks < FORECAST_MIN_TRAINING_WEEKS)) {
    return errResult('VALIDATION_ERROR', [{ field: 'trainingWeeks', message: `The training window must be at least ${FORECAST_MIN_TRAINING_WEEKS} weeks.` }], traceId);
  }

  // Merge sources: one observation per week; a verified outcome supersedes an uploaded value.
  const byWeek = new Map<string, WeeklyDemandObservation>();
  const superseded: string[] = [];
  for (const o of input.observations) {
    if (!isMonday(o.weekStart)) {
      return errResult('VALIDATION_ERROR', [{ field: 'weekStart', message: `${o.weekStart} is not the Monday of an ISO week.` }], traceId);
    }
    if (typeof o.qty !== 'number' || !Number.isFinite(o.qty) || o.qty < 0) {
      return errResult('VALIDATION_ERROR', [{ field: 'qty', message: `Week ${o.weekStart}: quantity must be a non-negative number.` }], traceId);
    }
    if (!['UPLOAD', 'SYNTHETIC', 'VERIFIED_OUTCOME'].includes(o.source)) {
      return errResult('VALIDATION_ERROR', [{ field: 'source', message: `Week ${o.weekStart}: unknown source.` }], traceId);
    }
    const prev = byWeek.get(o.weekStart);
    if (!prev) {
      byWeek.set(o.weekStart, o);
    } else if (o.source === 'VERIFIED_OUTCOME' && prev.source !== 'VERIFIED_OUTCOME') {
      byWeek.set(o.weekStart, o);
      superseded.push(o.weekStart);
    } else if (prev.source === 'VERIFIED_OUTCOME' && o.source !== 'VERIFIED_OUTCOME') {
      superseded.push(o.weekStart);
    } else {
      return errResult('VALIDATION_ERROR', [{ field: 'observations', message: `Week ${o.weekStart} has more than one ${o.source} observation.` }], traceId);
    }
  }

  const sorted = [...byWeek.values()].sort((a, b) => a.weekStart.localeCompare(b.weekStart));
  if (sorted.length < s.minimumHistoryWeeks) {
    return errResult(
      'INCOMPLETE',
      [{ field: 'observations', message: `Insufficient historical data: ${sorted.length} usable weekly observations, minimum ${s.minimumHistoryWeeks}. No statistical forecast is produced.` }],
      traceId,
    );
  }

  const first = weekIndex(sorted[0]!.weekStart);
  const points: WeekPoint[] = sorted.map((o) => ({ t: weekIndex(o.weekStart) - first, y: o.qty, week: o.weekStart }));
  const missingWeeks = points[points.length - 1]!.t + 1 - points.length;

  const test = points.slice(points.length - s.testWeeks);
  let train = points.slice(0, points.length - s.testWeeks);
  if (s.trainingWeeks !== undefined) train = train.slice(Math.max(0, train.length - s.trainingWeeks));
  if (train.length < FORECAST_MIN_TRAINING_WEEKS) {
    return errResult('INCOMPLETE', [{ field: 'observations', message: `Only ${train.length} training weeks before the test window; at least ${FORECAST_MIN_TRAINING_WEEKS} are required.` }], traceId);
  }

  // Fit on training data only (no future leakage).
  const predictors = fitModels(train);
  const actuals = test.map((p) => p.y);
  const models: ModelEvaluation[] = MODEL_ORDER.map((model) => {
    const preds = test.map((p) => predictors[model](p.t));
    return { model, metrics: computeMetrics(actuals, preds), predictions: preds.map(round4) };
  });

  const { best: selected, metric: selectionMetric, score } = selectBest(models);
  const naive = models[0]!;

  return okResult(
    {
      modelVersion: 'm10-v0.4',
      usableObservations: points.length,
      missingWeeks,
      supersededWeeks: superseded.sort(),
      containsSyntheticHistory: sorted.some((o) => o.source === 'SYNTHETIC'),
      trainCount: train.length,
      testCount: test.length,
      trainWindow: { from: train[0]!.week, to: train[train.length - 1]!.week },
      testWindow: { from: test[0]!.week, to: test[test.length - 1]!.week },
      models,
      selectedModel: selected.model,
      selectionMetric,
      beatsNaive: selected.model !== 'NAIVE' && score(selected) < score(naive),
      rollingOriginBacktest: rollingOriginBacktest(points, s, selected.model),
      decisionConfidence: 'UNAVAILABLE',
      confidenceIntervalAvailable: false,
    },
    1,
    traceId,
  );
}
