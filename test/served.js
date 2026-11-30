/* Served-origin verification — the app as GitHub Pages serves it (http origin, not file://).
   Closes the review gap: CSP enforced on a real origin, agent reachable cross-origin from a
   served page. Self-hosting: spawns its own static server on :8137 and kills it on exit
   (with_server.py leaks its server child — do not use it here). Run: node test/served.js */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const path = require('path');
const net = require('net');
const URL = 'http://localhost:8137/index.html';
let pass = 0, fail = 0;
const ok = (n, c, x) => { c ? (pass++, console.log('PASS ' + n)) : (fail++, console.log('FAIL ' + n + (x ? ' — ' + x : ''))); };

(async () => {
  // static server for the repo root, loopback only, exit-killed
  const server = spawn('python3', ['-m', 'http.server', '8137', '--bind', '127.0.0.1'],
    { cwd: path.resolve(__dirname, '..'), stdio: 'ignore' });
  process.on('exit', () => { try { server.kill(); } catch (e) {} });
  await new Promise((res, rej) => { let n = 0;
    (function poll() { const s = net.connect(8137, '127.0.0.1');
      s.on('connect', () => { s.end(); res(); });
      s.on('error', () => { if (++n > 50) rej(new Error('server never came up')); else setTimeout(poll, 100); });
    })(); });

  const browser = await chromium.launch({ headless: true });
  // real agent on loopback — served page will reach it cross-origin (localhost:8137 -> 127.0.0.1:7717)
  const agent = spawn('python3', [path.resolve(__dirname, '../agent/velocity_agent.py')]);
  process.on('exit', () => { try { agent.kill(); } catch (e) {} });   // no zombie agent if this run crashes
  await new Promise(r => setTimeout(r, 1200));

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx.route('https://speed.cloudflare.com/__down**', route => {
    const n = parseInt(new URL2(route.request().url()).searchParams.get('bytes') || '16', 10);
    route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, body: Buffer.alloc(Math.min(n, 4_000_000)) });
  });
  function URL2(u){ return new (require('url').URL)(u); }
  await ctx.route('https://speed.cloudflare.com/__up', route =>
    route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, body: '{}' }));

  const p = await ctx.newPage();
  const errors = [], cspBlocks = [];
  p.on('pageerror', e => errors.push(String(e)));
  p.on('console', m => { const t = m.text();
    if (/Content Security Policy|Refused to/.test(t)) cspBlocks.push(t);
    if (m.type() === 'error' && !/127\.0\.0\.1|localhost|ERR_CONNECTION_REFUSED|Failed to load resource/.test(t)) errors.push(t); });

  // 1. reconnaissance — served load, wait for the render loop
  const resp = await p.goto(URL, { waitUntil: 'networkidle' });
  ok('served over http (200)', resp.status() === 200, String(resp.status()));
  await p.waitForTimeout(1600);
  await p.screenshot({ path: __dirname + '/shots/served-cluster.png' });
  ok('page renders, no page errors on served origin', errors.length === 0, errors.slice(0, 2).join('|'));
  ok('CSP did not block own inline assets', cspBlocks.length === 0, cspBlocks.slice(0, 2).join('|'));

  // 2. CSP meta actually present + restrictive on the served DOM
  const csp = await p.evaluate(() => document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content || '');
  ok('CSP default-src none enforced', /default-src 'none'/.test(csp) && /base-uri 'none'/.test(csp));
  // script-src is hash-pinned: no 'unsafe-inline', and the pinned hash matches the ACTUAL script
  const scriptSrc = (csp.match(/script-src ([^;]*)/) || [])[1] || '';
  ok('script-src has no unsafe-inline', !/'unsafe-inline'/.test(scriptSrc), scriptSrc);
  const htmlRaw = require('fs').readFileSync(path.resolve(__dirname, '../index.html'), 'utf8');
  const body = htmlRaw.match(/<script>([\s\S]*?)<\/script>/)[1];
  const liveHash = require('crypto').createHash('sha256').update(body).digest('base64');
  ok('CSP script hash matches inline script', scriptSrc.includes(`'sha256-${liveHash}'`),
    `csp=${scriptSrc} live=sha256-${liveHash}`);

  // 3. agent detected from a SERVED origin (cross-origin CORS + Host path, unlike file://)
  //    probe is lazy (intent-driven): it fires when the user opens TRAFFIC/MAP, not on cold load
  await p.click('button[data-v="traffic"]'); await p.waitForTimeout(3200);
  const badge = await p.evaluate(() => document.getElementById('t-src').textContent);
  ok('agent detected from served origin (CORS ok)', badge === 'LIVE · AGENT', badge);
  ok('real flow polled cross-origin', await p.evaluate(() => agentFlowPrev !== null));

  // 4. full speed test over the served origin
  await p.click('button[data-v="cluster"]'); await p.waitForTimeout(300);
  await p.click('#run');
  await p.waitForFunction(() => document.getElementById('status').textContent === 'COMPLETE', null, { timeout: 20000 });
  const dl = await p.evaluate(() => +document.getElementById('v-dl').textContent);
  ok('speed test completes on served origin', dl > 0, 'dl=' + dl);

  // 5. offline copy survives a server error: a 5xx page is shown while online but never
  //    replaces the saved page, so going offline still opens the real app
  await p.evaluate(() => navigator.serviceWorker.ready);
  await p.reload({ waitUntil: 'load' }); await p.waitForTimeout(500);     // controlled + good page saved
  await ctx.route(URL, r => r.fulfill({ status: 500, contentType: 'text/html', body: '<title>x</title><h1>server error</h1>' }));
  const bad = await p.reload({ waitUntil: 'load' });
  ok('server error reaches the page while online', bad.status() === 500, String(bad.status()));
  await ctx.unroute(URL);
  await ctx.setOffline(true);
  await p.reload({ waitUntil: 'load' }).catch(() => {}); await p.waitForTimeout(800);
  const offlineTitle = await p.evaluate(() => !!document.getElementById('run') && !/server error/.test(document.body.innerText));
  ok('offline after a server error opens the saved app, not the error', offlineTitle);
  await ctx.setOffline(false);

  await ctx.close();
  await browser.close();
  agent.kill();
  console.log(`\n${pass}/${pass + fail} served-origin checks green`);
  process.exit(fail ? 1 : 0);
})();
