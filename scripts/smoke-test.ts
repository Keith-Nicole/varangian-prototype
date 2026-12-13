// Headless verification of transport framing, price loading, estimator/summary,
// anomaly detection, live mock remediation mutations, and clean disconnect.
import assert = require('assert');
import { MockTransport } from '../src/transport';
import type { DaemonMessage, JsonRpcResponse } from '../src/transport';
import { loadRates } from '../src/prices';
import { estimate, summarize } from '../src/estimator';
import type { HostProfile, TelemetryBatch } from '../src/estimator';
import * as contract from '../src/mock-contract';
import type { ContractState } from '../src/mock-contract';
import cfg = require('../src/config');
import { assertEstimatorParity } from './estimator-parity';

void (async () => {
  // Guard: estimator/config output must match the pre-migration JS snapshot.
  assertEstimatorParity();

  const t = new MockTransport({ tickMs: 35 });
  const msgs: (HostProfile | TelemetryBatch)[] = [];
  const acks: JsonRpcResponse[] = [];
  t.on('message', (m: DaemonMessage) => {
    if ('jsonrpc' in m) acks.push(m);
    else msgs.push(m);
  });
  t.on('bad-line', (l: string) => assert.fail('bad line: ' + l));
  t.connect();
  await new Promise(r => setTimeout(r, 320));

  const hs = msgs.find((m): m is HostProfile => m.type === 'HostProfile');
  const batches = msgs.filter((m): m is TelemetryBatch => m.type === 'TelemetryBatch');
  assert(hs && batches.length >= 3, 'expected handshake and 3+ batches');

  const { rate, rates } = await loadRates(hs);
  const baseRecs = estimate(batches[0], rate, rates, cfg.energy);
  baseRecs.forEach(r => assert(Number.isFinite(r.usdPerHr) && Number.isFinite(r.gCO2PerHr)));

  const baseSum = summarize(batches[0], baseRecs, rate, cfg.anomalies, cfg.hoursPerMonth);
  assert(baseSum.slices.length === 5, 'expected 5 slices in baseline');
  assert(Math.abs(baseSum.host.attributedHostHr + baseSum.host.idleHostHr - rate.usdHr) < 1e-9,
    'attributed + idle host cost must reconcile to EC2 hourly rate');
  assert(baseSum.totals.usdMo > baseSum.totals.usdHr * 700, 'monthly projection uses 730h');

  // ---- Contract v1.0 adapter ------------------------------------------------
  const hostBanner = contract.buildHostBanner(hs, rate, rates, cfg);
  const baseState: ContractState = {
    connected: true, connState: 'connected', isMock: true, profile: hs, rate, rates,
    batch: batches[0], recs: baseRecs, summary: baseSum,
    history: [], log: [], audit: [], bad: 0, droppedFrames: 0, seqGaps: 0
  };
  const snap = contract.buildCostSnapshot(baseState, cfg, hostBanner);
  assert.strictEqual(snap.schema_version, '1.0', 'contract schema version is 1.0');
  assert.strictEqual(snap.type, 'cost_snapshot');
  assert.strictEqual(hostBanner.discovery_mode, 'placeholder');
  assert.strictEqual(hostBanner.source_label, 'Mock');
  assert.strictEqual(hostBanner.is_placeholder, true);
  assert(hostBanner.pricing_meta.unit_rates && hostBanner.pricing_meta.unit_rates.public_egress_gb > 0,
    'pricing_meta.unit_rates is populated');

  // Workloads vs system overhead must partition the slice spend, not double-count it.
  const sliceDirect = snap.slices.reduce((a, g) => a + g.direct_usd_hr, 0);
  const splitDirect = snap.totals.workloads_only.direct_usd_hr + snap.totals.system_overhead.direct_usd_hr;
  assert(Math.abs(sliceDirect - splitDirect) < 1e-9, 'workloads_only + system_overhead partitions slice spend');
  assert(snap.totals.workloads_only.direct_usd_hr > 0, 'workload burn is non-zero');
  assert(snap.totals.system_overhead.direct_usd_hr > 0, 'system overhead is non-zero');
  assert(snap.slices.some(g => g.scope === 'system'), 'ssh/system slice is scoped system');
  const ssh = snap.slices.find(g => g.slice_name === 'ssh.service');
  assert(ssh && ssh.scope === 'system' && ssh.remediable === false, 'ssh.service is system scope and not remediable');
  assert(snap.slices.filter(g => g.scope === 'workload').every(g => g.remediable === true),
    'workload slices are remediable');
  assert(snap.totals.host_reconciliation.total_host_usd_hr >= snap.totals.host_reconciliation.provisioned_instance_usd_hr,
    'host reconciliation carries provisioned + NAT/IPv4');

  // cgroup_id must remain a string end-to-end (64-bit inode > 2^53).
  assert(snap.slices.every(g => typeof g.cgroup_id === 'string'), 'slice cgroup_id is a string');
  assert(snap.processes.every(p => typeof p.cgroup_id === 'string'), 'process cgroup_id is a string');
  const bigId = '9007199254740993';
  const bigState: ContractState = {
    ...baseState,
    batch: { ...batches[0], processes: batches[0].processes.map((p, i) => i === 0 ? { ...p, cgroup_id: bigId } : p) }
  };
  const bigSnap = contract.buildCostSnapshot(bigState, cfg, hostBanner);
  const bigProc = bigSnap.processes.find(p => p.tgid === batches[0].processes[0].pid);
  assert(bigProc, 'the first fixture process survives the contract mapping');
  assert.strictEqual(bigProc.cgroup_id, bigId,
    'cgroup_id above 2^53 survives as an exact string');

  // process_key is tgid:start_time_ticks and changes when a PID is reused.
  const k1 = contract.processKeyFor({ pid: 987654, comm: 'alpha', slice: 'system.slice/a.service', cgroup_id: '1' });
  const k2 = contract.processKeyFor({ pid: 987654, comm: 'beta', slice: 'system.slice/b.service', cgroup_id: '2' });
  const k3 = contract.processKeyFor({ pid: 987654, comm: 'beta', slice: 'system.slice/b.service', cgroup_id: '2' });
  assert.notStrictEqual(k1.key, k2.key, 'PID reuse with a new identity yields a new process_key');
  assert.strictEqual(k2.key, k3.key, 'the same live identity keeps its process_key');
  assert.strictEqual(k2.key, `987654:${k2.start}`);
  assert(snap.processes.every(p => p.process_key === `${p.tgid}:${p.start_time_ticks}`),
    'every process_key is tgid:start_time_ticks');

  // Warnings cover the four required engine cases plus the identity placeholder.
  const codes = new Set(snap.warnings.map(w => w.code));
  assert(codes.has('FREE_EGRESS_TIER_NOTE'), 'free egress tier note is emitted');
  assert(codes.has('PLACEHOLDER_IDENTITY'), 'placeholder identity warning is emitted');
  const tBanner = contract.buildHostBanner({ instance: { type: 't3.micro', region: 'x', az: 'y' } }, rate, rates, cfg);
  const tSnap = contract.buildCostSnapshot({ connected: true, batch: null, summary: null }, cfg, tBanner);
  assert(tSnap.warnings.some(w => w.code === 'T_SERIES_UNLIMITED'), 'T-series unlimited warning is emitted');
  const gBanner = contract.buildHostBanner({ instance: { type: 'g4dn.xlarge', region: 'x', az: 'y' } }, rate, rates, cfg);
  const gSnap = contract.buildCostSnapshot({ connected: true, batch: null, summary: null }, cfg, gBanner);
  assert(gSnap.warnings.some(w => w.code === 'GPU_SCAD_9_9_1'), 'GPU 9:9:1 warning is emitted');
  const io2Banner = contract.buildHostBanner({ instance: { type: 'c5.2xlarge', region: 'x', az: 'y' } }, rate, rates, cfg);
  io2Banner.pricing_meta.io2_provisioned_gib = 500;
  const io2Snap = contract.buildCostSnapshot({ connected: true, batch: null, summary: null }, cfg, io2Banner);
  assert(io2Snap.warnings.some(w => w.code === 'EBS_IO2_BLOAT_1000_1'), 'io2 1,000:1 warning is emitted');

  // Audit events expose the contract status/action vocabulary.
  const ev = contract.buildRemediationEvent({ id: 'rem-001', target_cgroup_path: '/x.service', action: 'ThrottleIo', status: 'not_yet_implemented' });
  assert.deepStrictEqual(
    { id: ev.id, action: ev.action, status: ev.status, timeout_ms: ev.timeout_ms },
    { id: 'rem-001', action: 'ThrottleIo', status: 'not_yet_implemented', timeout_ms: 5000 }
  );
  for (const action of ['ThrottleCpu', 'ThrottleMemory', 'ThrottleIo', 'KillCgroup'] as const) {
    assert.strictEqual(contract.buildRemediationEvent({ action }).action, action);
  }
  assert(!JSON.stringify(contract.buildRemediationEvent({ action: 'ThrottleCpu' })).includes('KillPid'),
    'KillPid is not part of the contract');

  const bwBefore = baseSum.slices.find(s => s.slice === 'system.slice/batch-worker.service')!.usdHr;

  // Test protected-slice guard + live mock mutations
  t.send({ jsonrpc: '2.0', id: 1, method: 'remediate.enforce', params: { target: { cgroup: '/sys/fs/cgroup/system.slice/batch-worker.service' }, action: 'ThrottleCpu', quota_us: 20000, period_us: 100000 } });
  t.send({ jsonrpc: '2.0', id: 2, method: 'remediate.enforce', params: { target: { cgroup: '/sys/fs/cgroup/ssh.service' }, action: 'KillCgroup', atomic: true } });
  t.send({ jsonrpc: '2.0', id: 3, method: 'remediate.enforce', params: { target: { cgroup: '/sys/fs/cgroup/system.slice/nginx.service' }, action: 'KillCgroup', atomic: true } });
  await new Promise(r => setTimeout(r, 220));

  const a1 = acks.find(a => a.id === 1);
  const a2 = acks.find(a => a.id === 2);
  const a3 = acks.find(a => a.id === 3);
  assert(a1 && a1.result && a2 && a2.error && a3 && a3.result, 'expected three JSON-RPC acks');
  assert.strictEqual(a1.result.file, 'cpu.max');
  assert.strictEqual(a2.error.message, 'target_protected');
  assert.strictEqual(a3.result.file, 'cgroup.kill');

  const afterBatch = msgs.filter((m): m is TelemetryBatch => m.type === 'TelemetryBatch').pop();
  assert(afterBatch, 'expected a telemetry batch after remediation');
  const afterSum = summarize(afterBatch, estimate(afterBatch, rate, rates, cfg.energy), rate, cfg.anomalies, cfg.hoursPerMonth);
  const bwAfter = afterSum.slices.find(s => s.slice === 'system.slice/batch-worker.service')!.usdHr;
  assert(bwAfter < bwBefore * 0.7, `expected CPU throttle to drop batch-worker cost (${bwBefore.toFixed(4)} -> ${bwAfter.toFixed(4)})`);
  assert(!afterSum.slices.some(s => s.slice === 'system.slice/nginx.service'), 'expected killed nginx.service to disappear');

  // Test forced demo Cross-AZ spike + reset
  t.setDemoSpike(true);
  const spikeBatch = msgs.filter((m): m is TelemetryBatch => m.type === 'TelemetryBatch').pop();
  assert(spikeBatch, 'expected a forced-spike telemetry batch');
  const spikeSum = summarize(spikeBatch, estimate(spikeBatch, rate, rates, cfg.energy), rate, cfg.anomalies, cfg.hoursPerMonth);
  assert(spikeSum.anomalies.some(a => a.code === 'VARANGIAN_CROSS_AZ'), 'expected forced Cross-AZ anomaly');

  t.resetDemo();
  const resetBatch = msgs.filter((m): m is TelemetryBatch => m.type === 'TelemetryBatch').pop();
  assert(resetBatch, 'expected a reset telemetry batch');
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
