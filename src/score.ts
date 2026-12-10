import { ruleMetaById } from './rules/index.ts';
import type { Finding, Severity } from './types.ts';

export const SEVERITY_POINTS: Record<Severity, number> = { error: 10, warning: 3, info: 1 };

export function severityPoints(f: Pick<Finding, 'ruleId' | 'severity'>): number {
  return SEVERITY_POINTS[f.severity] * (ruleMetaById.get(f.ruleId)?.weight ?? 1);
}

/**
 * rotIndex = severity points per 100 lines of code (LOC floored at 50 so tiny files are not over-penalised).
 * health   = 100·e^(−rotIndex/10): 0 points → 100, rotIndex 5 → 61, rotIndex 10 → 37, rotIndex 20 → 14.
 */
export function computeHealth(points: number, loc: number): { health: number; rotIndex: number } {
  const rotIndex = (points * 100) / Math.max(loc, 50);
  return { health: Math.round(100 * Math.exp(-rotIndex / 10)), rotIndex: Math.round(rotIndex * 100) / 100 };
}
