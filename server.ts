import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, basename, dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { WebSocketServer, WebSocket } from 'ws';
import { encode } from '@msgpack/msgpack';
import { RtexProcess, ExitInfo } from './upstream/src/rtexProcess';
import { ResourceLoader } from './upstream/src/resources';
import type { Diagnostic, DisplayList, RtexEvent } from './upstream/src/protocol';
import type { HostToWebview as Message, WebviewToHost } from './upstream/src/messages';
import { SourceSync } from './sync';

const [serverPath, file, theme] = process.argv.slice(2);
let darkMode = theme === 'dark';
const project = dirname(file),
  main = basename(file);
const buildDir = mkdtempSync(join(tmpdir(), 'nvim-rtex-'));
const engine = new RtexProcess({ serverPath, projectRoot: project, mainFile: main, buildDir });
const loader = new ResourceLoader(process.env);
const sync = new SourceSync(engine, (dl, id, ch) => {
  const font = dl.fonts[id];
  return font && loader.textOf(font, ch);
});
const model = sync.model;
// The main file may not yet have a buffer when starting from an included chapter.
sync.set(main, readFileSync(file, 'utf8'));
const editor = (data: unknown) => process.stdout.write(JSON.stringify(data) + '\n');
const error = (e: unknown) => editor({ type: 'error', message: String(e) });
const base = '/' + randomBytes(24).toString('hex') + '/';
const assets = new Map([
  ['', ['text/html', '../index.html']],
  ['preview.css', ['text/css', '../upstream/preview.css']],
  ['preview.js', ['text/javascript', 'preview.js']],
  ['worker.mjs', ['text/javascript', 'worker.mjs']],
]);
let host = '';
const http = createServer((req, res) => {
  const asset =
    req.headers.host === host && req.url?.startsWith(base) && assets.get(req.url.slice(base.length));
  if (!asset) return res.writeHead(404).end();
  res.setHeader('Content-Type', asset[0]);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; connect-src 'self' ws://" +
      host +
      "; worker-src blob:; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; frame-ancestors 'none'",
  );
  res.end(readFileSync(join(__dirname, asset[1])));
});
const sockets = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
http.on('upgrade', (req, socket, head) => {
  if (
    req.headers.host !== host ||
    req.headers.origin !== 'http://' + host ||
    req.url !== base + 'socket'
  )
    return socket.destroy();
  sockets.handleUpgrade(req, socket, head, (ws) => sockets.emit('connection', ws));
});

const viewers = new Set<WebSocket>();
function send(message: Message, to = viewers) {
  if (!to.size) return;
  const bytes = encode(message, { ignoreUndefined: true });
  for (const w of to) if (w.readyState === WebSocket.OPEN) w.send(bytes);
}
let status: Message = { type: 'status', kind: 'busy', text: 'Compiling', tooltip: main };
let screen: Message = { type: 'screen', screen: 'compiling', message: main };
let layout: Extract<Message, { type: 'layout' }> | undefined;
let cursor: { path: string; byte: number } | undefined;
let follow = true;
let queue = Promise.resolve();
function enqueue(job: () => Promise<void>) {
  queue = queue.then(job).catch((e) => {
    error(e);
  });
}
async function reveal(force = false) {
  if (!cursor || !model.hasLayout || !viewers.size || (!follow && !force)) return;
  const target = await sync.forward(cursor.path, cursor.byte);
  if (target) send({ type: 'reveal', ...target, force });
}
const fonts = new Set<string>(),
  images = new Set<string>();
