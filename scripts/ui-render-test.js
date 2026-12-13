// Headless verification & overhead benchmark for all 3 Webviews (Dashboard, Sidebar, Bottom Panel).
// Runs compiled media/ui-core.js + each view script against a minimal zero-dep DOM stub with real fixtures.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const { performance } = require('perf_hooks');
const { MockTransport } = require('../out/src/transport');
const { loadRates } = require('../out/src/prices');
const { estimate, summarize } = require('../out/src/estimator');
const { buildViewPayloads } = require('../out/src/mock-contract');
const cfg = require('../out/src/config');

function createMiniDom() {
  const byId = new Map();
  let canvasDraws = 0;

  function makeStyle() {
    const props = {};
    return new Proxy(props, {
      get(t, k) {
        if (k === 'setProperty') return (p, v) => { t[p] = v; };
        return t[k] || '';
      },
      set(t, k, v) { t[k] = v; return true; }
    });
  }

  function makeEl(tag, attrs = {}) {
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      attrs: { ...attrs },
      dataset: {},
      style: makeStyle(),
      children: [],
      parentNode: null,
      hidden: 'hidden' in attrs,
      className: attrs.class || '',
      value: attrs.value || '',
      listeners: {},
      _text: '',
      _html: '',
      clientWidth: 600,
      clientHeight: 160,
      width: 0,
      height: 0,
      get textContent() { return this._text || this._html; },
      set textContent(v) { this._text = String(v); this._html = ''; },
      get innerHTML() {
        return this._html || this._text || this.children.map(c => c.innerHTML).join('');
      },
      set innerHTML(html) {
        this._html = String(html);
        this._text = '';
        this.children = [];
        parseInto(this, this._html);
      },
      setAttribute(k, v) {
        this.attrs[k] = String(v);
        if (k === 'id') byId.set(String(v), this);
        if (k === 'class') this.className = String(v);
        if (k.startsWith('data-')) this.dataset[camel(k.slice(5))] = String(v);
      },
      getAttribute(k) { return this.attrs[k] ?? null; },
      appendChild(child) {
        if (child.parentNode) {
          const i = child.parentNode.children.indexOf(child);
          if (i >= 0) child.parentNode.children.splice(i, 1);
        }
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      remove() {
        if (!this.parentNode) return;
        const i = this.parentNode.children.indexOf(this);
        if (i >= 0) this.parentNode.children.splice(i, 1);
        this.parentNode = null;
      },
      addEventListener(t, f) { (this.listeners[t] ||= []).push(f); },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (matches(cur, sel)) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      querySelector(sel) {
        for (const c of this.children) {
          if (matches(c, sel)) return c;
          const found = c.querySelector(sel);
          if (found) return found;
        }
        return null;
      },
      focus() {},
      getContext(kind) {
        if (kind !== '2d') return null;
        return {
          save() {}, restore() {}, scale() {}, clearRect() {},
          beginPath() {}, moveTo() {}, lineTo() {}, closePath() {},
          stroke() {}, fill() { canvasDraws++; }, fillRect() { canvasDraws++; },
          fillText() {}, setLineDash() {}
        };
      }
    };
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'id') byId.set(v, el);
      if (k.startsWith('data-')) el.dataset[camel(k.slice(5))] = v;
    }
    return el;
  }

  const camel = s => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

  function matches(el, sel) {
    if (sel.startsWith('#')) return el.attrs.id === sel.slice(1);
    const m = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(sel);
    if (!m) return false;
    const [, attr, val] = m;
    if (val === undefined) return attr in el.attrs || (attr.startsWith('data-') && camel(attr.slice(5)) in el.dataset);
    return el.attrs[attr] === val || (attr.startsWith('data-') && el.dataset[camel(attr.slice(5))] === val);
  }

  // Extract elements with ids/data-*/roles from static template markup for surgical querySelector/getElementById.
  function parseInto(parent, html) {
    const tagRe = /<([a-z][a-z0-9-]*)(\s[^<>]*?)?\/?>/gi;
    let m;
    while ((m = tagRe.exec(html))) {
      const [, tag, rawAttrs] = m;
      if (!rawAttrs) continue;
      const attrs = {};
      const attrRe = /([a-zA-Z0-9:-]+)(?:="([^"]*)")?/g;
      let am;
      while ((am = attrRe.exec(rawAttrs))) {
        attrs[am[1]] = am[2] !== undefined ? am[2] : '';
      }
      if (attrs.id || attrs.role || Object.keys(attrs).some(k => k.startsWith('data-'))) {
        const node = makeEl(tag, attrs);
        parent.appendChild(node);
      }
    }
  }

  const app = makeEl('div', { id: 'app' });
  const docListeners = {};
  const winListeners = {};
  const document = {
    documentElement: makeEl('html'),
    getElementById: id => byId.get(id) || null,
    createElement: tag => makeEl(tag),
    addEventListener: (t, f) => (docListeners[t] ||= []).push(f)
  };
  const window = {
    devicePixelRatio: 2,
    addEventListener: (t, f) => (winListeners[t] ||= []).push(f)
  };
  return {
    app, document, window,
    getDraws: () => canvasDraws,
    dispatchMessage: data => (winListeners.message || []).forEach(f => f({ data })),
    click: target => (docListeners.click || []).forEach(f => f({ target })),
    key: (target, key) => (docListeners.keydown || []).forEach(f => f({ target, key, preventDefault() {} }))
  };
}

