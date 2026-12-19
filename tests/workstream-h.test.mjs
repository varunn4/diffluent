// Workstream H — rolling-origin backtesting in M10 (V0.3 Q6 "rolling-origin backtesting when enough
// history exists"; Master spec "rolling-origin validation where data supports").
// Every expected figure below is worked by hand from the series in the test, not read back from the engine.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateForecastModel,
  ROLLING_ORIGIN_MIN_FOLDS,
  ROLLING_ORIGIN_STEP_WEEKS,
} from '../dist/src/engines/forecast/m10-forecasting.js';
import { AdaptiveLearningService } from '../dist/src/learning/m24-learning.js';
import { InMemoryTenantStore } from '../dist/src/repositories/memory-repository.js';
import { testRuleSnapshot } from './helpers/rules.mjs';

const { snapshot: RULES } = await testRuleSnapshot('t-h', ['BL06']);
const SETTINGS = { minimumHistoryWeeks: 26, testWeeks: 6 };
const week = (i) => new Date(Date.UTC(2026, 0, 5) + i * 7 * 86_400_000).toISOString().slice(0, 10); // 5 Jan 2026 is a Monday
const series = (qtys, source = 'SYNTHETIC') => qtys.map((qty, i) => ({ weekStart: week(i), qty, source }));
const evaluate = (observations, settings = SETTINGS) => evaluateForecastModel({ observations, settings, approvedRules: RULES });

test('H: fold windows roll forward one week, train strictly before the origin, forecast the test-window horizon', () => {
  const r = evaluate(series(Array.from({ length: 30 }, (_, i) => i)));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.data.modelVersion, 'm10-v0.4');
  const bt = r.data.rollingOriginBacktest;
  assert.equal(bt.status, 'COMPLETE');
  assert.equal(bt.method, 'ROLLING_ORIGIN');
  assert.equal(bt.windowing, 'EXPANDING');
  assert.equal(bt.horizonWeeks, 6);
  assert.equal(bt.stepWeeks, ROLLING_ORIGIN_STEP_WEEKS);
  // 30 observations, 20 training minimum, 6-week horizon: origins at observations 20..24 → 5 folds.
  assert.equal(bt.foldCount, 5);
  bt.folds.forEach((f, k) => {
    assert.equal(f.trainCount, 20 + k);
    assert.deepEqual(f.trainWindow, { from: week(0), to: week(19 + k) });
    assert.deepEqual(f.testWindow, { from: week(20 + k), to: week(25 + k) });
    assert.equal(f.originWeek, week(20 + k));
    assert.ok(f.trainWindow.to < f.testWindow.from, 'training ends before the forecast origin');
  });
  // The last fold is the approved chronological holdout, so its metrics match the holdout exactly.
  const last = bt.folds[bt.folds.length - 1];
  for (const m of r.data.models) assert.deepEqual(last.metrics[m.model], m.metrics);
  assert.deepEqual(last.testWindow, r.data.testWindow);
  assert.equal(r.data.decisionConfidence, 'UNAVAILABLE');
  assert.equal(r.data.confidenceIntervalAvailable, false);
});

test('H: pooled metrics are worked by hand (naive on y = t; linear is exact)', () => {
  const bt = evaluate(series(Array.from({ length: 30 }, (_, i) => i))).data.rollingOriginBacktest;
  const naive = bt.models.find((m) => m.model === 'NAIVE');
  // Naive predicts origin−1 for weeks origin..origin+5, so the errors are 1..6 in every fold.
  assert.equal(naive.forecastCount, 30);
  assert.equal(naive.metrics.mae, 3.5); // (1+…+6)/6
  assert.equal(naive.metrics.rmse, 3.8944); // √(91/6)
  assert.equal(naive.metrics.bias, 3.5); // actual − prediction, positive = under-forecast
  // WAPE = 5 × 21 / Σ actuals; Σ over folds o=20..24 of (6o + 15) = 735 → 105/735.
  assert.equal(naive.metrics.wape, 0.1429);
  assert.deepEqual(naive.maeByStepsAhead, [1, 2, 3, 4, 5, 6]);
  const linear = bt.models.find((m) => m.model === 'LINEAR');
  assert.deepEqual(linear.metrics, { mae: 0, rmse: 0, wape: 0, bias: 0 });
  assert.equal(bt.selectionMetric, 'WAPE');
  assert.equal(bt.bestModel, 'LINEAR');
  assert.equal(bt.agreesWithHoldoutSelection, true);
});

