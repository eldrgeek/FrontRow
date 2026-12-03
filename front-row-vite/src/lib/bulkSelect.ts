// Bulk actions on a list (SOMA App Standard §24, 2026-12-02; reference:
// soma-rooms PR #37). Pure helpers, so the rules are tested without a page
// (scripts/test-bulk-select.mjs):
//   - Shift-click selects the range from the last click.
//   - "Select all shown" takes only the rows on screen.
//   - An action says "N of M" when it applies to only some of the selection.
//   - A batch runs each item through the single-item call; every skipped item
//     is named with why, and stays selected.

/** Toggle `id`; with shift held, set the whole range from `anchor` to `id` to the new state. */
export function toggleSelect(selected: ReadonlySet<string>, order: readonly string[], id: string, anchor: string | null, shift: boolean): Set<string> {
  const next = new Set(selected);
  const on = !selected.has(id);
  const a = anchor ? order.indexOf(anchor) : -1;
  const b = order.indexOf(id);
  if (shift && a >= 0 && b >= 0) {
    const [lo, hi] = a < b ? [a, b] : [b, a];
    for (let i = lo; i <= hi; i++) {
      if (on) next.add(order[i]);
      else next.delete(order[i]);
    }
  } else if (on) next.add(id);
  else next.delete(id);
  return next;
}

/** Drop selected ids that are no longer shown (a refresh, a filter). */
export function keepShown(selected: ReadonlySet<string>, shown: readonly string[]): Set<string> {
  const s = new Set(shown);
  const out = new Set<string>();
  selected.forEach((id) => { if (s.has(id)) out.add(id); });
  return out;
}

/** "Revoke 3" or "Revoke 2 of 5". */
export function actionLabel(verb: string, eligible: number, selected: number): string {
  return eligible === selected ? `${verb} ${eligible}` : `${verb} ${eligible} of ${selected}`;
}

export interface Skipped { id: string; name: string; why: string }
export interface BatchResult { done: string[]; skipped: Skipped[] }

/**
 * Run `fn` on each item in turn (one at a time: the single-item route keeps
 * its own checks). Items that do not qualify are skipped with `whyNot`.
 */
export async function runBatch<T extends { id: string }>(
  items: readonly T[],
  nameOf: (t: T) => string,
  whyNot: (t: T) => string | null,
  fn: (t: T) => Promise<unknown>,
): Promise<BatchResult> {
  const done: string[] = [];
  const skipped: Skipped[] = [];
  for (const t of items) {
    const why = whyNot(t);
    if (why) { skipped.push({ id: t.id, name: nameOf(t), why }); continue; }
    try {
      await fn(t);
      done.push(t.id);
    } catch (e) {
      skipped.push({ id: t.id, name: nameOf(t), why: (e as Error).message || 'failed' });
    }
  }
  return { done, skipped };
}

/** One line for the result: what was done, and every skipped item by name. */
export function resultLine(verbPast: string, r: BatchResult): string {
  const head = `${verbPast} ${r.done.length}.`;
  if (!r.skipped.length) return head;
  return `${head} Skipped ${r.skipped.length}: ${r.skipped.map((s) => `${s.name} (${s.why})`).join('; ')}.`;
}
