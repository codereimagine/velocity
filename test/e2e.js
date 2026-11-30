/* Velocity Phase 1 E2E — real engine over intercepted network, agent integration,
   phone viewport, a11y. Run: node test/e2e.js */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const path = require('path');
const FILE = 'file://' + path.resolve(__dirname, '../index.html');
let pass = 0, fail = 0;
const ok = (n, c, x) => { c ? (pass++, console.log('PASS ' + n)) : (fail++, console.log('FAIL ' + n + (x ? ' — ' + x : ''))); };

async function interceptSpeed(ctx) {
  await ctx.route('https://speed.cloudflare.com/__down**', route => {
    const n = parseInt(new URL(route.request().url()).searchParams.get('bytes') || '16', 10);
    route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' },
      body: Buffer.alloc(Math.min(n, 4_000_000)) });
  });
  await ctx.route('https://speed.cloudflare.com/__up', route =>
    route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, body: '{}' }));
}

(async () => {
  const browser = await chromium.launch({ headless: true });

  // ══ DESKTOP ══
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await interceptSpeed(ctx);
    const p = await ctx.newPage();
    const errors = [];
    p.on('pageerror', e => errors.push(String(e)));
    p.on('console', m => { const t = m.text();
      // absent optional agent -> ERR_CONNECTION_REFUSED to loopback is expected + handled; real JS errors still caught by pageerror
      if (m.type() === 'error' && !/127\.0\.0\.1|localhost|ERR_CONNECTION_REFUSED|Failed to load resource/.test(t)) errors.push(t); });
    await p.goto(FILE); await p.waitForTimeout(800);

    // real engine over intercepted network
    await p.click('#run');
    await p.waitForTimeout(1500);
    const during = await p.evaluate(() => document.getElementById('status').textContent);
    ok('engine phases run', ['PING','DOWNLOAD','UPLOAD'].includes(during), during);
    await p.waitForFunction(() => document.getElementById('status').textContent === 'COMPLETE', null, { timeout: 20000 });
    const res = await p.evaluate(() => ({ dl: +document.getElementById('v-dl').textContent,
      ul: +document.getElementById('v-ul').textContent, ping: +document.getElementById('v-lat').textContent,
      flags: document.getElementById('flags').classList.contains('show') }));
    ok('download measured > 0', res.dl > 0, JSON.stringify(res));
    ok('upload measured > 0', res.ul > 0);
    ok('ping measured > 0', res.ping > 0);
    ok('flags on COMPLETE', res.flags);
    const flagsInD = await p.evaluate(() => {
      const f = document.getElementById('flags').getBoundingClientRect();
      const { cy, R } = window.__face(); const cx = innerWidth / 2, rIn = R * 0.76 - 2;
      return [[f.left, f.top], [f.right, f.top], [f.left, f.bottom], [f.right, f.bottom]]
        .every(c => Math.hypot(c[0] - cx, c[1] - cy) <= rIn);
    });
    ok('desktop: flags stay inside the ping ring', flagsInD);

    // BRAKES aborts a live run
    await p.click('#run'); await p.waitForTimeout(900);
    await p.click('#run'); await p.waitForTimeout(400);
    ok('BRAKES aborts', (await p.evaluate(() => document.getElementById('status').textContent)) === 'ABORTED');

    // MAP micro-test (no agent running)
    await p.click('button[data-v="map"]'); await p.waitForTimeout(700);
    const sigBefore = await p.evaluate(() => JSON.parse(JSON.stringify(rooms[mapSel].sig)));
    await p.click('#mapgo');
    await p.waitForFunction(() => !mapMeasuring, null, { timeout: 15000 });
    await p.waitForTimeout(2600);
    const basis = await p.evaluate(() => ({ basis: mapBasis, tag: document.querySelector('.demotag').textContent,
      sig: rooms[mapSel].sig }));
    ok('room measured via MICRO-TEST', basis.basis === 'micro' && basis.tag === 'MICRO-TEST', JSON.stringify(basis));
    ok('room signal is a fresh real value', typeof basis.sig === 'number' && basis.sig > 0 && basis.sig !== sigBefore, `${sigBefore} -> ${basis.sig}`);

    // EXPORT/IMPORT/SAVE removed — controls must not exist; GO persists the reading itself
    const gone = await p.evaluate(() => ({
      exp: !document.getElementById('exportbtn'), imp: !document.getElementById('importbtn'),
      file: !document.getElementById('importfile'), save: !document.getElementById('save')
    }));
    ok('export/import/save controls absent', gone.exp && gone.imp && gone.file && gone.save, JSON.stringify(gone));
    const persisted = await p.evaluate(() => {
      const raw = localStorage.getItem('velocity.rooms.v1');
      return raw ? JSON.parse(raw)[mapSel].sig : null;
    });
    ok('GO auto-persisted the reading', persisted !== null && persisted > 0, String(persisted));

    // a11y block
    const a11y = await p.evaluate(() => ({
      tabs: document.querySelectorAll('[role="tab"]').length,
      dials: document.querySelectorAll('canvas[role="img"]').length,
      live: document.querySelectorAll('[aria-live]').length,
      pressed: document.querySelectorAll('[aria-pressed]').length,
      chips: document.querySelectorAll('#rack button').length,
      focusCss: [...document.styleSheets].some(s => { try { return [...s.cssRules].some(r => r.cssText.includes('focus-visible')); } catch(e){ return false; } }),
      motionCss: [...document.styleSheets].some(s => { try { return [...s.cssRules].some(r => r.cssText.includes('prefers-reduced-motion')); } catch(e){ return false; } })
    }));
    // 4 labelled canvases: the three dials plus the proof strip (labelled 2026-10-27)
    ok('a11y: tabs + labelled canvases + live regions', a11y.tabs === 3 && a11y.dials === 4 && a11y.live === 3, JSON.stringify(a11y));
    ok('a11y: pressed states + chip buttons', a11y.pressed >= 10 && a11y.chips === 9);
    ok('a11y: focus-visible + reduced-motion CSS', a11y.focusCss && a11y.motionCss);
    await p.evaluate(() => document.querySelectorAll('#rack button')[2].focus());
    await p.keyboard.press('Enter'); await p.waitForTimeout(300);
    ok('a11y: keyboard-only room select', (await p.evaluate(() => document.getElementById('m-status').textContent)) === 'KITCHEN');
    await p.click('#rack button:nth-child(4)'); await p.waitForTimeout(200);
    ok('mouse-click chip selects room', (await p.evaluate(() => document.getElementById('m-status').textContent)) === 'BEDROOM');

    // SECURITY: stored room names must render as TEXT even if localStorage was tampered with
    await p.evaluate(() => {
      window.__xss = false;
      rooms[0].name = "<img src=x onerror=window.__xss=true>";
      drawRack(); buildChips();
    });
    await p.waitForTimeout(300);
    const sec = await p.evaluate(() => ({
      xss: window.__xss === true,
      firstChipHtml: document.querySelector('#rack button').innerHTML
    }));
    ok('stored-name: no XSS executed', sec.xss === false, JSON.stringify(sec));
    ok('stored-name: rendered as text (no live <img>)', !/<img/i.test(sec.firstChipHtml), sec.firstChipHtml.slice(0,60));

        ok('desktop: zero page errors', errors.length === 0, errors.slice(0, 2).join('|'));
    await ctx.close();
  }

  // ══ PHONE (390×844 portrait) ══
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
    await interceptSpeed(ctx);
    const p = await ctx.newPage();
    const errors = []; p.on('pageerror', e => errors.push(String(e)));
    await p.goto(FILE); await p.waitForTimeout(800);
    const geom = await p.evaluate(() => ({
      hscroll: document.documentElement.scrollWidth <= 391,
      face: window.__face(),
      viewbar: document.getElementById('viewbar').getBoundingClientRect().top
    }));
    ok('phone: no horizontal scroll', geom.hscroll);
    ok('phone: face fits band', geom.face.R > 60 && geom.face.cy > 200, JSON.stringify(geom.face));
    await p.screenshot({ path: __dirname + '/shots/phone-cluster.png' });
    await p.click('#run');
    await p.waitForFunction(() => document.getElementById('status').textContent === 'COMPLETE', null, { timeout: 20000 });
    ok('phone: full speed test runs', true);
    const flagsIn = await p.evaluate(() => {
      const f = document.getElementById('flags').getBoundingClientRect();
      const { cy, R } = window.__face(); const cx = innerWidth / 2, rIn = R * 0.76 - 2;
      return [[f.left, f.top], [f.right, f.top], [f.left, f.bottom], [f.right, f.bottom]]
        .every(c => Math.hypot(c[0] - cx, c[1] - cy) <= rIn);
    });
    ok('phone: flags stay inside the ping ring', flagsIn);
    // ⓘ notes: open by tap, close by tapping anywhere outside (note may cover its own button)
    await p.click('#cinfo'); await p.waitForTimeout(250);
    ok('phone: cluster receipt opens', await p.evaluate(() => document.getElementById('cnote').classList.contains('show')));
    await p.mouse.click(20, 300); await p.waitForTimeout(250);
    ok('phone: tap-away closes receipt', await p.evaluate(() => !document.getElementById('cnote').classList.contains('show')));
    await p.click('button[data-v="traffic"]'); await p.waitForTimeout(700);
    await p.click('#tinfo2'); await p.waitForTimeout(250);
    ok('phone: traffic note opens', await p.evaluate(() => document.getElementById('tnote2').classList.contains('show')));
    await p.mouse.click(20, 300); await p.waitForTimeout(250);
    ok('phone: tap-away closes traffic note', await p.evaluate(() => !document.getElementById('tnote2').classList.contains('show')));
    await p.click('button[data-v="map"]'); await p.waitForTimeout(700);
    await p.click('#rack button:nth-child(2)'); await p.waitForTimeout(300);
    ok('phone: chip tap selects room', (await p.evaluate(() => document.getElementById('m-status').textContent)) === 'LIVING');
    await p.click('#minfo'); await p.waitForTimeout(250);
    ok('phone: map note opens', await p.evaluate(() => document.getElementById('mnote2').classList.contains('show')));
    await p.mouse.click(20, 300); await p.waitForTimeout(250);
    ok('phone: tap-away closes map note', await p.evaluate(() => !document.getElementById('mnote2').classList.contains('show')));
    await p.screenshot({ path: __dirname + '/shots/phone-map.png' });
    ok('phone: zero page errors', errors.length === 0, errors.slice(0, 2).join('|'));
    await ctx.close();
  }

  // ══ AGENT INTEGRATION (real agent process, real /proc flow) ══
  {
    const agent = spawn('python3', [path.resolve(__dirname, '../agent/velocity_agent.py')]);
    process.on('exit', () => { try { agent.kill(); } catch (e) {} });   // no zombie agent if this run crashes
    await new Promise(r => setTimeout(r, 1200));
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await interceptSpeed(ctx);
    const p = await ctx.newPage();
    const errors = []; p.on('pageerror', e => errors.push(String(e)));
    await p.goto(FILE); await p.waitForTimeout(1600);
    await p.click('button[data-v="traffic"]'); await p.waitForTimeout(3500);   // lazy probe fires on TRAFFIC, not cold load
    const badge = await p.evaluate(() => document.getElementById('t-src').textContent);
    ok('agent detected (badge LIVE · AGENT)', badge === 'LIVE · AGENT', badge);
    const fed = await p.evaluate(() => agentFlowPrev !== null);
    ok('real flow polled from agent', fed);
    // WSL2 has no WiFi -> /rssi null -> map GO must fall back to micro-test
    await p.click('button[data-v="map"]'); await p.waitForTimeout(600);
    await p.click('#mapgo');
    // wait on the actual basis flip, not a fixed sleep — the rssi-poll + micro-test chain takes ~4s
    await p.waitForFunction(() => !mapMeasuring && mapBasis !== 'demo', null, { timeout: 20000 });
    ok('RSSI-null falls back to micro-test', (await p.evaluate(() => mapBasis)) === 'micro');
    ok('agent ctx: zero page errors', errors.length === 0, errors.slice(0, 2).join('|'));
    await ctx.close();
    agent.kill();
  }

  // ══ SCALE GLIDE (desktop) — auto-range must not teleport the needle or the readout ══
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    // STABLE ~800 Mbps line, FAIR-SHARED: each response takes bytes/(rate/streams-in-flight),
    // so the aggregate is capped no matter how many streams probe in — adds gain nothing,
    // the dial crosses 500→1000 during solo, then the reading holds steady
    let bigInflight = 0;
    await ctx.route('https://speed.cloudflare.com/__down**', async route => {
      const n = parseInt(new URL(route.request().url()).searchParams.get('bytes') || '16', 10);
      const body = Buffer.alloc(Math.min(Math.max(n, 16), 1_000_000));   // small lumps → smooth flow
      bigInflight++;
      await new Promise(r => setTimeout(r, body.length / 100_000 * bigInflight)); // fair share of ≈800 Mbps
      bigInflight--;
      route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, body });
    });
    await ctx.route('https://speed.cloudflare.com/__up', route =>
      route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, body: '{}' }));
    const p = await ctx.newPage();
    const errors = []; p.on('pageerror', e => errors.push(String(e)));
    await p.goto(FILE); await p.waitForTimeout(800);
    await p.evaluate(() => {
      window.__glide = { maxJump: 0, scaleChanges: 0, bigMaxJump: 0, stop: false };
      let lv = { dl: val.dl, ul: val.ul }, ls = { dl: SCALE.dl, ul: SCALE.ul }, lb = null;
      (function samp() {
        const j = Math.max(Math.abs(val.dl - lv.dl), Math.abs(val.ul - lv.ul));
        if (j > window.__glide.maxJump) window.__glide.maxJump = j;
        if (SCALE.dl !== ls.dl) { window.__glide.scaleChanges++; ls.dl = SCALE.dl; }
        if (SCALE.ul !== ls.ul) { window.__glide.scaleChanges++; ls.ul = SCALE.ul; }
        const b = parseInt(document.getElementById('big').textContent, 10);
        if (lb !== null && !isNaN(b) && !isNaN(lb) && Math.abs(b - lb) > window.__glide.bigMaxJump)
          window.__glide.bigMaxJump = Math.abs(b - lb);
        if (!isNaN(b)) lb = b;
        lv.dl = val.dl; lv.ul = val.ul;
        if (!window.__glide.stop) requestAnimationFrame(samp);
      })();
    });
    await p.click('#run');
    await p.waitForFunction(() => document.getElementById('status').textContent === 'COMPLETE', null, { timeout: 25000 });
    await p.waitForTimeout(600); // let the post-COMPLETE settle ease out
    const glide = await p.evaluate(() => { window.__glide.stop = true; return {
      ...window.__glide, dl: +document.getElementById('v-dl').textContent }; });
    ok('auto-range engages during intercepted run', glide.scaleChanges >= 1, JSON.stringify(glide));
    ok('needle glides across scale change (no teleport)', glide.maxJump < 0.2, 'maxJump=' + glide.maxJump.toFixed(3));
    ok('center readout counts smoothly across re-range', glide.bigMaxJump < glide.dl * 0.25,
      `bigMaxJump=${glide.bigMaxJump} dl=${glide.dl}`);
    // deterministic LATE crossing — steady line just under the boundary, needle nearly settled,
    // then the stream ratchets 500 -> 1000: the readout must keep counting, not double-step
    const lateJump = await p.evaluate(async () => {
      SCALE.dl = 500; tgt.dl = 0; val.dl = 0;
      rangeDl(465, true);
      await new Promise(res => { (function w(){ val.dl > 0.9 ? res() : requestAnimationFrame(w); })(); });
      let before = parseInt(document.getElementById('big').textContent, 10), maxJ = 0, frames = 0;
      rangeDl(510, true);
      await new Promise(res => { (function w(){
        const b = parseInt(document.getElementById('big').textContent, 10);
        if (Math.abs(b - before) > maxJ) maxJ = Math.abs(b - before);
        before = b; if (++frames >= 30) res(); else requestAnimationFrame(w);
      })(); });
      return maxJ;
    });
    ok('center readout smooth on LATE scale crossing', lateJump < 130, 'jump=' + lateJump);
    // hard bound: the adaptive window can never run away past its cap (+ tail slop).
    // Early-stop-on-convergence is proven on the REAL line in the calibration gate —
    // Playwright's atomic route fulfillment can't emulate capacity-capped flow physics.
    const act = await p.evaluate(() => (window.lastReceipt && lastReceipt.windows) ? lastReceipt.windows.downActual : null);
    ok('adaptive window is hard-bounded', act !== null && act > 5 && act <= 10.6, 'actual=' + act);
    ok('glide ctx: zero page errors', errors.length === 0, errors.slice(0, 2).join('|'));
    await ctx.close();
  }

  // ══ TRAFFIC HONESTY (faked agent flow) — no 60 Mbps clamp, dial auto-ranges, no demo flood ══
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await interceptSpeed(ctx);
    // synthesize a live agent reporting a steady 300 Mbps flow (37.5 MB per 1.0 s tick)
    let rx = 1_000_000, ts = 1000.0;
    await ctx.route('http://127.0.0.1:7717/**', route => {
      const u = new URL(route.request().url());
      const hdr = { 'access-control-allow-origin': '*', 'content-type': 'application/json' };
      if (u.pathname === '/health') return route.fulfill({ status: 200, headers: hdr, body: JSON.stringify({ app: 'velocity-agent', v: 1 }) });
      if (u.pathname === '/flow') { rx += 37_500_000; ts += 1.0;
        return route.fulfill({ status: 200, headers: hdr, body: JSON.stringify({ rx, tx: 0, ts }) }); }
      if (u.pathname === '/rssi') return route.fulfill({ status: 200, headers: hdr, body: JSON.stringify({ unit: null }) });
      return route.fulfill({ status: 404, headers: hdr, body: '{}' });
    });
    const p = await ctx.newPage();
    const errors = []; p.on('pageerror', e => errors.push(String(e)));
    await p.goto(FILE); await p.waitForTimeout(1200);
    await p.click('button[data-v="traffic"]');
    await p.waitForTimeout(5500); // several 1 Hz flow polls land
    const traf = await p.evaluate(() => ({
      big: +document.getElementById('t-big').textContent,
      peak: +document.getElementById('traf-peak').textContent,
      tail: trafBuf.slice(-3),
      tscale: typeof TSCALE !== 'undefined' ? TSCALE : null,
      badge: document.getElementById('t-src').textContent
    }));
    ok('traffic honesty ctx: agent badge live', traf.badge === 'LIVE · AGENT', traf.badge);
    ok('flow digits honest above 60 (no clamp)', traf.big >= 250, 'big=' + traf.big);
    ok('traffic dial auto-ranges to fit the flow', traf.tscale === 500, 'TSCALE=' + traf.tscale);
    ok('peak honest above 60', traf.peak >= 250, 'peak=' + traf.peak);
    ok('agent feed not flooded by demo frames', traf.tail.every(v => v > 100), JSON.stringify(traf.tail));
    ok('traffic ctx: zero page errors', errors.length === 0, errors.slice(0, 2).join('|'));
    await ctx.close();
  }

  // ══ ACCURACY ENGINE (desktop) — parallel streams, settled window, receipt, method export ══
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    // bandwidth-shaped pipe: every big __down = 500KB after 120ms, so ONE stream ≈ 33 Mbps.
    // Only real parallelism can read meaningfully above that.
    let pingReqs = 0;
    await ctx.route('https://speed.cloudflare.com/__down**', async route => {
      const n = parseInt(new URL(route.request().url()).searchParams.get('bytes') || '16', 10);
      if (n <= 64) { pingReqs++;
        if (inDown >= 2) await new Promise(r => setTimeout(r, 180));   // saturated pipe → bufferbloat
        return route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, body: Buffer.alloc(16) }); }
      await new Promise(r => setTimeout(r, 120));
      route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, body: Buffer.alloc(500_000) });
    });
    await ctx.route('https://speed.cloudflare.com/__up', async route => {
      await new Promise(r => setTimeout(r, 120));
      route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, body: '{}' });
    });
    // count upload POSTs in flight as the app sees them (its fetch promise), not from the harness:
    // a sequential uploader is never above 1, two pumps reach 2. Independent of runner speed.
    await ctx.addInitScript(() => {
      const f = window.fetch; const s = window.__up = { now: 0, max: 0, overlapStarts: 0 };
      window.fetch = function (u) {
        if (!/__up$/.test(String(u))) return f.apply(this, arguments);
        if (s.now >= 1) s.overlapStarts++; s.now++; s.max = Math.max(s.max, s.now);
        return f.apply(this, arguments).finally(() => { s.now--; });
      };
    });
    const p = await ctx.newPage();
    const errors = []; p.on('pageerror', e => errors.push(String(e)));
    // observe true concurrency from the harness side
    let inDown = 0, maxDown = 0, inUp = 0, upOverlapMs = 0, upT = 0;
    const isDown = r => /__down/.test(r.url()) && !/bytes=16\b/.test(r.url());
    const isUp = r => /__up$/.test(r.url());
    // sustained overlap only — a millisecond handoff blip between sequential POSTs must not count
    const upTick = () => { const t = Date.now(); if (inUp >= 2 && upT) upOverlapMs += t - upT; upT = t; };
    p.on('request', r => { if (isDown(r)) { inDown++; maxDown = Math.max(maxDown, inDown); }
                           if (isUp(r)) { upTick(); inUp++; } });
    const done = r => { if (isDown(r)) inDown--; if (isUp(r)) { upTick(); inUp--; } };
    p.on('requestfinished', done); p.on('requestfailed', done);
    await p.goto(FILE); await p.waitForTimeout(800);

    // settled-window math on the REAL loaded module: ramp must not dilute the rate
    const settle = await p.evaluate(() => {
      if (typeof window.__settle !== 'function') return null;
      // 0.5 Mbps for 1s (ramp), then 100 Mbps for 3s — settled(cut=0.75) must read ~100, not ~75
      const s = []; let bytes = 0;
      for (let t = 0.25; t <= 4; t += 0.25) { bytes += (t <= 1 ? 0.5 : 100) / 8 * 0.25 * 1e6; s.push({ t, bytes }); }
      return window.__settle(s, 0.75);
    });
    ok('settled math excludes the ramp', settle !== null && settle > 85 && settle < 115, 'settle=' + settle);

    await p.click('#run');
    await p.waitForFunction(() => document.getElementById('status').textContent === 'COMPLETE', null, { timeout: 40000 });
    ok('ping uses 8+ samples', pingReqs >= 8, 'pingReqs=' + pingReqs);
    ok('download runs parallel streams (2+ in flight)', maxDown >= 2, 'maxDown=' + maxDown);
    // structural, from the app's side: two pumps keep 2 uploads in flight on nearly every POST; a
    // sequential uploader never exceeds 1. Harness-side overlap time depends on runner speed and is
    // reported only (CI once measured 463 ms against the old 800 ms threshold, then passed on rerun).
    const up = await p.evaluate(() => window.__up);
    ok('upload keeps 2 POSTs in flight (sustained)', up.max >= 2 && up.overlapStarts >= 3,
      'max in flight=' + up.max + ', overlapping starts=' + up.overlapStarts + ', harness overlap=' + upOverlapMs + 'ms');

    // RUN RECEIPT — rides the existing info-note chrome
    const hasInfo = await p.evaluate(() => !!document.getElementById('cinfo'));
    ok('receipt ⓘ exists on cluster', hasInfo);
    if (hasInfo) {
      await p.click('#cinfo'); await p.waitForTimeout(300);
      const r = await p.evaluate(() => ({
        shown: document.getElementById('cnote').classList.contains('show'),
        aria: document.getElementById('cinfo').getAttribute('aria-expanded'),
        text: document.getElementById('cnote').textContent,
        hero: +document.getElementById('r-hero').textContent,
        single: lastReceipt.single,
        jitter: document.getElementById('r-jit').textContent,
        strip: !!document.querySelector('#cnote canvas[aria-label]')
      }));
      ok('receipt opens with aria-expanded', r.shown && r.aria === 'true');
      ok('receipt names the method honestly', /keyless/i.test(r.text) && /no telemetry/i.test(r.text) && /ramp/i.test(r.text), r.text.slice(0, 80));
      ok('capacity hero ≈ parallel gain over single stream', r.hero > r.single * 1.8, `hero=${r.hero} single=${r.single}`);
      ok('jitter captured', /\d/.test(r.jitter), r.jitter);
      ok('proof strip present with text alternative', r.strip);
    } else { ok('receipt assertions', false, 'no #cinfo'); }

    // v2.1 — adaptive streams/duration, loaded latency, stability (UI intact: receipt text only)
    ok('adaptive streams engage on a climbing line', maxDown >= 5, 'maxDown=' + maxDown);
    const rc = await p.evaluate(() => window.lastReceipt || null);
    ok('adaptive duration extends until stable',
      !!rc && rc.windows && rc.windows.downActual > 6.4 && rc.windows.downActual <= 10.6,
      'actual=' + (rc && rc.windows && rc.windows.downActual));
    ok('loaded latency measured under load',
      !!rc && rc.loadedPing && rc.loadedPing.loaded > rc.loadedPing.idle + 50,
      JSON.stringify(rc && rc.loadedPing));
    const cnoteTxt = await p.evaluate(() => document.getElementById('cnote').textContent);
    ok('bufferbloat grade shown', /HEAVY/.test(cnoteTxt), cnoteTxt.slice(0, 120));
    ok('stability stat in receipt', /±\s?\d+%/.test(cnoteTxt), cnoteTxt.slice(0, 120));

    // receipt carries the full method block in-page (export removed)
    const m = await p.evaluate(() => ({ streams: lastReceipt.streams, rampCut: lastReceipt.rampCut,
      ping: lastReceipt.ping, jitter: lastReceipt.jitter }));
    ok('receipt has method block', m.streams && m.rampCut === 0.75 && m.ping && typeof m.jitter === 'number',
      JSON.stringify(m).slice(0, 120));

    // BRAKES mid-parallel drains cleanly
    await p.click('#run'); await p.waitForTimeout(4000);
    await p.click('#run'); await p.waitForTimeout(800);
    const st2 = await p.evaluate(() => document.getElementById('status').textContent);
    ok('BRAKES aborts mid-parallel', st2 === 'ABORTED', st2);
    await p.waitForTimeout(1200);
    ok('no in-flight downloads after abort', inDown === 0, 'inDown=' + inDown);
    ok('accuracy ctx: zero page errors', errors.length === 0, errors.slice(0, 2).join('|'));
    await ctx.close();
  }

  // ══ ACCURACY ENGINE (phone) — receipt usable at 390×844 ══
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
    await interceptSpeed(ctx);
    const p = await ctx.newPage();
    const errors = []; p.on('pageerror', e => errors.push(String(e)));
    await p.goto(FILE); await p.waitForTimeout(800);
    await p.click('#run');
    await p.waitForFunction(() => document.getElementById('status').textContent === 'COMPLETE', null, { timeout: 40000 });
    const okInfo = await p.evaluate(() => !!document.getElementById('cinfo'));
    if (okInfo) {
      await p.click('#cinfo'); await p.waitForTimeout(300);
      const geo = await p.evaluate(() => ({
        shown: document.getElementById('cnote').classList.contains('show'),
        hscroll: document.documentElement.scrollWidth <= 391
      }));
      ok('phone: receipt opens, no horizontal scroll', geo.shown && geo.hscroll, JSON.stringify(geo));
    } else { ok('phone: receipt opens, no horizontal scroll', false, 'no #cinfo'); }
    ok('phone accuracy ctx: zero page errors', errors.length === 0, errors.slice(0, 2).join('|'));
    await ctx.close();
  }

  await browser.close();
  console.log(`\n${pass}/${pass + fail} E2E green`);
  process.exit(fail ? 1 : 0);
})();
