// Headless render check for media/console.html: runs its script against a stub DOM and the real fixtures.
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert');
const { MockTransport } = require('../src/transport');
const { loadRates } = require('../src/prices');
const { estimate } = require('../src/estimator');
const cfg = require('../src/config');

(async () => {
  const html = fs.readFileSync(path.join(__dirname, '../media/console.html'), 'utf8');
  const script = html.split('<script nonce="{{nonce}}">')[1].split('</script>')[0];
  const els = {}, doc = { listeners: {}, getElementById: id => els[id] || (els[id] = { innerHTML: '' }),
    addEventListener(t, f) { this.listeners[t] = f; } };
  const win = { listeners: {}, addEventListener(t, f) { this.listeners[t] = f; } };
  const posted = [];
  vm.runInNewContext(script, { document: doc, window: win, acquireVsCodeApi: () => ({ postMessage: m => posted.push(m) }), console });

  const t = new MockTransport({ tickMs: 30 }), msgs = [];
  t.on('message', m => msgs.push(m)); t.connect();
  await new Promise(r => setTimeout(r, 300)); t.disconnect();
  const hs = msgs.find(m => m.type === 'HostProfile'), b = msgs.filter(m => m.type === 'TelemetryBatch');
  const { rate, rates } = await loadRates(hs);
  const state = { connected: true, profile: hs.instance, rate, intervalMs: b[0].interval_ms, ts: b[0].ts_ms, procs: b[0].processes,
    recs: estimate(b[0], rate, rates, cfg.energy), history: b.slice(0, 5).map(x => ({ t: x.ts_ms, compute: 1, memory: 1, storage: 1, network: 1 })),
    log: [{ t: '10:00:00', kind: 'SENT', text: 'x' }, { t: '10:00:01', kind: 'ACK', text: 'y' }], energy: cfg.energy };
  const click = (attr, val) => doc.listeners.click({ target: { closest: sel => sel === attr ? { dataset: { [val[0]]: val[1] } } : null } });

  win.listeners.message({ data: state });
  let v = els.view.innerHTML;
  assert(v.includes('var(--c-cpu)') && v.includes('var(--c-mem)') && v.includes('var(--c-disk)') && v.includes('var(--c-tx)'), 'live metrics coloured');
  assert(v.includes('color-mix') && v.includes('AmazonEBS'), 'service tags coloured');
  for (const [k, needle] of [['cost', 'Top cost services'], ['carbon', 'Per-service carbon'], ['rem', 'class="rem"']]) {
    click('[data-tab]', ['tab', k]);
    assert(els.view.innerHTML.includes(needle), k + ' tab renders');
  }
  assert(els.view.innerHTML.includes('class="bolt"'), 'bolt coloured on remediation tab');
  click('[data-slice]', ['slice', 'ssh.service']);
  assert(posted.some(m => m.type === 'remediate' && m.slice === 'ssh.service'), 'remediate click posts a message');
  console.log('UI render OK: all 4 tabs, colours present, click handlers work');
})().catch(e => { console.error(e); process.exit(1); });