test('H: no leakage — changing a later observation never changes an earlier fold (mutation probe)', () => {
  const base = series(Array.from({ length: 32 }, (_, i) => 100 + ((i * 37) % 23)));
  const a = evaluate(base).data.rollingOriginBacktest;
  assert.equal(a.foldCount, 7);
  // Perturb observation 29: folds whose test window ends before it (origins 20..23 → test ends 25..28) are untouched.
  const mutated = base.map((o, i) => (i === 29 ? { ...o, qty: o.qty + 500 } : o));
  const b = evaluate(mutated).data.rollingOriginBacktest;
  for (let k = 0; k < 4; k++) assert.deepEqual(b.folds[k], a.folds[k], `fold ${k} must not see week 29`);
  for (let k = 4; k < 7; k++) assert.notDeepEqual(b.folds[k].metrics, a.folds[k].metrics, `fold ${k} forecasts or trains on week 29`);
  // Perturbing training data of the first fold changes it: the fold really refits per origin.
  const early = base.map((o, i) => (i === 3 ? { ...o, qty: o.qty + 500 } : o));
  assert.notDeepEqual(evaluate(early).data.rollingOriginBacktest.folds[0].metrics, a.folds[0].metrics);
});

test('H: insufficient history reports what is missing and estimates nothing', () => {
  // 26 weeks (the approved floor) = exactly one fold, which is the holdout itself.
  const r26 = evaluate(series(Array.from({ length: 26 }, (_, i) => 50 + i)));
  assert.equal(r26.ok, true);
  assert.deepEqual(r26.data.rollingOriginBacktest.status, 'INSUFFICIENT_HISTORY');
  assert.equal(r26.data.rollingOriginBacktest.possibleFolds, 1);
  assert.equal(r26.data.rollingOriginBacktest.minimumFolds, ROLLING_ORIGIN_MIN_FOLDS);
  assert.equal(r26.data.rollingOriginBacktest.additionalObservationsNeeded, 1);
  assert.equal('models' in r26.data.rollingOriginBacktest, false);
  assert.equal(r26.data.models.length, 3, 'the holdout evaluation is still reported');
  // A longer test window needs more history: 30 weeks with a 10-week window → one fold.
  const r30 = evaluate(series(Array.from({ length: 30 }, (_, i) => 50 + i)), { minimumHistoryWeeks: 26, testWeeks: 10 });
  assert.equal(r30.data.rollingOriginBacktest.status, 'INSUFFICIENT_HISTORY');
  assert.equal(r30.data.rollingOriginBacktest.additionalObservationsNeeded, 1);
  // One more week makes the backtest available.
  const r27 = evaluate(series(Array.from({ length: 27 }, (_, i) => 50 + i)));
  assert.equal(r27.data.rollingOriginBacktest.status, 'COMPLETE');
  assert.equal(r27.data.rollingOriginBacktest.foldCount, 2);
});

test('H: a configured training window slides with the origin', () => {
  const r = evaluate(series(Array.from({ length: 30 }, (_, i) => 10 + (i % 5))), { ...SETTINGS, trainingWeeks: 20 });
  const bt = r.data.rollingOriginBacktest;
  assert.equal(bt.windowing, 'SLIDING');
  bt.folds.forEach((f, k) => {
    assert.equal(f.trainCount, 20);
    assert.deepEqual(f.trainWindow, { from: week(k), to: week(19 + k) });
  });
});

