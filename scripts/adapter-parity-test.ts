import assert = require('assert');
import * as fs from 'fs';
import * as path from 'path';
import * as protobuf from 'protobufjs';
import { CostEngine, PricingStore, ProtoAdapter } from 'varangian-cost-engine/dist/src/engine/index.js';
import type { BatchInput, HostInput } from 'varangian-cost-engine/dist/src/engine/index.js';

type Json = string | number | boolean | null | Json[] | { [k: string]: Json };

interface RawStorageMount { device?: string; mount_point?: string; fs_type?: string; storage_class?: string; dev_major?: number; dev_minor?: number; }
interface RawHostProfile { hostname?: string; cpu_cores?: number; total_ram_gb?: number; discovery_mode?: string; instance_id?: string; instance_type?: string; region?: string; availability_zone?: string; storage_mounts?: RawStorageMount[]; daemon_version?: string; }
interface RawSystemOverview { total_cpu_percent?: number; used_ram_gb?: number; total_ram_gb?: number; load_avg_1m?: number; load_avg_5m?: number; }
interface RawProcessMetric { pid?: number; start_time_ticks?: string | number; name?: string; cpu_percent?: number; rss_mb?: number; cgroup?: string; }
interface RawTelemetrySnapshot { timestamp_unix_ms?: string | number; interval_ms?: string | number; system_overview?: RawSystemOverview; active_processes?: RawProcessMetric[]; }
interface RawStreamNotice { dropped_frames?: string | number; }
interface RawServerMessage { host_profile?: RawHostProfile; telemetry?: RawTelemetrySnapshot; stream_notice?: RawStreamNotice; }

const SCHEMA_VERSION = '1.0' as const;
const BYTES_PER_GIB = 1024 ** 3;
const BYTES_PER_MIB = 1024 ** 2;
const NS_PER_MS = 1_000_000;
const S_MAGIC_BY_FS: Record<string, string> = { ext4: '0xef53', nfs4: '0x6969', vfat: '0x4d44' };

