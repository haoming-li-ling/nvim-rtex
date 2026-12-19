// Optional real-browser smoke test. Requires Playwright and its Chromium browser.
const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { createInterface } = require('node:readline');
const { once } = require('node:events');
const assert = require('node:assert/strict');

async function run(withFigure) {
  const dir = mkdtempSync(join(tmpdir(), 'rtex-browser-'));
  const file = join(dir, 'main.tex');
  const text = String.raw`\documentclass{article}
\usepackage{tikz}
\begin{document}
Hello from Neovim.

Following paragraph.

Math $x^2+1$.

${withFigure ? String.raw`\tikz\draw[blue] (0,0) circle (5mm);` : ''}

\newpage
\tikz\draw[red,very thick] (0,0) circle (1cm);
\end{document}
`;
  writeFileSync(file, text);
  const proc = spawn(
    process.execPath,
    ['dist/server.cjs', process.env.RTEX || resolve('bin/rtex'), file, 'dark'],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );
  const lines = createInterface({ input: proc.stdout });
  const exited = once(proc, 'exit');
  const send = (data) => proc.stdin.write(JSON.stringify(data) + '\n');
  const errors = [];
  let browser;
  try {
    const { url } = JSON.parse((await once(lines, 'line'))[0]);
    lines.on('line', (l) => {
      if (JSON.parse(l).type === 'error') errors.push(l);
    });
    send({ type: 'document', path: 'main.tex', text });
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 900, height: 850 } });
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.log(msg.text());
    });
    if (withFigure) {
      // Reproduce the ResizeObserver API provided by RexWeb's WebKit.
      await page.addInitScript(() => {
        delete ResizeObserverEntry.prototype.devicePixelContentBoxSize;
        const observe = ResizeObserver.prototype.observe;
        ResizeObserver.prototype.observe = function (target, options) {
          if (options?.box === 'device-pixel-content-box') throw new TypeError('Type error');
          return observe.call(this, target, options);
        };
      });
    }
    await page.goto(url);
    await page.waitForFunction(() => document.querySelector('#pages')?.textContent.includes('Hello'));
    assert.ok(await page.evaluate(() => {
      const pages = [...document.querySelectorAll('.page')];
      return pages.length === 2 && pages.every(p => parseFloat(p.style.height) > 0);
    }));
    // A change in available toolbar space can happen without a window resize.
    await page.evaluate(async () => {
      const bar = document.querySelector('.toolbar');
      const settle = async () => {
        for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
      };
      await settle();
      for (const width of ['455px', '330px', '']) {
        bar.style.width = width;
        await settle();
        if (document.querySelector('#viewport').offsetTop !== bar.offsetHeight) {
          throw new Error('Toolbar height mismatch');
        }
      }
    });
    assert.deepEqual(errors, []);
    const pixels = () =>
      page
        .locator('canvas')
        .first()
        .evaluate((c) => c.toDataURL());
    const initial = await pixels();
    const checkMode = async (dark) => {
      await page.waitForSelector('#darkMode[aria-pressed="' + dark + '"]');
      const filter = await page
        .locator('canvas')
        .first()
        .evaluate((c) => getComputedStyle(c).filter);
      assert.equal(filter.includes('invert'), dark);
    };
    const margin = async () => {
      const { x, y } = await page.locator('canvas').first().boundingBox();
      return page.screenshot({ clip: { x: x + 10, y: y + 10, width: 12, height: 12 } });
    };
    await checkMode(true);
    const darkMargin = await margin();
    await page.click('#darkMode');
    await checkMode(false);
    assert.notDeepEqual(await margin(), darkMargin);
    assert.equal(await pixels(), initial);
    await page.reload();
    await page.waitForFunction(() => document.querySelector('#pages')?.textContent.includes('Hello'));
    await checkMode(false);
    await page.click('#darkMode');
    await checkMode(true);
    send({ type: 'document', path: 'main.tex', text: text.replace('Hello', 'Bonjour') });
    await page.waitForFunction(() => document.querySelector('#pages').textContent.includes('Bonjour'));
    assert.ok((await pixels()) !== initial);
    // Capture both the fast draw and the eventual full pass, even on fast machines.
    await page.evaluate(() => {
      const sheet = document.querySelector('.page');
      const layer = sheet.querySelector('.text-layer');
      const sample = () => {
        const canvas = sheet.querySelector('canvas');
        const word = (prefix) => {
          const span = [...layer.children].find((el) => el.textContent.startsWith(prefix));
          if (!span) return;
          const y = parseFloat(span.style.top);
          const data = canvas
            .getContext('2d')
            .getImageData(parseFloat(span.style.left), y, 45, parseFloat(span.style.fontSize)).data;
          return { y, ink: data.some((v) => v < 100) };
        };
        return {
          extra: parseFloat(sheet.style.paddingBottom),
          added: word('Inserted'),
          next: word('Following'),
        };
      };
      window.framesSeen = [sample()];
      new MutationObserver(() => window.framesSeen.push(sample())).observe(layer, { childList: true });
    });
    const inserted = text
      .replace('Hello', 'Bonjour')
      .replace('Following', 'Inserted paragraph.\n\nFollowing');
    send({ type: 'document', path: 'main.tex', text: inserted });
    await page.waitForFunction(() => window.framesSeen.some((f) => f.added && !f.extra));
    const frames = await page.evaluate(() => window.framesSeen);
    const fast = frames.find((f) => f.extra && f.added);
    assert.ok(fast, JSON.stringify(frames));
    assert.ok(fast.added.ink && fast.next.ink && fast.next.y > fast.added.y + 8, JSON.stringify(fast));
    assert.ok(fast.next.y > frames[0].next.y + 8);
    assert.ok(Math.abs(frames.at(-1).next.y - fast.next.y) < 2);
    console.log('Provisional and final positions', fast, frames.at(-1));
    await page.locator('.page').last().scrollIntoViewIfNeeded();
    await page.waitForFunction(() => {
      const c = [...document.querySelectorAll('canvas')].at(-1);
      if (!c?.width) return false;
      const rgba = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      return rgba.some((r, i) => i % 4 === 0 && r > 200 && rgba[i + 1] < 80);
    });
    assert.match(
      await page
        .locator('canvas')
        .last()
        .evaluate((c) => getComputedStyle(c).filter),
      /invert/,
    );
    await page.click('#zoomOut');
    // Simulate a pre-theme server serving the current bundle without handling theme messages.
    await page.addInitScript(() => {
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (JSON.parse(data).type !== 'setDarkMode') send.call(this, data);
      };
    });
    await page.reload();
    await page.waitForFunction(() => document.querySelector('#pages')?.textContent.includes('Bonjour'));
    await checkMode(true);
    await page.click('#darkMode');
    await checkMode(false);
    assert.notDeepEqual(await margin(), darkMargin);
    assert.deepEqual(errors, []);
    console.log('Browser rendered live edits, math and TikZ');
  } finally {
    if (errors.length) console.error(errors);
    await browser?.close();
    proc.stdin.end();
    await exited;
    rmSync(dir, { recursive: true, force: true });
  }
}
run(false)
  .then(() => run(true))
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
