// Headless verification of transport framing, price loading, estimator/summary,
// anomaly detection, live mock remediation mutations, and clean disconnect.
const assert = require('assert');
const { MockTransport } = require('../src/transport');
const { loadRates } = require('../src/prices');
const { estimate, summarize } = require('../src/estimator');
const cfg = require('../src/config');

(async () => {
  const t = new MockTransport({ tickMs: 35 });
  const msgs = [], acks = [];
  t.on('message', m => (m.jsonrpc ? acks : msgs).push(m));
  t.on('bad-line', l => assert.fail('bad line: ' + l));
  t.connect();
  await new Promise(r => setTimeout(r, 320));

  const hs = msgs.find(m => m.type === 'HostProfile');
  const batches = msgs.filter(m => m.type === 'TelemetryBatch');
  assert(hs && batches.length >= 3, 'expected handshake and 3+ batches');

  const { rate, rates } = await loadRates(hs);
  const baseRecs = estimate(batches[0], rate, rates, cfg.energy);
  baseRecs.forEach(r => assert(Number.isFinite(r.usdPerHr) && Number.isFinite(r.gCO2PerHr)));

  const baseSum = summarize(batches[0], baseRecs, rate, cfg.anomalies, cfg.hoursPerMonth);
  assert(baseSum.slices.length === 5, 'expected 5 slices in baseline');
  assert(Math.abs(baseSum.host.attributedHostHr + baseSum.host.idleHostHr - rate.usdHr) < 1e-9,
    'attributed + idle host cost must reconcile to EC2 hourly rate');
  assert(baseSum.totals.usdMo > baseSum.totals.usdHr * 700, 'monthly projection uses 730h');

  const bwBefore = baseSum.slices.find(s => s.slice === 'system.slice/batch-worker.service').usdHr;

  // Test remediation allowlist + live mock mutations
  t.send({ jsonrpc: '2.0', id: 1, method: 'remediate.enforce', params: { target: { cgroup: '/sys/fs/cgroup/system.slice/batch-worker.service' }, action: 'ThrottleCpu', quota_us: 20000, period_us: 100000 } });
  t.send({ jsonrpc: '2.0', id: 2, method: 'remediate.enforce', params: { target: { cgroup: '/sys/fs/cgroup/ssh.service' }, action: 'KillCgroup', atomic: true } });
  t.send({ jsonrpc: '2.0', id: 3, method: 'remediate.enforce', params: { target: { cgroup: '/sys/fs/cgroup/system.slice/nginx.service' }, action: 'KillCgroup', atomic: true } });
  await new Promise(r => setTimeout(r, 220));

  assert.strictEqual(acks.find(a => a.id === 1).result.file, 'cpu.max');
  assert.strictEqual(acks.find(a => a.id === 2).error.message, 'target_protected');
  assert.strictEqual(acks.find(a => a.id === 3).result.file, 'cgroup.kill');

  const afterBatch = msgs.filter(m => m.type === 'TelemetryBatch').pop();
  const afterSum = summarize(afterBatch, estimate(afterBatch, rate, rates, cfg.energy), rate, cfg.anomalies, cfg.hoursPerMonth);
  const bwAfter = afterSum.slices.find(s => s.slice === 'system.slice/batch-worker.service').usdHr;
  assert(bwAfter < bwBefore * 0.7, `expected CPU throttle to drop batch-worker cost (${bwBefore.toFixed(4)} -> ${bwAfter.toFixed(4)})`);
  assert(!afterSum.slices.some(s => s.slice === 'system.slice/nginx.service'), 'expected killed nginx.service to disappear');

  // Test forced demo Cross-AZ spike + reset
  t.setDemoSpike(true);
  const spikeBatch = msgs.filter(m => m.type === 'TelemetryBatch').pop();
  const spikeSum = summarize(spikeBatch, estimate(spikeBatch, rate, rates, cfg.energy), rate, cfg.anomalies, cfg.hoursPerMonth);
  assert(spikeSum.anomalies.some(a => a.code === 'VARANGIAN_CROSS_AZ'), 'expected forced Cross-AZ anomaly');

  t.resetDemo();
  const resetBatch = msgs.filter(m => m.type === 'TelemetryBatch').pop();
  const resetSum = summarize(resetBatch, estimate(resetBatch, rate, rates, cfg.energy), rate, cfg.anomalies, cfg.hoursPerMonth);
  assert(resetSum.slices.some(s => s.slice === 'system.slice/nginx.service'), 'expected resetDemo to restore killed slice');

  // Verify clean disconnect cancels pending ack timers
  t.send({ jsonrpc: '2.0', id: 99, method: 'remediate.enforce', params: { target: { cgroup: '/sys/fs/cgroup/system.slice/nginx.service' }, action: 'ThrottleCpu', quota_us: 20000, period_us: 100000 } });
  t.disconnect();
  const countAtClose = msgs.length + acks.length;
  await new Promise(r => setTimeout(r, 120));
  assert.strictEqual(msgs.length + acks.length, countAtClose, 'no messages or acks after disconnect');

  console.log(
    `OK: ${batches.length} batches, host ${hs.instance.type}, rate $${rate.usdHr}/hr, ` +
    `total ~$${baseSum.totals.usdHr.toFixed(3)}/hr ($${baseSum.totals.usdMo.toFixed(0)}/mo), ` +
    `throttled batch-worker $${bwBefore.toFixed(4)} -> $${bwAfter.toFixed(4)}/hr, acks ${acks.length}`
  );
})().catch(e => { console.error(e); process.exit(1); });
