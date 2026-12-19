import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { PreviewModel } from '../upstream/webview/model';
import { clickedChar, unitRows } from '../upstream/src/glyphMap';
import type { DisplayList, Fragment, Line } from '../upstream/src/protocol';

const pt = 65536;
const x = 50 * pt;
const baseline = (i: number) => (100 + 12 * i) * pt;

function fragment(...rows: number[]): Fragment {
  return {
    page: 1,
    first_line: 1,
    last_line: rows.length,
    x,
    xs: rows.map(() => x),
    baselines: rows.map(baseline),
    approximate: false,
  };
}

function display(...rows: number[]): DisplayList {
  const lines: Line[] = rows.map((i) => ({
    x,
    y: baseline(i),
    w: 200 * pt,
    h: 7 * pt,
    d: 2 * pt,
    items: [['g', 1, 65, 1, x, baseline(i), 6 * pt]],
  }));
  return {
    lines,
    fonts: { 1: { id: 1, size: 10 * pt } },
    kind: 'page',
    other: [],
    width: 300 * pt,
    height: 500 * pt,
    depth: 0,
    flags: {},
  };
}

function layout(ids = [1, 2, 3]) {
  const rows = ids.map((_, i) => i);
  return {
    pages: [{ page: 1, dl: display(...rows), exact: true, hash: 1 }],
    pagesTotal: 1,
    placements: ids.map((par_id, i) => ({ par_id, kind: 'par', lines: 1, fragments: [fragment(i)] })),
    keepFromRevision: null,
  };
}

test('insertion moves text and click targets until the full layout takes over', () => {
  const m = new PreviewModel();
  m.applyLayout(layout());
  m.applyParagraph(4, display(0), [fragment(1)], 1);
  assert.equal(m.fragmentsFor(4)![0].baselines[0], baseline(1));
  assert.equal(m.fragmentsFor(2)![0].baselines[0], baseline(2));
  assert.equal(m.placements.get(2)![0].baselines[0], baseline(1));
  assert.equal(unitRows(m, 1).get(2)![0].dy, 12 * pt);
  assert.deepEqual(clickedChar(m, 1, x, baseline(1))?.parIds, [4]);
  assert.deepEqual(clickedChar(m, 1, x, baseline(2))?.parIds, [2]);
  m.applyLayout({ ...layout(), keepFromRevision: 1 });
  assert.equal(m.flow(1).extra, 12 * pt);
  m.applyLayout(layout([1, 4, 2, 3]));
  assert.equal(m.flow(1).extra, 0);
  assert.equal(m.fragmentsFor(2)![0].baselines[0], baseline(2));
});

test('wrapped lines shift later live edits without accumulating offsets', () => {
  const m = new PreviewModel();
  m.applyLayout(layout());
  m.applyParagraph(2, display(0), [fragment(1)], 1);
  for (let revision = 2; revision <= 4; revision++) {
    m.applyParagraph(1, display(0, 1, 2), [fragment(0, 1, 2)], revision);
    assert.equal(m.flow(1).extra, 24 * pt);
    assert.equal(m.fragmentsFor(2)![0].baselines[0], baseline(3));
    assert.equal(m.fragmentsFor(3)![0].baselines[0], baseline(4));
    assert.deepEqual(clickedChar(m, 1, x, baseline(3))?.parIds, [2]);
  }
  m.applyParagraph(1, display(0), [fragment(0)], 5);
  assert.equal(m.flow(1).extra, 0);
  assert.equal(m.fragmentsFor(2)![0].baselines[0], baseline(1));
});

test('two independent insertions and removal restore the earlier coordinates', () => {
  const m = new PreviewModel();
  m.applyLayout(layout());
  m.applyParagraph(4, display(0), [fragment(1)], 1);
  m.applyParagraph(5, display(0), [fragment(2)], 2);
  assert.deepEqual(
    [1, 4, 2, 5, 3].map((id) => m.fragmentsFor(id)![0].baselines[0]),
    [0, 1, 2, 3, 4].map(baseline),
  );
  m.dropOverlays([4]);
  assert.equal(m.flow(1).extra, 12 * pt);
  m.dropOverlays();
  assert.equal(m.flow(1).extra, 0);
});

test('splitting a paragraph reuses the space its shortened first half vacated', () => {
  const m = new PreviewModel();
  const input = layout();
  input.placements[0].fragments = [fragment(0, 1)];
  input.placements.splice(1, 1);
  m.applyLayout(input);
  m.applyParagraph(1, display(0), [fragment(0)], 1);
  m.applyParagraph(4, display(0), [fragment(1)], 1);
  assert.equal(m.flow(1).extra, 0);
  assert.equal(m.fragmentsFor(3)![0].baselines[0], baseline(2));
});
