import assert = require('assert');
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ReplaySource, resolveReplayExtensionRoot, getMissingFromEngineSummary } from '../src/replay/replaySource';
import { MISSING_FROM_ENGINE, toContractCostSnapshot, toContractHostBanner } from '../src/replay/contractCheck';
import { CostEngine, PricingStore } from 'varangian-cost-engine/dist/src/engine/index.js';

void (async () => {
  const root = path.join(__dirname, '..', '..');
  const fixture = path.join(root, 'fixtures', 'replay', 'varangian_sample_v1.bin');
  const proto = path.join(root, 'proto', 'varangian.proto');

  // --- ReplaySource emits contract messages using canonical engine decoder path ---
  const rs = new ReplaySource({ fixturePath: fixture, protoPath: proto, realtime: false, loop: false });
  const msgs: unknown[] = [];
  rs.on('message', (m) => msgs.push(m));
  const ended = new Promise<void>((resolve) => rs.on('end', () => resolve()));
  await rs.connect();
  await Promise.race([ended, new Promise(r => setTimeout(r, 200))]);

  assert(msgs.length >= 2, 'host banner + at least one snapshot');
  const first = msgs[0] as { type: string; host_banner: { instance_type: string; hostname: string; discovery_mode: string; daemon_version: string; is_placeholder: boolean; pricing_meta: { price_snapshot_date: string }; mounts: Array<{ mount_point: string }> } };
  assert.strictEqual(first.type, 'host_banner');
  assert.strictEqual(first.host_banner.hostname, 'varangian-host');
  assert.strictEqual(first.host_banner.instance_type, 'c5.2xlarge');
  assert.strictEqual(first.host_banner.discovery_mode, 'imdsv2');
  assert.strictEqual(first.host_banner.daemon_version, '0.1.0');
  assert.strictEqual(first.host_banner.is_placeholder, false);
  assert.strictEqual(first.host_banner.pricing_meta.price_snapshot_date, '2026-12-13');

  const snapMsgs = msgs.filter((m): m is { type: string; host_banner: HostBanner; cost_snapshot: CostSnapshot } => typeof m === 'object' && m !== null && (m as { type?: unknown }).type === 'replay_snapshot');
  assert.strictEqual(snapMsgs.length, 5, 'all 5 telemetry snapshots emitted');

  // Golden telemetry timestamps/sequence via emitted contract snapshots
  const ts = snapMsgs.map(m => m.cost_snapshot.timestamp_ms);
  assert.deepStrictEqual(ts, [1796913359907, 1796913361908, 1796913363908, 1796913365908, 1796913367907]);

  // Totals reconcile to provisioned hourly rate
  for (const m of snapMsgs) {
    const tot = m.cost_snapshot.totals.workloads_only.direct_usd_hr + m.cost_snapshot.totals.system_overhead.direct_usd_hr + m.cost_snapshot.totals.host_reconciliation.idle_host_usd_hr;
    assert.ok(Math.abs(tot - 0.392) < 1e-6, 'expected 0.392 got ' + tot);
  }

  // Frame with docker/containerd/python/redis present
  const snapWithDocker = snapMsgs[3].cost_snapshot;
  const dockerSvc = snapWithDocker.slices.find(s => s.slice_name === 'docker.service');
  const dockerScope = snapWithDocker.slices.find(s => s.slice_name.includes('docker-') && s.slice_name.endsWith('.scope'));
  assert(dockerSvc, 'docker.service present');
  assert.strictEqual(dockerSvc.scope, 'system');
  assert(dockerScope, 'docker-*.scope present');
  assert.strictEqual(dockerScope.scope, 'workload');

  // Process counts per frame: 1,1,2,4,1
  const processCounts = snapMsgs.map(m => m.cost_snapshot.processes.length);
  assert.deepStrictEqual(processCounts, [1, 1, 2, 4, 1], 'process counts per frame');

  // Frame 4 (1-based) / index 3 has containerd 1659/722, dockerd 1779/743, python 2354/841
  const frame4 = snapMsgs[3].cost_snapshot;
  const byPidTicks = new Map(frame4.processes.map(p => [`${p.tgid}/${p.start_time_ticks}`, p]));
  const containerd = byPidTicks.get('1659/722');
  const dockerd = byPidTicks.get('1779/743');
  const python = byPidTicks.get('2354/841');
  assert(containerd, 'frame 4 has containerd 1659/722');
  assert.strictEqual(containerd.comm, 'containerd');
  assert(dockerd, 'frame 4 has dockerd 1779/743');
  assert.strictEqual(dockerd.comm, 'dockerd');
  assert(python, 'frame 4 has python 2354/841');
  assert.strictEqual(python.comm, 'python');

  // 3 mounts
  assert.strictEqual(first.host_banner.mounts.length, 3, '3 mounts');
  const mountPoints = first.host_banner.mounts.map(m => m.mount_point).sort();
  assert.deepStrictEqual(mountPoints, ['/boot/efi', '/mnt/data', '/mnt/efs']);

  // cgroup_id: all non-empty and unique per distinct cgroup_path
  for (const m of snapMsgs) {
    const pathToIds = new Map<string, Set<string>>();
    for (const p of m.cost_snapshot.processes) {
      assert(p.cgroup_id && p.cgroup_id !== '', `non-empty cgroup_id for pid ${p.tgid} path ${p.cgroup_path}`);
      assert(/^[0-9]+$/.test(p.cgroup_id), `cgroup_id decimal string for ${p.cgroup_path}`);
      const set = pathToIds.get(p.cgroup_path) ?? new Set<string>();
      set.add(p.cgroup_id);
      pathToIds.set(p.cgroup_path, set);
    }
    for (const [cgPath, ids] of pathToIds.entries()) {
      assert.strictEqual(ids.size, 1, `cgroup_id unique per distinct path ${cgPath}`);
    }
    // distinct paths => distinct ids (in this fixture)
    const distinctPaths = Array.from(pathToIds.keys());
    const distinctIds = new Set(Array.from(pathToIds.values()).map(s => Array.from(s)[0]));
    assert.strictEqual(distinctIds.size, distinctPaths.length, 'distinct cgroup paths map to distinct cgroup_ids');
  }
  rs.disconnect();

  // Contract mapping sanity (engine -> contract) remains explicit.
  const store = PricingStore.fromDefaultFile();
  const host = {
    schema_version: '1.0' as const,
    daemon_version: '0.1.0',
    timestamp_ms: 1796913359907,
    hostname: 'varangian-host',
    discovery_mode: 'imdsv2' as const,
    instance_id: 'i-0varangianlce0001',
    instance_type: 'c5.2xlarge',
    region: 'ap-southeast-1',
    availability_zone: 'ap-southeast-1a',
    ami_os: 'linux' as const,
    instance_life_cycle: 'on-demand' as const,
    public_ipv4_present: false,
    nat_routed: true,
    vcpu_count: 12,
    total_mem_bytes: Math.round(15.05 * 1024 ** 3),
    mounts: [
      { dev_id: '259:2', mount_point: '/mnt/data', fs_type: 'ext4', s_magic: '0xef53', aws_service: 'AmazonEBS' as const },
      { dev_id: '259:1', mount_point: '/boot/efi', fs_type: 'vfat', s_magic: '0x4d44', aws_service: 'AmazonEBS' as const },
      { dev_id: '0:57', mount_point: '/mnt/efs', fs_type: 'nfs4', s_magic: '0x6969', aws_service: 'AmazonEFS' as const },
    ],
  };
  const engine = new CostEngine(store, host);
  const banner = engine.buildHostBanner();
  const cb = toContractHostBanner(banner);
  assert.strictEqual(cb.source_label, 'Engine (replay)');
  assert.strictEqual(cb.pricing_meta.source_label, 'Engine (replay)');
  assert.strictEqual(cb.pricing_meta.io2_provisioned_gib, 0);
  // Sanity check a mapped snapshot carries the missing-field defaults
  const snap = engine.processBatch({
    schema_version: '1.0',
    seq: 1,
    timestamp_ms: 1796913359907,
    interval_ms: 2000,
    dropped_frames: 0,
    malformed_lines: 0,
    seq_gaps: 0,
    host: { cpu_util_pct: 2, mem_used_bytes: 0, mem_total_bytes: host.total_mem_bytes, load_avg_1m: 0.1, load_avg_5m: 0.1 },
    processes: [],
  });
  const cs = toContractCostSnapshot(snap);
  assert.strictEqual(cs.totals.environmental.p_min_w, 0);
  assert.strictEqual(cs.totals.system_overhead.compute_usd_hr, 0);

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

  // MISSING_FROM_ENGINE summary (action item 3)
  const summary = getMissingFromEngineSummary();
  for (const f of MISSING_FROM_ENGINE) assert(summary.includes(f), `summary includes ${f}`);
  console.log(summary);
  console.log('OK: replay decode/adapter/engine golden tests passed');
})().catch((e) => { console.error(e); process.exit(1); });

