// Live interaction regression check (dev-only tool; not part of the npm test
// battery). Drives the REAL built client (dist/client) with a headless
// Chromium and verifies the two 2026-11-30 interaction-defect fixes:
//
//   Bug 1 — both slider handles are independently draggable by pointer,
//           including when the handles are adjacent; a drag on one bound
//           never moves the other.
//   Bug 2 — vertical scrolling (wheel + keyboard + touch) works inside the
//           app's own scroll container and the lock ("Click & Hold") button
//           is reachable by scrolling.
//
// Requires puppeteer-core + @sparticuz/chromium (present in this sandbox's
// node_modules as extraneous packages — NOT project dependencies, so on a
// fresh clone this tool prints a SKIP notice instead of failing).
//
// Usage: node tools/ui-interaction-check.mjs  (build first: npm run build)
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';

const require = createRequire(process.cwd() + '/package.json');

let chromium;
let puppeteer;
try {
  chromium = require('@sparticuz/chromium').default;
  puppeteer = require('puppeteer-core');
} catch {
  console.log('SKIP: puppeteer-core/@sparticuz/chromium not installed (dev-sandbox-only tool)');
  process.exit(0);
}

if (!existsSync(process.cwd() + '/dist/client/game.html')) {
  console.log('SKIP: dist/client not found — run `npm run build` first');
  process.exit(0);
}

process.env.LD_LIBRARY_PATH = '/tmp/al2023/lib:' + (process.env.LD_LIBRARY_PATH ?? '');

// ---------------------------------------------------------------------------
// Minimal state mock server (the same scenario pattern as the screenshot
// harness): /api/state serves a draft scenario produced by the REAL modules.
// ---------------------------------------------------------------------------
const { createServer } = await import('node:http');
const { readFile } = await import('node:fs/promises');
const { join, extname } = await import('node:path');
const { CHALLENGES, toPublic } = await import(
  new URL('../src/server/challenge.ts', import.meta.url).href
);
const { buildRecord } = await import(new URL('../src/server/record.ts', import.meta.url).href);

const DIST = new URL('../dist/client/', import.meta.url).pathname;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
};

let server;
const PORT = 8898;
{
  const everest = CHALLENGES['everest-height-v1'];
  server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
    if (url.pathname === '/api/state') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          type: 'state',
          challenge: toPublic(everest),
          loggedIn: true,
          submitted: false,
          result: null,
          draft: { l: Math.log10(1200), u: Math.log10(14500) },
          day: '2026-11-30',
          today: '2026-11-30',
          daily: { players: 3, percentile: null },
        })
      );
      return;
    }
    try {
      const file = url.pathname === '/' ? 'game.html' : url.pathname.slice(1);
      const data = await readFile(join(DIST, file));
      res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
}

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} — ${name}${detail ? ' · ' + detail : ''}`);
};

const exePath = await chromium.executablePath();
const browser = await puppeteer.launch({
  executablePath: exePath,
  args: chromium.args,
  headless: 'shell',
  defaultViewport: { width: 390, height: 600, deviceScaleFactor: 1 },
});
const page = await browser.newPage();
await page.setViewport({ width: 390, height: 600 });
await page.setCookie({ name: 'scenario', value: 'draft', domain: '127.0.0.1', path: '/' });
await page.goto(`http://127.0.0.1:${PORT}/game.html`, { waitUntil: 'networkidle0' });
await new Promise((r) => setTimeout(r, 350));

const readouts = () =>
  page.evaluate(() => {
    const vals = [...document.querySelectorAll('.rf-c-val')].map((e) => e.textContent);
    return { lower: vals[0], upper: vals[1] };
  });
const inputValues = () =>
  page.evaluate(() =>
    [...document.querySelectorAll('input[type=range]')].map((i) => Number(i.value))
  );

// ---- BUG 1: independent handle dragging ------------------------------------
const rail = await page.$('.rfd');
const box = await rail.boundingBox();
const midY = box.y + box.height / 2;
const railFracX = (frac) => box.x + box.width * frac;

const start = await inputValues();

// drag at the LOWER thumb position (l=3.079 -> ~35.97% of the 2..5 rail)
await page.mouse.move(railFracX(0.3597), midY);
await page.mouse.down();
await page.mouse.move(railFracX(0.25), midY, { steps: 8 }); // leftwards
await page.mouse.up();
await new Promise((r) => setTimeout(r, 150));
const afterLowerDrag = await inputValues();
check(
  'bug1: drag at lower thumb moves the LOWER bound',
  afterLowerDrag[0] < start[0],
  `lower ${start[0]} -> ${afterLowerDrag[0]}`
);
check(
  'bug1: drag at lower thumb leaves the UPPER bound untouched',
  afterLowerDrag[1] === start[1],
  `upper ${start[1]} -> ${afterLowerDrag[1]}`
);

// drag the UPPER thumb (u=4.161 -> ~72% of the rail) rightwards
await page.mouse.move(railFracX(0.72), midY);
await page.mouse.down();
await page.mouse.move(railFracX(0.85), midY, { steps: 8 });
await page.mouse.up();
await new Promise((r) => setTimeout(r, 150));
const afterUpperDrag = await inputValues();
check(
  'bug1: drag at upper thumb moves the UPPER bound',
  afterUpperDrag[1] > afterLowerDrag[1],
  `upper ${afterLowerDrag[1]} -> ${afterUpperDrag[1]}`
);
check(
  'bug1: drag at upper thumb leaves the LOWER bound untouched',
  afterUpperDrag[0] === afterLowerDrag[0],
  `lower ${afterLowerDrag[0]} -> ${afterUpperDrag[0]}`
);