async function resources(lists: DisplayList[], replay = false, to = viewers) {
  const [f, i] = await Promise.all([
    loader.fontsFor(lists, replay ? new Set() : fonts),
    loader.imagesFor(lists, replay ? new Set() : images, {
      project,
      outputs: ['serve', 'bg/pass-0', 'bg/pass-1', 'bg', 'src', 'src-body-0', 'src-body-1'].map((d) =>
        join(buildDir, d),
      ),
    }),
  ]);
  for (const key of f.keys()) fonts.add(key);
  for (const key of i.keys()) images.add(key);
  if (f.size || i.size) send({ type: 'resources', fonts: [...f], images: [...i] }, to);
}
const diagnostics = new Map<string, Diagnostic[]>();
let background = false;
function report(source: string, items: Diagnostic[]) {
  diagnostics.set(source, items);
  editor({ type: 'diagnostics', items: [...diagnostics.values()].flat() });
}
async function render(ev: RtexEvent) {
  switch (ev.event) {
    case 'LayoutUpdate': {
      if (!background) diagnostics.delete('background');
      background = false;
      report('live', []);
      if (ev.compile.state === 'Failed') {
        send(
          (screen = {
            type: 'screen',
            screen: 'error',
            title: 'Compilation failed',
            message: diagnostics.get('background')?.[0]?.message ?? 'Check Neovim diagnostics.',
          }),
        );
        send((status = { type: 'status', kind: 'error', text: 'Failed', tooltip: main }));
        return;
      }
      const layoutVersion = ev.versions.layout_version;
      const keepFromRevision = ev.convergence.state === 'Stale' ? ev.convergence.pending_since : null;
      const input = {
        pages: ev.pages_changed,
        pagesTotal: ev.pages_total,
        placements: ev.placements,
        keepFromRevision,
      };
      model.applyLayout(input);
      sync.cache.clear();
      images.clear();
      const [pdf] = await Promise.all([
        fs.readFile(join(buildDir, 'bg', 'layout-' + layoutVersion + '.pdf')).catch(() => null),
        resources(input.pages.map((p) => p.dl)),
      ]);
      send((layout = { type: 'layout', ...input, layoutVersion, pdf }));
      send((screen = { type: 'screen', screen: null }));
      send({ type: 'banner', text: null });
      send(
        (status = {
          type: 'status',
          kind: ev.compile.state === 'Ok' ? 'live' : 'warn',
          text: ev.compile.state === 'Ok' ? 'Live' : 'Errors',
          tooltip: ev.convergence.state,
        }),
      );
      await reveal();
      break;
    }
    case 'ParagraphUpdate': {
      report('live', ev.diagnostics);
      if (ev.status === 'error') return;
      const revision = ev.versions.source_revision;
      const fragments = ev.status === 'removed' ? [] : ev.fragments;
      model.applyParagraph(ev.par_id, ev.dl, fragments, revision);
      await resources([ev.dl]);
      send({ type: 'paragraph', parId: ev.par_id, dl: ev.dl, fragments, revision });
      send(
        (status = {
          type: 'status',
          kind: 'live',
          text: 'Live',
          tooltip: (ev.timing.total_us / 1000).toFixed(1) + ' ms',
        }),
      );
      await reveal();
      break;
    }
    case 'Diagnostics':
      if (ev.source === 'background') background = true;
      report(ev.source, ev.items);
      break;
    case 'EngineState':
      if (ev.state === 'Failed') {
        send(
          (status = { type: 'status', kind: 'warn', text: 'Engine failed', tooltip: ev.reason || main }),
        );
        error(ev.reason || 'Live typesetting unavailable');
      } else if (ev.state === 'Restarting') {
        send(
          (status = { type: 'status', kind: 'busy', text: 'Restarting', tooltip: ev.reason || main }),
        );
      }
      break;
    case 'BackgroundScheduled':
      send(
        (status = { type: 'status', kind: 'busy', text: 'Compiling', tooltip: ev.reasons.join(', ') }),
      );
      break;
    case 'PdfExported':
      editor({
        type: ev.path && ev.status.state === 'Ok' ? 'info' : 'error',
        message: 'PDF ' + ev.status.state + ' · ' + (ev.path ?? 'export failed'),
      });
      break;
  }
}
// Serialize layouts, asynchronous resource loads and viewer replays. A paragraph
// can arrive while its underlying page is still being prepared.
engine.on('event', (ev: RtexEvent) => enqueue(() => render(ev)));