function fnv1a64Decimal(input: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < input.length; i++) { hash ^= BigInt(input.charCodeAt(i)); hash = (hash * prime) & mask; }
  return hash.toString(10);
}
function toSafeNumber(value: string | number | undefined, field: string): number {
  if (typeof value === 'number') { if (!Number.isFinite(value)) throw new Error('Invalid number for ' + field); return value; }
  if (typeof value === 'string') { if (value.trim() === '') throw new Error('Empty numeric string for ' + field); const n = Number(value); if (!Number.isFinite(n)) throw new Error('Invalid numeric string for ' + field); return n; }
  throw new Error('Missing numeric value for ' + field);
}
function asDiscoveryMode(mode: string | undefined): HostInput['discovery_mode'] {
  if (mode === 'aws-imdsv2') return 'imdsv2';
  if (mode === 'local-fallback' || mode === 'disabled' || mode === 'placeholder' || mode === 'imdsv2') return mode;
  return 'placeholder';
}
function toHostInput(profile: RawHostProfile, timestampMs: number): HostInput {
  const totalRamGb = profile.total_ram_gb ?? 0;
  const mounts = (profile.storage_mounts ?? []).map((m) => {
    const fsType = m.fs_type ?? '';
    const storageClass = (m.storage_class ?? '').toLowerCase();
    return {
      dev_id: `${m.dev_major ?? 0}:${m.dev_minor ?? 0}`,
      mount_point: m.mount_point ?? '',
      fs_type: fsType,
      s_magic: S_MAGIC_BY_FS[fsType] ?? '0x0',
      aws_service: storageClass === 'nfs' ? 'AmazonEFS' as const : 'AmazonEBS' as const,
    };
  });
  return {
    schema_version: SCHEMA_VERSION,
    daemon_version: profile.daemon_version ?? 'unknown',
    timestamp_ms: timestampMs,
    hostname: profile.hostname ?? 'unknown-host',
    discovery_mode: asDiscoveryMode(profile.discovery_mode),
    instance_id: profile.instance_id ?? '',
    instance_type: profile.instance_type ?? '',
    region: profile.region ?? '',
    availability_zone: profile.availability_zone ?? '',
    ami_os: 'linux',
    instance_life_cycle: 'on-demand',
    public_ipv4_present: false,
    nat_routed: true,
    vcpu_count: profile.cpu_cores ?? 0,
    total_mem_bytes: Math.round(totalRamGb * BYTES_PER_GIB),
    mounts,
  };
}
function toBatchInput(snapshot: RawTelemetrySnapshot, seq: number, droppedFrames = 0): BatchInput {
  const intervalMs = toSafeNumber(snapshot.interval_ms, 'telemetry.interval_ms');
  const so = snapshot.system_overview ?? {};
  const processes = (snapshot.active_processes ?? []).map((p) => {
    const cgroupPath = p.cgroup ?? '/';
    const cpuPercent = p.cpu_percent ?? 0;
    const rssMb = p.rss_mb ?? 0;
    return {
      tgid: p.pid ?? 0,
      start_time_ticks: toSafeNumber(p.start_time_ticks, 'process.start_time_ticks'),
      comm: p.name ?? '',
      cgroup_id: fnv1a64Decimal(cgroupPath),
      cgroup_path: cgroupPath,
      cpu_delta_ns: (cpuPercent / 100) * intervalMs * NS_PER_MS,
      rss_bytes: Math.round(rssMb * BYTES_PER_MIB),
      storage_io: [] as [],
      network_flows: [] as [],
    };
  });
  return {
    schema_version: SCHEMA_VERSION,
    seq,
    timestamp_ms: toSafeNumber(snapshot.timestamp_unix_ms, 'telemetry.timestamp_unix_ms'),
    interval_ms: intervalMs,
    dropped_frames: droppedFrames,
    malformed_lines: 0,
    seq_gaps: 0,
    host: {
      cpu_util_pct: so.total_cpu_percent ?? 0,
      mem_used_bytes: Math.round((so.used_ram_gb ?? 0) * BYTES_PER_GIB),
      mem_total_bytes: Math.round((so.total_ram_gb ?? 0) * BYTES_PER_GIB),
      load_avg_1m: so.load_avg_1m ?? 0,
      load_avg_5m: so.load_avg_5m ?? 0,
    },
    processes,
  };
}

function flatten(obj: unknown, prefix = '', out: Array<{ path: string; value: Json }> = []): Array<{ path: string; value: Json }> {
  if (obj === null || typeof obj === 'string' || typeof obj === 'number' || typeof obj === 'boolean') { out.push({ path: prefix || '<root>', value: obj as Json }); return out; }
  if (Array.isArray(obj)) { obj.forEach((v, i) => flatten(v, `${prefix}[${i}]`, out)); return out; }
  if (typeof obj === 'object') { for (const [k, v] of Object.entries(obj as Record<string, unknown>)) flatten(v, prefix ? `${prefix}.${k}` : k, out); return out; }
  out.push({ path: prefix || '<root>', value: String(obj) as Json }); return out;
}
interface Diff { path: string; local: Json | undefined; engine: Json | undefined; }
function diffObjects(local: unknown, engine: unknown): Diff[] {
  const l = new Map(flatten(local).map(x => [x.path, x.value]));
  const e = new Map(flatten(engine).map(x => [x.path, x.value]));
  const keys = Array.from(new Set([...l.keys(), ...e.keys()])).sort();
  const diffs: Diff[] = [];
  for (const k of keys) { const lv = l.get(k); const ev = e.get(k); if (JSON.stringify(lv) !== JSON.stringify(ev)) diffs.push({ path: k, local: lv, engine: ev }); }
  return diffs;
}
function printTable(title: string, diffs: Diff[]): void {
  console.log(`\n=== ${title} (${diffs.length} diff(s)) ===`);
  if (diffs.length === 0) { console.log('  (identical)'); return; }
  const rows = [['path', 'local', 'engine'], ...diffs.map(d => [d.path, JSON.stringify(d.local), JSON.stringify(d.engine)])];
  const widths = [0, 1, 2].map(i => Math.min(90, Math.max(...rows.map(r => (r[i] ?? '').length))));
  for (const r of rows) console.log('  ' + r.map((c, i) => (c ?? '').padEnd(widths[i]).slice(0, widths[i])).join(' | '));
}

