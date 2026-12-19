const { decode } = require('@msgpack/msgpack');
const WebSocket = require('ws');
const assert = require('node:assert/strict');
const [url, mode] = process.argv.slice(2);
const ws = new WebSocket(url.replace('http:', 'ws:') + 'socket', { origin: new URL(url).origin });
const send = (obj) => ws.send(JSON.stringify(obj));
ws.on('open', () => send({ type: 'ready' }));
let layout, fonts, overlay;
ws.on('message', (data) => {
  const m = decode(data);
  console.log(m.type, m.text || m.title || '', m.size || '');
  if (m.type === 'layout') layout = m;
  if (m.type === 'paragraph') overlay = m;
  if (m.type === 'resources') fonts = m.fonts;
  if (m.type === 'reveal') {
    assert.ok(layout.pdf?.length && layout.pages.length && fonts.length);
    assert.equal(m.page, 1);
    assert.ok(m.size);
    if (mode === 'edit') {
      assert.ok(overlay);
      const f = layout.placements.at(-1).fragments[0];
      send({ type: 'jump', page: 1, x: f.x, y: f.baselines[0] });
    }
    ws.close();
  }
});