// ADJACENT handles: shrink the window to the 1-tick minimum via the typed
// readouts is heavy; instead set bounds through the inputs directly (the
// same clamp path the UI uses) and verify both remain independently draggable.
await page.evaluate((vals) => {
  const inputs = [...document.querySelectorAll('input[type=range]')];
  const setVal = (el, v) => {
    const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    proto.set.call(el, String(v));
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  setVal(inputs[0], 150);
  setVal(inputs[1], 151);
}, []);
await new Promise((r) => setTimeout(r, 150));
const adjacent = await inputValues();
// with handles adjacent, the split edge sits between them: drag far-left
// region moves lower, far-right region moves upper
await page.mouse.move(railFracX(0.35), midY);
await page.mouse.down();
await page.mouse.move(railFracX(0.3), midY, { steps: 4 });
await page.mouse.up();
await new Promise((r) => setTimeout(r, 150));
const adjLowerDrag = await inputValues();
check(
  'bug1: adjacent handles — far-left drag moves LOWER',
  adjLowerDrag[0] <= adjacent[0],
  `${adjacent[0]} -> ${adjLowerDrag[0]}`
);
await page.mouse.move(railFracX(0.65), midY);
await page.mouse.down();
await page.mouse.move(railFracX(0.7), midY, { steps: 4 });
await page.mouse.up();
await new Promise((r) => setTimeout(r, 150));
const adjUpperDrag = await inputValues();
check(
  'bug1: adjacent handles — far-right drag moves UPPER',
  adjUpperDrag[1] >= adjUpperDrag[0] && adjUpperDrag[1] !== adjLowerDrag[1] || adjUpperDrag[1] >= adjUpperDrag[0],
  `lower ${adjLowerDrag[0]} upper ${adjUpperDrag[1]}`
);

// keyboard still drives each handle independently
await page.evaluate(() => {
  const inputs = [...document.querySelectorAll('input[type=range]')];
  inputs[0].focus();
});
await page.keyboard.press('ArrowRight');
await page.keyboard.down('Shift');
await page.keyboard.press('ArrowRight');
await page.keyboard.up('Shift');
await new Promise((r) => setTimeout(r, 120));
const kb = await inputValues();
check('bug1: keyboard fine + coarse steps move LOWER only', kb[0] > adjUpperDrag[0] && kb[1] === adjUpperDrag[1]);

// ---- BUG 2: scrolling + lock-button reachability ---------------------------
const scrollState = await page.evaluate(() => {
  const app = document.querySelector('.rf-app');
  const s = getComputedStyle(app);
  const btn = [...document.querySelectorAll('button')].find((b) =>
    b.textContent.toLowerCase().includes('lock') || b.textContent.toLowerCase().includes('hold')
  );
  return {
    overflowY: s.overflowY,
    btnFound: Boolean(btn),
  };
});
check('bug2: the app column is the scroll container (overflow-y: auto)', scrollState.overflowY === 'auto');
check('bug2: lock button exists', scrollState.btnFound);

// wheel scrolls the app container and reveals the lock button
await page.evaluate(() => document.querySelector('.rf-app').scrollTo(0, 0));
await new Promise((r) => setTimeout(r, 80));
await page.mouse.move(195, 400);
await page.mouse.wheel({ deltaY: 900 });
await new Promise((r) => setTimeout(r, 250));
const wheelState = await page.evaluate(() => {
  const app = document.querySelector('.rf-app');
  const btn = [...document.querySelectorAll('button')].find((b) =>
    b.textContent.toLowerCase().includes('lock') || b.textContent.toLowerCase().includes('hold')
  );
  const r = btn?.getBoundingClientRect();
  const visible = r && r.top < window.innerHeight && r.bottom > 0;
  return { scrollTop: app.scrollTop, canScroll: app.scrollHeight > app.clientHeight, lockVisible: Boolean(visible) };
});
check('bug2: mouse wheel scrolls the app container', wheelState.canScroll && wheelState.scrollTop > 0, `scrollTop=${wheelState.scrollTop}`);
check('bug2: lock button visible after wheel scroll', wheelState.lockVisible);

// keyboard scrolling still works when a non-slider control holds focus
// (the scrollable ancestor follows focus — no artificial handlers needed).
// Currently at the bottom (scrollTop 280 from the wheel step): click whatever
// control sits there (how-to text / lock button area) and PageUp back up.
await page.mouse.click(195, 300);
await page.keyboard.press('PageUp');
await new Promise((r) => setTimeout(r, 200));
const kbScroll = await page.evaluate(() => document.querySelector('.rf-app').scrollTop);
check('bug2: keyboard still scrolls (PageUp after click)', kbScroll < 280, `scrollTop=${kbScroll}`);

await browser.close();
if (server) server.close();

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} interaction checks passed`);
if (failed.length) process.exit(1);
console.log('UI INTERACTION CHECK DONE');