async function decodeLocal(buf: Buffer, protoPath: string): Promise<{ host: HostInput; batches: BatchInput[]; droppedFrames: number }> {
  const root = new protobuf.Root();
  await root.load(protoPath, { keepCase: true });
  root.resolveAll();
  const T = root.lookupType('varangian.v1.ServerMessage');
  const frames: Buffer[] = [];
  let off = 0;
  while (off < buf.length) { const len = buf.readUInt32BE(off); off += 4; frames.push(Buffer.from(buf.subarray(off, off + len))); off += len; }
  const msgs = frames.map(frame => T.toObject(T.decode(frame), { longs: String, defaults: true, arrays: true, objects: true }) as RawServerMessage);
  const profile = msgs.find(m => m.host_profile)?.host_profile;
  if (!profile) throw new Error('missing host_profile');
  let dropped = 0;
  for (const m of msgs) if (m.stream_notice?.dropped_frames != null) dropped += toSafeNumber(m.stream_notice.dropped_frames, 'dropped_frames');
  const telemetry = msgs.map(m => m.telemetry).filter((t): t is RawTelemetrySnapshot => !!t);
  const firstTs = toSafeNumber(telemetry[0].timestamp_unix_ms, 'timestamp_unix_ms');
  const host = toHostInput(profile, firstTs);
  const batches = telemetry.map((t, i) => toBatchInput(t, i + 1, i === 0 ? dropped : 0));
  return { host, batches, droppedFrames: dropped };
}

function decodeEngine(buf: Buffer, hostTimestampMs: number): { host: HostInput | null; batches: BatchInput[]; kinds: string[]; rawTelemetry: Array<{ kind: string; batch?: BatchInput }> } {
  const adapter = new ProtoAdapter({ nowMs: () => hostTimestampMs });
  const messages = adapter.pushChunk(buf);
  let host: HostInput | null = null;
  const batches: BatchInput[] = [];
  const kinds: string[] = [];
  const rawTelemetry: Array<{ kind: string; batch?: BatchInput }> = [];
  for (const m of messages) {
    kinds.push(m.kind);
    if (m.kind === 'host_profile') host = m.host;
    if (m.kind === 'telemetry') { batches.push(m.batch); rawTelemetry.push({ kind: m.kind, batch: m.batch }); }
    else rawTelemetry.push({ kind: m.kind });
  }
  return { host, batches, kinds, rawTelemetry };
}

function snapshotSummary(snap: ReturnType<CostEngine['processBatch']>): { workload: number; system: number; idle: number; sliceNamesScopes: string[]; processKeys: string[]; cgroupIds: string[] } {
  return {
    workload: snap.totals.workloads_only.direct_usd_hr,
    system: snap.totals.system_overhead.direct_usd_hr,
    idle: snap.totals.host_reconciliation.idle_host_usd_hr,
    sliceNamesScopes: snap.slices.map(s => `${s.slice_name}:${s.scope}`).sort(),
    processKeys: snap.processes.map(p => p.process_key).sort(),
    cgroupIds: Array.from(new Set(snap.processes.map(p => p.cgroup_id))).sort(),
  };
}

