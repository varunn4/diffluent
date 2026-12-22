import { errResult, newTraceId, okResult } from '../../domain/result';
import { Result } from '../../domain/types';
import { ApprovedRulesMap, isRuleApproved } from '../registry';

export interface StockEvent {
  readonly eventId: string;
  readonly date: string; // ISO YYYY-MM-DD
  readonly kind: 'RECEIPT' | 'DEMAND';
  readonly qty: number; // integer units for Day 1 discrete SKU
}

export interface OperationalSimInput {
  readonly snapshotId: string;
  readonly decisionVersionId: string;
  readonly scenarioId: string;
  readonly openingStock: number;
  readonly warehouseCapacity?: number;
  readonly safetyStock: number;
  readonly events: readonly StockEvent[];
  readonly approvedRules?: ApprovedRulesMap;
}

export interface OperationalRunResult {
  readonly engineVersion: 'm08-v0.1';
  readonly peakStock: number;
  readonly endingStock: number;
  readonly fulfilledUnits: number;
  readonly unmetDemandUnits: number;
  readonly capacityBreached: boolean;
  readonly capacityStatus?: 'VERIFIED' | 'UNVERIFIED';
  readonly safetyStockBreached: boolean;
}

/**
 * M08 — Deterministic Operational Simulation (BL01 F23-F28 gated).
 * Processes RECEIPT before DEMAND on same date; fulfilment = min(stock, demand).
 */
export function runOperationalSimulation(input: OperationalSimInput): Result<OperationalRunResult> {
  const traceId = newTraceId();
  if (!isRuleApproved(input.approvedRules, 'BL01')) {
    return errResult(
      'PENDING_BUSINESS_RULE',
      [{ field: 'BL01', message: 'M08 Operational Simulation requires Swetha approval of BL01.' }],
      traceId,
    );
  }

  const sorted = [...input.events].sort((a, b) => {
    if (a.date !== b.date) return a.date.localeCompare(b.date);
    if (a.kind === b.kind) return a.eventId.localeCompare(b.eventId);
    return a.kind === 'RECEIPT' ? -1 : 1;
  });

  let stock = input.openingStock;
  let peakStock = stock;
  let fulfilledUnits = 0;
  let unmetDemandUnits = 0;
  let safetyStockBreached = stock < input.safetyStock;

  for (const ev of sorted) {
    if (ev.kind === 'RECEIPT') {
      stock += ev.qty;
      if (stock > peakStock) peakStock = stock;
    } else {
      const fulfilled = Math.min(stock, ev.qty);
      fulfilledUnits += fulfilled;
      unmetDemandUnits += ev.qty - fulfilled;
      stock -= fulfilled;
      if (stock < input.safetyStock) safetyStockBreached = true;
    }
  }

  return okResult(
    {
      engineVersion: 'm08-v0.1',
      peakStock,
      endingStock: stock,
      fulfilledUnits,
      unmetDemandUnits,
      capacityBreached: input.warehouseCapacity !== undefined ? peakStock > input.warehouseCapacity : false,
      capacityStatus: input.warehouseCapacity !== undefined ? 'VERIFIED' : 'UNVERIFIED',
      safetyStockBreached,
    },
    1,
    traceId,
  );
}
