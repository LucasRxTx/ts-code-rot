// Rabin–Karp window hashing with two moduli, kept inside 2^53 so plain numbers stay exact.
const P1 = 2147483647;
const B1 = 1000003;
const P2 = 1000000007;
const B2 = 131071;

/** Token ids must stay below this so `id * B^(n-1) mod P` cannot overflow a double. */
export const MAX_TOKEN_ID = 1 << 21;

function powMod(base: number, exp: number, mod: number): number {
  let r = 1;
  for (let i = 0; i < exp; i++) r = (r * base) % mod;
  return r;
}

/** One key per window of `n` consecutive ids (`ids.length - n + 1` keys, or none if shorter). */
export function windowHashes(ids: ArrayLike<number>, n: number): string[] {
  if (ids.length < n) return [];
  const pw1 = powMod(B1, n - 1, P1);
  const pw2 = powMod(B2, n - 1, P2);
  let h1 = 0;
  let h2 = 0;
  for (let i = 0; i < n; i++) {
    h1 = (h1 * B1 + ids[i]!) % P1;
    h2 = (h2 * B2 + ids[i]!) % P2;
  }
  const out = [`${h1}:${h2}`];
  for (let i = n; i < ids.length; i++) {
    const outgoing = ids[i - n]!;
    h1 = ((((h1 - ((outgoing * pw1) % P1) + P1) % P1) * B1) % P1 + ids[i]!) % P1;
    h2 = ((((h2 - ((outgoing * pw2) % P2) + P2) % P2) * B2) % P2 + ids[i]!) % P2;
    out.push(`${h1}:${h2}`);
  }
  return out;
}

/** Stable small id for a token string (FNV-1a), identical across processes and snapshots. */
export function stableTokenId(token: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < token.length; i++) {
    h ^= token.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % MAX_TOKEN_ID;
}
