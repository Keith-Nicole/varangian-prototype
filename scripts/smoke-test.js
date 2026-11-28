// Headless check of transport framing, price loading, estimator and remediation acks (no VS Code needed).
const assert = require('assert');
const { MockTransport } = require('../src/transport');
const { loadRates } = require('../src/prices');
const { estimate } = require('../src/estimator');
const cfg = require('../src/config');

(async () => {
  const t = new MockTransport({ tickMs: 40 });
  const msgs = [], acks = [];
  t.on('message', m => (m.jsonrpc ? acks : msgs).push(m));
  t.on('bad-line', l => assert.fail('bad line: ' + l));
  t.connect();
  await new Promise(r => setTimeout(r, 500));
  const hs = msgs.find(m => m.type === 'HostProfile');
  const batches = msgs.filter(m => m.type === 'TelemetryBatch');
  assert(hs && batches.length >= 3, 'expected handshake and 3+ batches');
  const { rate, rates } = await loadRates(hs);
  const recs = estimate(batches[0], rate, rates, cfg.energy);
  recs.forEach(r => assert(Number.isFinite(r.usdPerHr) && Number.isFinite(r.gCO2PerHr)));
  const total = recs.reduce((a, r) => a + r.usdPerHr, 0);
  t.send({ jsonrpc: '2.0', id: 1, method: 'remediate.enforce', params: { target: { cgroup: '/sys/fs/cgroup/system.slice/batch-worker.service' }, action: 'ThrottleCpu', quota_us: 20000, period_us: 100000 } });
  t.send({ jsonrpc: '2.0', id: 2, method: 'remediate.enforce', params: { target: { cgroup: '/sys/fs/cgroup/ssh.service' }, action: 'KillCgroup', atomic: true } });
  await new Promise(r => setTimeout(r, 200));
  t.disconnect();
  assert.strictEqual(acks.find(a => a.id === 1).result.file, 'cpu.max');
  assert.strictEqual(acks.find(a => a.id === 2).error.message, 'target_protected');
  console.log(`OK: ${batches.length} batches, host ${hs.instance.type}, rate $${rate.usdHr}/hr, total ~$${total.toFixed(3)}/hr, acks ${acks.length}`);
})().catch(e => { console.error(e); process.exit(1); });