void (async () => {
  const root = path.resolve(__dirname, '..', '..');
  const fixture = path.join(root, 'fixtures', 'replay', 'varangian_sample_v1.bin');
  const proto = path.join(root, 'proto', 'varangian.proto');
  const buf = fs.readFileSync(fixture);

  const local = await decodeLocal(buf, proto);
  const engine = decodeEngine(buf, local.host.timestamp_ms);

  console.log('engine message kinds:', engine.kinds);
  console.log('local batches:', local.batches.length, 'engine batches:', engine.batches.length);
  console.log('local droppedFrames (from stream_notice):', local.droppedFrames);

  const allDiffs: Diff[] = [];

  const hostDiffs = diffObjects(local.host, engine.host);
  printTable('HostInput', hostDiffs);
  allDiffs.push(...hostDiffs.map(d => ({ ...d, path: `host.${d.path}` })));

  const maxB = Math.max(local.batches.length, engine.batches.length);
  for (let i = 0; i < maxB; i++) {
    const bd = diffObjects(local.batches[i] ?? null, engine.batches[i] ?? null);
    printTable(`BatchInput[${i}] (seq=${local.batches[i]?.seq ?? '?'})`, bd);
    allDiffs.push(...bd.map(d => ({ ...d, path: `batch[${i}].${d.path}` })));
  }

  if (engine.host) {
    const store = PricingStore.fromDefaultFile();
    const engLocal = new CostEngine(store, local.host);
    const engEngine = new CostEngine(store, engine.host);
    const snapRows: string[][] = [['frame', 'field', 'local', 'engine', 'delta']];
    let snapDiffs = 0;
    for (let i = 0; i < maxB; i++) {
      const lb = local.batches[i];
      const eb = engine.batches[i];
      if (!lb || !eb) continue;
      const ls = snapshotSummary(engLocal.processBatch(lb));
      const es = snapshotSummary(engEngine.processBatch(eb));
      const num = (field: 'workload' | 'system' | 'idle'): void => {
        const delta = Math.abs(ls[field] - es[field]);
        if (delta > 1e-9) { snapDiffs++; snapRows.push([String(i + 1), field, String(ls[field]), String(es[field]), String(delta)]); }
      };
      num('workload'); num('system'); num('idle');
      if (JSON.stringify(ls.sliceNamesScopes) !== JSON.stringify(es.sliceNamesScopes)) { snapDiffs++; snapRows.push([String(i + 1), 'slice_names_scopes', JSON.stringify(ls.sliceNamesScopes), JSON.stringify(es.sliceNamesScopes), '']); }
      if (JSON.stringify(ls.processKeys) !== JSON.stringify(es.processKeys)) { snapDiffs++; snapRows.push([String(i + 1), 'process_key_set', JSON.stringify(ls.processKeys), JSON.stringify(es.processKeys), '']); }
      if (JSON.stringify(ls.cgroupIds) !== JSON.stringify(es.cgroupIds)) { snapDiffs++; snapRows.push([String(i + 1), 'cgroup_id_values', JSON.stringify(ls.cgroupIds), JSON.stringify(es.cgroupIds), '']); }
    }
    console.log(`\n=== Engine snapshot comparison (${snapDiffs} diff(s)) ===`);
    const widths = [0, 1, 2, 3, 4].map(i => Math.min(80, Math.max(...snapRows.map(r => (r[i] ?? '').length))));
    for (const r of snapRows) console.log('  ' + r.map((c, i) => (c ?? '').padEnd(widths[i]).slice(0, widths[i])).join(' | '));
    if (snapDiffs > 0) allDiffs.push({ path: 'snapshots', local: 'see table', engine: 'see table' });
  } else {
    console.log('\n=== Engine snapshot comparison ===');
    console.log('  SKIPPED: engine adapter did not produce host_profile');
    allDiffs.push({ path: 'engine.host', local: 'present', engine: 'null' });
  }

  console.log(`\nTOTAL DIFFS: ${allDiffs.length}`);
  if (allDiffs.length > 0) {
    console.log('GATE FAILED: parity differences exist. STOP (do not proceed to STEP 2).');
    process.exit(1);
  }
  console.log('GATE PASSED: identical output.');
})();
