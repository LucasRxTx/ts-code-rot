// Graph metrics. Plain TypeScript with no compiler dependency, so they can be tested on hand-built graphs.

export interface SimpleEdge {
  from: string;
  to: string;
}

function adjacency(nodes: readonly string[], edges: readonly SimpleEdge[]): Map<string, string[]> {
  const adj = new Map<string, string[]>(nodes.map((n) => [n, []]));
  for (const e of edges) if (adj.has(e.from) && adj.has(e.to) && e.from !== e.to) adj.get(e.from)!.push(e.to);
  return adj;
}

/** MacCormack propagation cost: mean share of the system reachable from a node, itself included. */
export function propagationCost(nodes: readonly string[], edges: readonly SimpleEdge[]): number {
  const n = nodes.length;
  if (n === 0) return 0;
  const adj = adjacency(nodes, edges);
  let total = 0;
  for (const start of nodes) {
    const seen = new Set([start]);
    const stack = [start];
    while (stack.length > 0) {
      for (const next of adj.get(stack.pop()!)!) {
        if (!seen.has(next)) {
          seen.add(next);
          stack.push(next);
        }
      }
    }
    total += seen.size;
  }
  return total / (n * n);
}

/** Tarjan's strongly connected components (iterative, so deep graphs cannot overflow the stack). */
export function stronglyConnected(nodes: readonly string[], edges: readonly SimpleEdge[]): string[][] {
  const adj = adjacency(nodes, edges);
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const out: string[][] = [];
  let counter = 0;

  for (const root of nodes) {
    if (index.has(root)) continue;
    const work: { node: string; next: number }[] = [{ node: root, next: 0 }];
    index.set(root, counter);
    low.set(root, counter++);
    stack.push(root);
    onStack.add(root);
    while (work.length > 0) {
      const frame = work[work.length - 1]!;
      const succ = adj.get(frame.node)!;
      if (frame.next < succ.length) {
        const w = succ[frame.next++]!;
        if (!index.has(w)) {
          index.set(w, counter);
          low.set(w, counter++);
          stack.push(w);
          onStack.add(w);
          work.push({ node: w, next: 0 });
        } else if (onStack.has(w)) {
          low.set(frame.node, Math.min(low.get(frame.node)!, index.get(w)!));
        }
        continue;
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent) low.set(parent.node, Math.min(low.get(parent.node)!, low.get(frame.node)!));
      if (low.get(frame.node) === index.get(frame.node)) {
        const comp: string[] = [];
        let w: string;
        do {
          w = stack.pop()!;
          onStack.delete(w);
          comp.push(w);
        } while (w !== frame.node);
        out.push(comp.sort());
      }
    }
  }
  return out;
}

/** Components with more than one node. */
export function cyclesOf(nodes: readonly string[], edges: readonly SimpleEdge[]): string[][] {
  return stronglyConnected(nodes, edges)
    .filter((c) => c.length > 1)
    .sort((a, b) => a[0]!.localeCompare(b[0]!));
}

/** Newman modularity Q of a partition, on the undirected simple graph. */
/** Distinct unordered node pairs joined by at least one edge (self-loops dropped). */
function undirectedPairs(nodes: readonly string[], edges: readonly SimpleEdge[]): [string, string][] {
  const nodeSet = new Set(nodes);
  const pairs = new Map<string, [string, string]>();
  for (const e of edges) {
    if (e.from === e.to || !nodeSet.has(e.from) || !nodeSet.has(e.to)) continue;
    const pair: [string, string] = e.from < e.to ? [e.from, e.to] : [e.to, e.from];
    pairs.set(pair.join('\0'), pair);
  }
  return [...pairs.values()];
}

export function modularity(nodes: readonly string[], edges: readonly SimpleEdge[], moduleOf: (n: string) => string): number {
  const undirected = undirectedPairs(nodes, edges);
  const m = undirected.length;
  if (m === 0) return 0;
  const inside = new Map<string, number>();
  const degree = new Map<string, number>();
  for (const [a, b] of undirected) {
    const ma = moduleOf(a);
    const mb = moduleOf(b);
    if (ma === mb) inside.set(ma, (inside.get(ma) ?? 0) + 1);
    degree.set(ma, (degree.get(ma) ?? 0) + 1);
    degree.set(mb, (degree.get(mb) ?? 0) + 1);
  }
  let q = 0;
  for (const [mod, d] of degree) q += (inside.get(mod) ?? 0) / m - (d / (2 * m)) ** 2;
  return q;
}

/** Distinct directed (mod(a), mod(b)) pairs with mod(a) ≠ mod(b). */
export function crossModuleEdges(edges: readonly SimpleEdge[], moduleOf: (n: string) => string): number {
  const pairs = new Set<string>();
  for (const e of edges) {
    const a = moduleOf(e.from);
    const b = moduleOf(e.to);
    if (a !== b) pairs.add(`${a}\0${b}`);
  }
  return pairs.size;
}