test('H: missing weeks are skipped, not zero-filled; folds count usable observations', () => {
  const obs = series(Array.from({ length: 31 }, (_, i) => 40 + i)).filter((_, i) => i !== 10); // week 10 absent
  const r = evaluate(obs);
  assert.equal(r.data.missingWeeks, 1);
  const bt = r.data.rollingOriginBacktest;
  assert.equal(bt.foldCount, 5);
  assert.deepEqual(bt.folds[0].trainWindow, { from: week(0), to: week(20) }); // 20 usable observations span weeks 0..20
  assert.equal(bt.folds[0].originWeek, week(21));
  // A zero-filled week 10 would break the exact linear fit; skipping it keeps the fit exact.
  assert.deepEqual(bt.models.find((m) => m.model === 'LINEAR').metrics, { mae: 0, rmse: 0, wape: 0, bias: 0 });
});

test('H: the backtest is disclosed evidence; holdout selection is unchanged when they disagree', () => {
  // Found by search over seeded series: the holdout picks NAIVE, the backtest prefers the tree.
  const qtys = [101, 128, 112, 135, 120, 123, 139, 112, 105, 130, 123, 104, 117, 133, 131, 125, 155, 142, 148, 166, 138, 168, 169, 168, 154, 154, 134, 138, 161, 138, 170, 156];
  const r = evaluate(series(qtys));
  assert.equal(r.data.selectedModel, 'NAIVE');
  assert.equal(r.data.rollingOriginBacktest.bestModel, 'DECISION_TREE');
  assert.equal(r.data.rollingOriginBacktest.agreesWithHoldoutSelection, false);
  assert.match(r.data.rollingOriginBacktest.note, /selection stays on the approved chronological holdout/);
});

test('H: deterministic, WAPE unavailable on all-zero demand, BL06 still gates', () => {
  const obs = series(Array.from({ length: 34 }, (_, i) => (i * 7919) % 97));
  assert.deepEqual(evaluate(obs).data.rollingOriginBacktest, evaluate(obs).data.rollingOriginBacktest);
  const zeros = evaluate(series(Array.from({ length: 28 }, () => 0))).data.rollingOriginBacktest;
  assert.equal(zeros.selectionMetric, 'MAE');
  for (const m of zeros.models) assert.equal(m.metrics.wape, null);
  assert.equal(zeros.bestModel, 'NAIVE', 'ties go to the simpler model');
  assert.equal(evaluateForecastModel({ observations: obs, settings: SETTINGS }).code, 'PENDING_BUSINESS_RULE');
});

test('H: M24 persists the backtest with the candidate; synthetic history stays labelled', async () => {
  const history = series(Array.from({ length: 30 }, (_, i) => 100 + 2 * i));
  // Published D08 rows backing every observation (M24 never trusts request-supplied history).
  const d08 = new Map(history.map((o) => [o.weekStart, { qty: String(o.qty), source: o.source, ref: `b-h:${o.weekStart}` }]));
  const svc = new AdaptiveLearningService(new InMemoryTenantStore('model-candidates'), {
    demandHistory: async () => d08,
    outcome: async () => null,
    forecastSettings: async () => SETTINGS,
    rules: async () => RULES,
  });
  const maker = { tenantId: 't-h', actorAccountId: 'u-maker', roles: ['MAKER'] };
  const res = await svc.trainCandidateFromVerifiedOutcomes(maker, { modelId: 'm-h1', sku: 'RM-001', locationId: 'WH1', history });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.data.evaluation.containsSyntheticHistory, true);
  assert.equal(res.data.evaluation.rollingOriginBacktest.status, 'COMPLETE');
  assert.equal(res.data.evaluation.rollingOriginBacktest.foldCount, 5);
  assert.ok(JSON.stringify(res.data).length < 200_000, 'the candidate record stays within a KVS value');
});