sockets.on('connection', (ws: WebSocket) => {
  ws.on('error', () => ws.terminate());
  ws.on('close', () => viewers.delete(ws));
  ws.on('message', (raw) => {
    let msg: WebviewToHost;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg) return;
    if (msg.type === 'ready')
      enqueue(async () => {
        if (viewers.has(ws)) return;
        const to = new Set([ws]);
        send({ type: 'config', follow, darkMode, main }, to);
        if (layout) {
          const pages = [...model.pages.values()],
            overlays = [...model.overlays.values()];
          await resources(
            [...pages, ...overlays].map((p) => p.dl),
            true,
            to,
          );
          send({ ...layout, pages }, to);
          for (const ov of overlays) send({ type: 'paragraph', ...ov }, to);
        }
        send(screen, to);
        send(status, to);
        if (ws.readyState === WebSocket.OPEN) viewers.add(ws);
        await reveal();
      });
    if (msg.type === 'jump')
      enqueue(async () => {
        const pos = await sync.inverse(msg.page, msg.x, msg.y, msg.pdfText);
        if (pos) editor({ type: 'jump', ...pos });
      });
    if (msg.type === 'setDarkMode') {
      darkMode = msg.value === true;
      send({ type: 'config', follow, darkMode, main });
    }
    if (msg.type === 'setFollow') {
      follow = msg.value;
      send({ type: 'config', follow, darkMode, main });
      if (follow) reveal().catch(error);
    }
    if (msg.type === 'error') error(msg.message);
    if (msg.type === 'log' && msg.message.startsWith('pdf')) error(msg.message);
    if (msg.type === 'command' && msg.command === 'realtimeTex.recompile')
      engine.send({ cmd: 'request_layout' });
    if (msg.type === 'command' && msg.command === 'realtimeTex.exportPdf') editor({ type: 'export' });
  });
});

let stopping = false;
async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  http.close();
  for (const w of sockets.clients) w.terminate();
  await engine.stop();
  await fs.rm(buildDir, { recursive: true, force: true });
  process.exit(code);
}
engine.on('exit', (e: ExitInfo) => {
  if (!stopping) {
    error(e.error?.message || e.stderrTail.slice(-6).join('\n') || 'RTeX exited');
    void stop(1);
  }
});
process.on('SIGTERM', () => stop());
process.on('SIGINT', () => stop());
process.stdout.on('error', () => stop());
http.on('error', (e) => {
  error(e);
  void stop(1);
});
http.listen(0, '127.0.0.1', () => {
  const addr = http.address();
  if (!addr || typeof addr === 'string') return;
  host = '127.0.0.1:' + addr.port;
  engine.start();
  editor({ type: 'ready', url: 'http://' + host + base });
  const input = createInterface({ input: process.stdin });
  input.on('close', () => stop());
  input.on('line', (line) => {
    try {
      const m = JSON.parse(line);
      const check = (r: { reply: string; message?: string }) => {
        if (r.reply === 'error') error(r.message);
      };
      switch (m.type) {
        case 'unload':
          if (cursor?.path === m.path) cursor = undefined;
          if (!sync.documents.has(m.path)) break;
          try {
            const disk = readFileSync(join(project, m.path), 'utf8');
            if (sync.documents.get(m.path)?.equals(Buffer.from(disk))) break;
            sync.set(m.path, disk);
            engine.send({ cmd: 'set_document', path: m.path, text: disk }, check);
          } catch (e) {
            error(e);
          }
          break;
        case 'document':
          sync.set(m.path, m.text);
          engine.send({ cmd: 'set_document', path: m.path, text: m.text }, check);
          break;
        case 'cursor':
          cursor = { path: m.path, byte: m.byte };
          reveal(m.force).catch(error);
          break;
        case 'export':
          engine.send({ cmd: 'export_pdf', out: resolve(project, m.out) }, check);
          break;
        case 'stop':
          void stop();
      }
    } catch (e) {
      error(e);
    }
  });
});
