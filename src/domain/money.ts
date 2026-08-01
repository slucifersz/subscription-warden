/**
 * Money is represented as decimal strings everywhere ("12.00").
 * All arithmetic happens on integer cents — floats are forbidden.
 */

export function toCents(amount: string): number {
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(amount.trim());
  if (!m) throw new Error(`invalid money string: "${amount}"`);
  const whole = m[1]!;
  const frac = (m[2] ?? '').padEnd(2, '0');
  return parseInt(whole, 10) * 100 + parseInt(frac || '0', 10);
}

export function fromCents(cents: number): string {
  if (!Number.isInteger(cents) || cents < 0) throw new Error(`invalid cents: ${cents}`);
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

export function addAmounts(a: string, b: string): string {
  return fromCents(toCents(a) + toCents(b));
}

/** a - b, may be negative → returned with leading '-' */
export function subtractAmounts(a: string, b: string): string {
  const d = toCents(a) - toCents(b);
  return d < 0 ? `-${fromCents(-d)}` : fromCents(d);
}

export function compareAmounts(a: string, b: string): number {
  return Math.sign(toCents(a) - toCents(b));
}