function mountView(scriptFile) {
  const dom = createMiniDom();
  const posted = [];
  const ctx = {
    document: dom.document,
    window: dom.window,
    globalThis: dom.window,
    performance,
    console,
    acquireVsCodeApi: () => ({ postMessage: m => posted.push(m) })
  };
  ctx.window.document = dom.document;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../build/webview/media/ui-core.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../build/webview/media', scriptFile), 'utf8'), ctx);
  assert(posted.some(m => m.type === 'ready'), `${scriptFile} must post ready on mount`);
  return { dom, posted };
}

(async () => {
  // Collect real fixture batches including a Cross-AZ spike tick
  const t = new MockTransport({ tickMs: 15 });
  const msgs = [];
  t.on('message', m => msgs.push(m));
  t.connect();
  await new Promise(r => setTimeout(r, 420));
  t.setDemoSpike(true);
  await new Promise(r => setTimeout(r, 50));
  t.disconnect();

  const hs = msgs.find(m => m.type === 'HostProfile');
  const batches = msgs.filter(m => m.type === 'TelemetryBatch');
  assert(hs && batches.length >= 10, 'expected handshake and 10+ batches');
  const { rate, rates } = await loadRates(hs);

  // Build realistic state snapshots across ticks
  const history = [];
  const snapshots = batches.slice(-15).map(b => {
    const recs = estimate(b, rate, rates, cfg.energy);
    const summary = summarize(b, recs, rate, cfg.anomalies, cfg.hoursPerMonth);
    const cat = summary.totals.cat;
    history.push({ t: b.ts_ms, ...cat, anomaly: summary.anomalies.length > 0 });
    return {
      connected: true, isMock: true, profile: hs, rate, rates, batch: b, recs, summary,
      history: history.slice(),
      log: [{ t: '10:00:00', kind: 'CONNECTED', text: 'mock' }, { t: '10:00:02', kind: 'ACK', text: 'cpu.max' }]
    };
  });

  const views = [
    ['sidebar', 'sidebar.js'],
    ['panel', 'panel.js'],
    ['dashboard', 'dashboard.js']
  ];
  const metrics = {};

  for (const [key, file] of views) {
    const { dom, posted } = mountView(file);
    const durations = [];
    let lastBytes = 0;

    for (const snap of snapshots) {
      const payload = buildViewPayloads(snap, cfg, { spike: snap === snapshots[snapshots.length - 1], overrides: {} })[key]();
      lastBytes = payload.ipcBytes;
      const t0 = performance.now();
      dom.dispatchMessage(payload);
      durations.push(performance.now() - t0);
    }

    durations.sort((a, b) => a - b);
    metrics[key] = {
      medianMs: durations[Math.floor(durations.length / 2)],
      maxMs: durations[durations.length - 1],
      ipcBytes: lastBytes,
      draws: dom.getDraws()
    };

    // Interactive checks per view
    if (key === 'sidebar') {
      const card = dom.document.getElementById('sb-list').children[0];
      assert(card, 'sidebar renders service cost cards');
      const tog = card.querySelector('[data-toggle]');
      dom.click(tog);
      assert(card.className.includes('open'), 'sidebar expands PID drawer on click');
      // Surgical persistence check: next tick must keep drawer open!
      const nextPayload = buildViewPayloads(snapshots[snapshots.length - 1], cfg, { spike: true, overrides: {} }).sidebar();
      dom.dispatchMessage(nextPayload);
      assert(card.className.includes('open'), 'expanded PID drawer survives live surgical tick');
      dom.click(card.querySelector('[data-remediate]'));
      assert(posted.some(m => m.type === 'remediate'), 'sidebar remediate click posts message');
      assert(!dom.document.getElementById('sb-anom').hidden, 'sidebar shows anomaly banner on spike');
      assert(!dom.document.getElementById('sb-warn').hidden && Number(dom.document.getElementById('sb-warn-n').textContent) > 0,
        'sidebar shows the engine warning count');
      const sshCard = dom.document.getElementById('sb-list').children.find(card => {
        const toggle = card.querySelector('[data-toggle]');
        return toggle && toggle.dataset.toggle.includes('ssh.service');
      });
      assert(sshCard && !sshCard.querySelector('[data-role="action"]').innerHTML.includes('data-remediate'),
        'sidebar hides remediation on protected slices');
    } else if (key === 'panel') {
      assert(dom.getDraws() > 0, 'bottom panel draws canvas timeline');
      const mover = dom.document.getElementById('pn-movers').children[0];
      assert(mover, 'bottom panel renders top movers');
      dom.click(mover.querySelector('[data-remediate]'));
      assert(posted.some(m => m.type === 'remediate'), 'bottom panel remediate click posts message');
      assert(!dom.document.getElementById('pn-anom').hidden, 'bottom panel surfaces active anomaly');
    } else if (key === 'dashboard') {
      assert(dom.getDraws() > 0, 'dashboard draws canvas timeline');
      assert(dom.document.getElementById('kpi-hr').textContent.includes('/hr'), 'dashboard renders hourly KPI');
      assert(dom.document.getElementById('kpi-mo').textContent.includes('/mo'), 'dashboard renders monthly KPI');
      assert(dom.document.getElementById('ov-anomalies').innerHTML.includes('VARANGIAN_CROSS_AZ'), 'dashboard displays Cross-AZ alert');
      const notices = dom.document.getElementById('ov-anomalies').innerHTML;
      assert(notices.includes('FREE_EGRESS_TIER_NOTE'), 'dashboard renders free-egress info warning');
      assert(notices.includes('PLACEHOLDER_IDENTITY'), 'dashboard renders placeholder-identity warning');
      assert(notices.includes('notice-info') && notices.includes('notice-warn'), 'warnings use info and warn notice tones');
      const sliceRows = dom.document.getElementById('ov-slices').children;
      const sshRow = sliceRows.find(tr => tr.dataset.sliceName === 'ssh.service');
      assert(sshRow, 'dashboard renders the protected ssh.service slice row');
      const sshAction = sshRow.querySelector('[data-role="action"]');
      assert(sshAction.innerHTML.includes('protected-chip') && !sshAction.innerHTML.includes('data-remediate'),
        'remediable:false rows hide actions behind a Protected chip');
      const workRow = sliceRows.find(tr => tr.dataset.sliceName === 'batch-worker.service');
      assert(workRow && workRow.querySelector('[data-role="action"]').innerHTML.includes('data-remediate'),
        'remediable:true workload rows expose an action');
      for (const tab of ['processes', 'carbon', 'remediation', 'overview']) {
        dom.click(dom.document.getElementById('tab-' + tab));
        assert(!dom.document.getElementById('sec-' + tab).hidden, `dashboard switches to ${tab} tab`);
      }
      // Verify search filter works on Processes tab
      dom.click(dom.document.getElementById('tab-processes'));
      const search = dom.document.getElementById('pr-search');
      search.value = 'postgres';
      (search.listeners.input || []).forEach(fn => fn({ target: search }));
      assert(dom.document.getElementById('pr-count').textContent.startsWith('3 /'), 'process search filters to 3 postgres PIDs');
      // Verify mock demo controls auto-hide in live (non-mock) mode
      const livePayload = buildViewPayloads({ ...snapshots[snapshots.length - 1], isMock: false }, cfg, { spike: false, overrides: {} }).dashboard();
      dom.dispatchMessage(livePayload);
      assert(dom.document.getElementById('db-demo-wrap').hidden, 'mock demo controls auto-hide when isMock is false');
    }
  }

  // Verify shell HTML uses nonce & strict CSP
  const shell = fs.readFileSync(path.join(__dirname, '../media/console.html'), 'utf8');
  assert(shell.includes("default-src 'none'") && shell.includes("script-src 'nonce-{{nonce}}'"), 'strict CSP intact');

  console.log('UI render OK: all 3 Webviews (Sidebar, Bottom Panel, FinOps Studio), surgical patching & handlers verified');
  console.log('Overhead metrics (real fixture payloads, headless Node VM):');
  for (const [k, m] of Object.entries(metrics)) {
    console.log(`  - ${k.padEnd(9)} | IPC payload: ${String(m.ipcBytes).padStart(5)} B | surgical patch median: ${m.medianMs.toFixed(3)} ms (max ${m.maxMs.toFixed(3)} ms)${m.draws ? ` | canvas ops: ${m.draws}` : ''}`);
  }
})().catch(e => { console.error(e); process.exit(1); });
