import { hash } from 'node:crypto';
import zlib from 'node:zlib';
import { stableTokenId, windowHashes } from '../../shared/rolling-hash.ts';
import type { Token } from '../frontend/types.ts';

export const WINDOW = 60;

export interface WindowLocation {
  unit: string;
  /** Token index of the window start. */
  index: number;
  line: number;
}

export interface DuplicateIndex {
  /** sha1 (first 8 bytes, hex) of every duplicated window → where it occurs. */
  occurrences: Map<string, WindowLocation[]>;
  /** unit → window index → sha, for duplicated windows only. */
  byUnit: Map<string, Map<number, string>>;
}

export interface RedundancyResult {
  duplication: number;
  mdlBytes: number;
  duplicates: DuplicateIndex;
}

const sha8 = (text: string): string => hash('sha1', text, 'hex').slice(0, 16);

/** Some pair of locations is in different units, or in one unit at least `n` tokens apart. */
function hasNonOverlappingPair(locs: WindowLocation[], n: number): boolean {
  const first = locs[0]!;
  if (locs.some((l) => l.unit !== first.unit)) return true;
  let min = Infinity;
  let max = -Infinity;
  for (const l of locs) {
    min = Math.min(min, l.index);
    max = Math.max(max, l.index);
  }
  return max - min >= n;
}

function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** Group every window by its rolling hash (cheap; may collide, so candidates are confirmed by sha1). */
function candidateBuckets(tokens: ReadonlyMap<string, Token[]>, n: number): Map<string, WindowLocation[]> {
  const buckets = new Map<string, WindowLocation[]>();
  for (const [unit, toks] of tokens) {
    windowHashes(toks.map((t) => stableTokenId(t.t)), n).forEach((key, index) => {
      pushTo(buckets, key, { unit, index, line: toks[index]!.line });
    });
  }
  return buckets;
}

function windowSha(tokens: ReadonlyMap<string, Token[]>, loc: WindowLocation, n: number): string {
  return sha8(tokens.get(loc.unit)!.slice(loc.index, loc.index + n).map((t) => t.t).join(' '));
}

/**
 * A window is duplicated when the same window occurs in another unit, or in the same unit at least
 * `n` tokens away. A cheap rolling hash finds candidates; candidates are then identified by sha1.
 */
export function findDuplicates(tokens: ReadonlyMap<string, Token[]>, n = WINDOW): DuplicateIndex {
  const occurrences = new Map<string, WindowLocation[]>();
  for (const list of candidateBuckets(tokens, n).values()) {
    if (list.length < 2) continue;
    const bySha = new Map<string, WindowLocation[]>();
    for (const loc of list) pushTo(bySha, windowSha(tokens, loc, n), loc);
    for (const [sha, locs] of bySha) if (hasNonOverlappingPair(locs, n)) occurrences.set(sha, locs);
  }
  const byUnit = new Map<string, Map<number, string>>();
  for (const [sha, locs] of occurrences) {
    for (const loc of locs) {
      const m = byUnit.get(loc.unit) ?? new Map<number, string>();
      m.set(loc.index, sha);
      byUnit.set(loc.unit, m);
    }
  }
  return { occurrences, byUnit };
}

/** Share of all tokens covered by at least one duplicated window. */
export function duplicationShare(tokens: ReadonlyMap<string, Token[]>, dups: DuplicateIndex, n = WINDOW): number {
  let total = 0;
  let covered = 0;
  for (const [unit, toks] of tokens) {
    total += toks.length;
    const starts = [...(dups.byUnit.get(unit)?.keys() ?? [])].sort((a, b) => a - b);
    let coveredUntil = 0;
    for (const s of starts) {
      covered += Math.max(0, s + n - Math.max(s, coveredUntil));
      coveredUntil = Math.max(coveredUntil, s + n);
    }
  }
  return total === 0 ? 0 : covered / total;
}

/** Minimum-description-length proxy: brotli (q11, 16 MiB window) of the normalised token stream. */
export function mdlBytes(tokens: ReadonlyMap<string, Token[]>): number {
  const stream = [...tokens.keys()]
    .sort()
    .map((u) => tokens.get(u)!.map((t) => t.t).join(' '))
    .join('\n');
  return zlib.brotliCompressSync(Buffer.from(stream, 'utf8'), {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
      [zlib.constants.BROTLI_PARAM_LGWIN]: 24,
      [zlib.constants.BROTLI_PARAM_SIZE_HINT]: stream.length,
    },
  }).length;
}

export function redundancy(tokens: ReadonlyMap<string, Token[]>, n = WINDOW): RedundancyResult {
  const duplicates = findDuplicates(tokens, n);
  return { duplication: duplicationShare(tokens, duplicates, n), mdlBytes: mdlBytes(tokens), duplicates };
}
