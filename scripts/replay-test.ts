import assert = require('assert');
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { decodeReplayFile, decodeLengthPrefixedFrames, toDecimalString, resolveReplayExtensionRoot } from '../src/replay/protoDecode';
import { toHostInput, toBatchInput, fnv1a64Decimal } from '../src/replay/protoAdapter';
import { ReplaySource } from '../src/replay/replaySource';
import { toContractCostSnapshot, toContractHostBanner } from '../src/replay/contractCheck';
import { CostEngine, PricingStore } from 'varangian-cost-engine';

void (async () => {
  const root = path.join(__dirname, '..', '..');
  const fixture = path.join(root, 'fixtures', 'replay', 'varangian_sample_v1.bin');
  const proto = path.join(root, 'proto', 'varangian.proto');

  // --- decoder: golden host/profile values ---
  const decoded = await decodeReplayFile(fixture, { protoPath: proto });
  const p = decoded.profile;
  assert.strictEqual(p.hostname, 'varangian-host');
  assert.strictEqual(p.cpu_cores, 12);
  assert.strictEqual(p.total_ram_gb, 15.05);
  assert.strictEqual(p.discovery_mode, 'aws-imdsv2');
  assert.strictEqual(p.instance_id, 'i-0varangianlce0001');
  assert.strictEqual(p.instance_type, 'c5.2xlarge');
  assert.strictEqual(p.availability_zone, 'ap-southeast-1a');
  assert.strictEqual(p.kernel_release, '7.0.0-44-generic');
  assert.strictEqual(p.daemon_version, '0.1.0');
  assert.deepStrictEqual((p.storage_mounts || []).map(m => ({
    dev: m.dev_major + ':' + m.dev_minor, fs: m.fs_type, cls: m.storage_class
  })), [
    { dev: '259:2', fs: 'ext4', cls: 'block' },
    { dev: '259:1', fs: 'vfat', cls: 'block' },
    { dev: '0:57', fs: 'nfs4', cls: 'nfs' },
  ]);

  // --- telemetry golden values ---
  assert.strictEqual(decoded.telemetry.length, 5);
  const ts = decoded.telemetry.map(t => Number(t.timestamp_unix_ms));
  assert.deepStrictEqual(ts, [1796913359907, 1796913361908, 1796913363908, 1796913365908, 1796913367907]);
  const counts = decoded.telemetry.map(t => (t.active_processes || []).length);
  assert.deepStrictEqual(counts, [1, 1, 2, 4, 1]);

  const frame4 = decoded.telemetry[3].active_processes || [];
  const redis = frame4.find(x => x.pid === 2202);
  assert(redis, 'frame 4 has redis-server pid 2202');
  assert.strictEqual(redis.name, 'redis-server');
  assert.strictEqual(Number(redis.start_time_ticks), 820);
  assert.strictEqual(redis.cpu_percent, 1);
  assert.strictEqual(redis.rss_mb, 8.81);

  // Golden: telemetry frame with 4 processes includes redis/containerd/dockerd/python.
  const frameWith4 = decoded.telemetry.find(t => (t.active_processes || []).length === 4);
  assert(frameWith4, 'frame with 4 processes present');
  const names = (frameWith4.active_processes || []).map(x => [x.pid, Number(x.start_time_ticks), x.name]).sort((a,b)=>Number(a[0])-Number(b[0]));
  assert.deepStrictEqual(names, [[1659,722,'containerd'],[1779,743,'dockerd'],[2202,820,'redis-server'],[2354,841,'python']]);

  // Also confirm first frame redis cpu 1.5/rss 8.81/ticks 820 as seen in sample.
  const redis0 = (decoded.telemetry[0].active_processes || []).find(x => x.pid === 2202);
  assert(redis0);
  assert.strictEqual(redis0.cpu_percent, 1.5);
  assert.strictEqual(redis0.rss_mb, 8.81);
  assert.strictEqual(Number(redis0.start_time_ticks), 820);

  // --- uint64 above 2^53 stays string ---
  assert.strictEqual(toDecimalString('9007199254740993', 'test'), '9007199254740993');
  // decoder uses longs:String; timestamp fields arrive as strings in raw message
  assert.strictEqual(typeof decoded.telemetry[0].timestamp_unix_ms, 'string');

  // --- split/coalesced frames ---
  const buf = fs.readFileSync(fixture);
  const frames = decodeLengthPrefixedFrames(buf);
  assert(frames.length >= 6, 'expected host profile + 5 telemetry frames');
  // coalesced: whole buffer decodes
  const coalesced = decodeLengthPrefixedFrames(buf);
  assert.strictEqual(coalesced.length, frames.length);
  // split: concatenate then split artificially at odd boundary and reassemble
  const splitAt = Math.floor(buf.length / 2);
  const a = buf.subarray(0, splitAt);
  const b = buf.subarray(splitAt);
  const rejoined = Buffer.concat([a, b]);
  const roundTrip = decodeLengthPrefixedFrames(rejoined);
  assert.strictEqual(roundTrip.length, frames.length);
  assert.deepStrictEqual(roundTrip.map(f => f.length), frames.map(f => f.length));

  // --- adapter mapping ---
  const host = toHostInput(decoded.profile, ts[0]);
  assert.strictEqual(host.discovery_mode, 'imdsv2');
  assert.strictEqual(host.ami_os, 'linux');
  assert.strictEqual(host.instance_life_cycle, 'on-demand');
  assert.strictEqual(host.public_ipv4_present, false);
  assert.strictEqual(host.nat_routed, true);
  assert.strictEqual(host.vcpu_count, 12);
  assert.strictEqual(host.total_mem_bytes, Math.round(15.05 * 1024 ** 3));
  assert.deepStrictEqual(host.mounts.map(m => [m.dev_id, m.fs_type, m.s_magic, m.aws_service]), [
    ['259:2','ext4','0xef53','AmazonEBS'],
    ['259:1','vfat','0x4d44','AmazonEBS'],
    ['0:57','nfs4','0x6969','AmazonEFS'],
  ]);
  const batch4 = toBatchInput(decoded.telemetry[3], 4, 0);
  const p4 = batch4.processes.find(x => x.tgid === 2202);
  assert(p4);
  assert.strictEqual(p4.start_time_ticks, 820);
  assert.strictEqual(p4.comm, 'redis-server');
  assert.strictEqual(p4.cgroup_path, '/system.slice/docker-b9350b71dcd674702d926609ddd6791ddaf368ef3acaae71a740ac231e4abf40.scope');
  assert.strictEqual(p4.cgroup_id, fnv1a64Decimal('/system.slice/docker-b9350b71dcd674702d926609ddd6791ddaf368ef3acaae71a740ac231e4abf40.scope'));
  assert.ok(Math.abs(p4.cpu_delta_ns - (1/100*2000*1e6)) < 1e-3);
  assert.ok(Math.abs(p4.rss_bytes - Math.round(8.81*1024**2)) <= 1);
  assert.deepStrictEqual(p4.storage_io, []);
  assert.deepStrictEqual(p4.network_flows, []);
  // cgroup_summaries ignored (no field carried into batch)
  assert.strictEqual((batch4 as unknown as {cgroup_summaries?: unknown}).cgroup_summaries, undefined);

  // --- engine + contract mapping sanity ---
  const store = PricingStore.fromDefaultFile();
  const engine = new CostEngine(store, host); // no workload_slice_prefix
  const banner = engine.buildHostBanner();
  assert.strictEqual(banner.instance_type, 'c5.2xlarge');
  assert.strictEqual(banner.vcpu_count, 8);
  assert.strictEqual(banner.total_mem_gib, 16);

  const snapshots = decoded.telemetry.map((t, i) => engine.processBatch(toBatchInput(t, i + 1, 0)));
  for (const snap of snapshots) {
    const total = snap.totals.workloads_only.direct_usd_hr + snap.totals.system_overhead.direct_usd_hr + snap.totals.host_reconciliation.idle_host_usd_hr;
    assert.ok(Math.abs(total - 0.392) < 1e-6, 'expected 0.392 got ' + total);
  }
  const snapWithDocker = snapshots[3]; // telemetry frame with containerd+dockerd+python+redis
  const dockerSvc = snapWithDocker.slices.find(s => s.slice_name === 'docker.service');
  const dockerScope = snapWithDocker.slices.find(s => s.slice_name.includes('docker-') && s.slice_name.endsWith('.scope'));
  assert(dockerSvc, 'docker.service present');
  assert.strictEqual(dockerSvc.scope, 'system');
  assert(dockerScope, 'docker-*.scope present');
  assert.strictEqual(dockerScope.scope, 'workload');

  // contract-mapped banner/snapshot carry required fields
  const cb = toContractHostBanner(banner);
  const cs = toContractCostSnapshot(snapWithDocker);
  assert.strictEqual(cb.source_label, 'Engine (replay)');
  assert.strictEqual(cb.pricing_meta.source_label, 'Engine (replay)');
  assert.strictEqual(cb.pricing_meta.io2_provisioned_gib, 0);
  assert.strictEqual(cs.totals.environmental.p_min_w, 0);
  assert.strictEqual(cs.totals.system_overhead.compute_usd_hr, 0);

  // --- ReplaySource emits contract messages ---
  const rs = new ReplaySource({ fixturePath: fixture, protoPath: proto, realtime: false, loop: false });
  const msgs: unknown[] = [];
  rs.on('message', (m) => msgs.push(m));
  await rs.connect();
  await new Promise(r => setTimeout(r, 20));
  assert(msgs.length >= 2, 'host banner + at least one snapshot');
  const first = msgs[0] as { type: string; host_banner: { instance_type: string } };
  assert.strictEqual(first.type, 'host_banner');
  assert.strictEqual(first.host_banner.instance_type, 'c5.2xlarge');
  const snapMsg = msgs.find((m): m is { type: string; cost_snapshot: { totals: { host_reconciliation: { idle_host_usd_hr: number }; workloads_only: { direct_usd_hr: number }; system_overhead: { direct_usd_hr: number } } } } => typeof m === 'object' && m !== null && (m as { type?: unknown }).type === 'replay_snapshot');
  assert(snapMsg, 'replay snapshot message present');
  const tot = snapMsg.cost_snapshot.totals.workloads_only.direct_usd_hr + snapMsg.cost_snapshot.totals.system_overhead.direct_usd_hr + snapMsg.cost_snapshot.totals.host_reconciliation.idle_host_usd_hr;
  assert.ok(Math.abs(tot - 0.392) < 1e-6);
  rs.disconnect();

  // Regression: compiled-out default paths must not depend on cwd or TS source layout.
  const extRoot = resolveReplayExtensionRoot();
  assert(fs.existsSync(path.join(extRoot, 'fixtures', 'replay', 'varangian_sample_v1.bin')), 'resolved replay fixture exists');
  assert(fs.existsSync(path.join(extRoot, 'proto', 'varangian.proto')), 'resolved proto exists');
  const cwdBefore = process.cwd();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'varangian-replay-'));
  try {
    process.chdir(tmp);
    const rsDefault = new ReplaySource({ realtime: false, loop: false });
    const msgs2: unknown[] = [];
    rsDefault.on('message', (m: unknown) => msgs2.push(m));
    await rsDefault.connect();
    await new Promise((r) => setTimeout(r, 20));
    const hasSnap = msgs2.some((m) => typeof m === 'object' && m !== null && (m as { type?: unknown }).type === 'replay_snapshot');
    assert(hasSnap, 'default-path replay emits snapshot when cwd is different');
    rsDefault.disconnect();
  } finally {
    process.chdir(cwdBefore);
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log('OK: replay decode/adapter/engine golden tests passed');
})().catch((e) => { console.error(e); process.exit(1); });







