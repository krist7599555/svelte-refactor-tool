// Runtime of svelte2solid output (copied next to it; --cx-import points at it): a clsx-style class value mapped through a CSS module.
// A name the module does not define passes through unchanged (global and caller utility classes).
type ClassValue =
  string | number | null | undefined | boolean | ClassValue[] | Record<string, unknown>;
export function cx(m: Record<string, string>, ...v: ClassValue[]): string {
  const out: string[] = [];
  const add = (x: ClassValue): void => {
    if (x === null || x === undefined || x === false || x === true || x === '') return;
    if (typeof x === 'string' || typeof x === 'number')
      for (const t of String(x).split(/\s+/)) {
        if (t) out.push(m[t] ?? t);
      }
    else if (Array.isArray(x)) x.forEach(add);
    else for (const [k, on] of Object.entries(x)) if (on) add(k);
  };
  v.forEach(add);
  return out.join(' ');
}
