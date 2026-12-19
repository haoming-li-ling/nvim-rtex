import type { DisplayList, Fragment } from '../src/protocol';
import type { Overlay } from './model';

const PT = 65536;

// All coordinates are in the last full layout's frame. Each cut inserts a
// horizontal strip of blank paper; its offset includes all earlier strips.
export class PageFlow {
  readonly cuts: { y: number; offset: number }[] = [];
  readonly inserted = new Map<Fragment, number>();
  extra = 0;

  shift(y: number): number {
    for (let i = this.cuts.length - 1; i >= 0; i--) {
      if (y >= this.cuts[i].y) return this.cuts[i].offset;
    }
    return 0;
  }

  fragmentShift(f: Fragment): number {
    return this.inserted.get(f) ?? this.shift(f.baselines[0]);
  }
}

export function pageFlow(
  page: number,
  dl: DisplayList,
  placements: ReadonlyMap<number, Fragment[]>,
  overlays: Iterable<Overlay>,
): PageFlow {
  const flow = new PageFlow();
  const vacated = new Set<number>();
  const changes: { fragment: Fragment; oldEnd?: number; end: number; pitch: number }[] = [];
  for (const overlay of overlays) {
    const placed = placements.get(overlay.parId) ?? [];
    // A split may put the new unit in rows already freed by its predecessor.
    // Count only occupied baselines when looking for the next obstruction.
    for (const old of placed) {
      if (old.page !== page) continue;
      const live = overlay.fragments.find((f) => f.page === page && f.first_line === old.first_line);
      for (const y of old.baselines.slice(live?.baselines.length ?? 0)) vacated.add(y);
    }
    for (const f of overlay.fragments) {
      if (f.page !== page || !f.baselines.length) continue;
      const old = placed.find((p) => p.page === page && p.first_line === f.first_line);
      const oldEnd = old?.baselines.at(-1);
      const end = f.baselines.at(-1)!;
      if (oldEnd !== undefined && end <= oldEnd + 64) continue;
      // TeX sometimes reports zero line height/depth. Prefer actual baseline
      // spacing, then use the text font's nominal 1.2 em line spacing.
      const row = overlay.dl.lines[f.last_line - 1];
      const glyph = row?.items.find((it) => it[0] === 'g');
      const size = glyph && overlay.dl.fonts[String(glyph[1])]?.size;
      const previous = f.baselines.at(-2);
      const pitch =
        previous !== undefined && previous < end ? end - previous : Math.round((size || 10 * PT) * 1.2);
      changes.push({ fragment: f, oldEnd, end, pitch });
    }
  }
  if (!changes.length) return flow;
  const lines = dl.lines.filter((line) => !vacated.has(line.y)).sort((a, b) => a.y - b.y);
  // Full-width cuts cannot independently move two columns.
  if (
    lines.some(
      (l, i) =>
        i &&
        Math.abs(l.y - lines[i - 1].y) < PT &&
        Math.abs(l.x - lines[i - 1].x) > (dl.page_width ?? 600 * PT) * 0.3,
    )
  )
    return flow;

  changes.sort((a, b) => a.fragment.baselines[0] - b.fragment.baselines[0]);
  let offset = 0;
  for (const { fragment, oldEnd, end, pitch } of changes) {
    const first = fragment.baselines[0];
    // A new unit borrows a baseline from a neighbour. Keep it above the
    // displaced rows, even when that baseline belongs to the next paragraph.
    const next = lines.findIndex((l) =>
      oldEnd === undefined ? l.y >= first - pitch * 0.5 : l.y > oldEnd + 64,
    );
    const prev = lines[next < 0 ? lines.length - 1 : next - 1];
    let dy = flow.shift(first);
    if (oldEnd === undefined) {
      const gap = next >= 0 && prev ? lines[next].y - prev.y : pitch;
      const step = gap > pitch * 0.7 && gap < pitch * 1.5 ? gap : pitch;
      dy = Math.max(dy, prev ? prev.y + flow.shift(prev.y) + step - first : 0);
      flow.inserted.set(fragment, dy);
    }
    if (next < 0) {
      flow.extra = Math.max(flow.extra, end + dy + pitch - (dl.page_height ?? Infinity));
      continue;
    }
    const y = lines[next].y;
    const delta = oldEnd === undefined ? end + dy + pitch - (y + offset) : end - oldEnd;
    if (delta <= 64) continue;
    offset += delta;
    const gap = prev ? y - prev.y : pitch;
    const cut = Math.max(flow.cuts.at(-1)?.y ?? 0, y - 0.75 * Math.min(pitch, gap));
    flow.cuts.push({ y: cut, offset });
  }
  flow.extra = Math.max(flow.extra, offset);
  return flow;
}
