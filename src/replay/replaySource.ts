import * as fs from 'fs';
import * as path from 'path';
import { EventEmitter } from 'events';
import * as protobuf from 'protobufjs';
import { CostEngine, FrameDecoder, PricingStore } from 'varangian-cost-engine/dist/src/engine/index.js';

// Canonical engine frame decoder (Option A): wrap engine FrameDecoder to expose pushChunk(...)
// as requested, while keeping all framing/deframing in the engine.
class ProtoAdapter {
  private readonly decoder: FrameDecoder;
  constructor() {
    this.decoder = new FrameDecoder();
  }
  pushChunk(chunk: Uint8Array): Buffer[] {
    return this.decoder.push(chunk);
  }
}
import type {
  BatchInput,
  CostSnapshot as EngineCostSnapshot,
  HostBanner as EngineHostBanner,
  HostInput,
  MountInput,
  ProcessTelemetryInput,
} from 'varangian-cost-engine/dist/src/engine/index.js';
import { MISSING_FROM_ENGINE, toContractCostSnapshot, toContractHostBanner } from './contractCheck';

export interface ReplaySnapshotMessage {
  type: 'replay_snapshot';
  host_banner: HostBanner;
  cost_snapshot: CostSnapshot;
}

export interface ReplayHostBannerMessage {
  type: 'host_banner';
  host_banner: HostBanner;
}

export type ReplayMessage = ReplayHostBannerMessage | ReplaySnapshotMessage;

export interface ReplaySourceOptions {
  fixturePath?: string;
  protoPath?: string;
  loop?: boolean;
  /** Pace emission; defaults to snapshot interval_ms. */
  realtime?: boolean;
}

interface RawStorageMount {
  device?: string;
  mount_point?: string;
  fs_type?: string;
  storage_class?: string;
  dev_major?: number;
  dev_minor?: number;
}

interface RawHostProfile {
  hostname?: string;
  cpu_cores?: number;
  total_ram_gb?: number;
  discovery_mode?: string;
  instance_id?: string;
  instance_type?: string;
  region?: string;
  availability_zone?: string;
  storage_mounts?: RawStorageMount[];
  kernel_release?: string;
  daemon_version?: string;
}

interface RawSystemOverview {
  total_cpu_percent?: number;
  used_ram_gb?: number;
  total_ram_gb?: number;
  load_avg_1m?: number;
  load_avg_5m?: number;
}

interface RawProcessMetric {
  pid?: number;
  start_time_ticks?: string | number;
  name?: string;
  cpu_percent?: number;
  rss_mb?: number;
  cgroup?: string;
}

interface RawTelemetrySnapshot {
  timestamp_unix_ms?: string | number;
  interval_ms?: string | number;
  system_overview?: RawSystemOverview;
  active_processes?: RawProcessMetric[];
}

interface RawStreamNotice {
  event?: string;
  dropped_frames?: string | number;
}

interface RawServerMessage {
  protocol_version?: string;
  host_profile?: RawHostProfile;
  telemetry?: RawTelemetrySnapshot;
  stream_notice?: RawStreamNotice;
}

interface DecodedReplay {
  profile: RawHostProfile;
  telemetry: RawTelemetrySnapshot[];
  droppedFrames: number;
}

const SCHEMA_VERSION = '1.0' as const;
const BYTES_PER_GIB = 1024 ** 3;
const BYTES_PER_MIB = 1024 ** 2;
const NS_PER_MS = 1_000_000;

const S_MAGIC_BY_FS: Record<string, string> = {
  ext4: '0xef53',
  nfs4: '0x6969',
  vfat: '0x4d44',
};

export function resolveReplayExtensionRoot(): string {
  // Works from both TS source (src/replay -> ../.. = root) and compiled output
  // (out/src/replay -> ../../.. = root). Avoid process.cwd().
  const candidate2 = path.resolve(__dirname, '..', '..');
  if (fs.existsSync(path.join(candidate2, 'proto', 'varangian.proto'))) return candidate2;
  const candidate3 = path.resolve(__dirname, '..', '..', '..');
  if (fs.existsSync(path.join(candidate3, 'proto', 'varangian.proto'))) return candidate3;
  return candidate2;
}

function asDiscoveryMode(mode: string | undefined): HostInput['discovery_mode'] {
  if (mode === 'aws-imdsv2') return 'imdsv2';
  if (mode === 'local-fallback' || mode === 'disabled' || mode === 'placeholder' || mode === 'imdsv2') {
    return mode;
  }
  return 'placeholder';
}

function fnv1a64Decimal(input: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < input.length; i++) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return hash.toString(10);
}

function toSafeNumber(value: string | number | undefined, field: string): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Invalid number for ${field}`);
    return value;
  }
  if (typeof value === 'string') {
    if (value.trim() === '') throw new Error(`Empty numeric string for ${field}`);
    const n = Number(value);
    if (!Number.isFinite(n)) throw new Error(`Invalid numeric string for ${field}: ${value}`);
    return n;
  }
  throw new Error(`Missing numeric value for ${field}`);
}

function toHostInput(profile: RawHostProfile, timestampMs: number): HostInput {
  const totalRamGb = profile.total_ram_gb ?? 0;
  const mounts: MountInput[] = (profile.storage_mounts ?? []).map((m) => {
    const fsType = m.fs_type ?? '';
    const storageClass = (m.storage_class ?? '').toLowerCase();
    const sMagic = S_MAGIC_BY_FS[fsType] ?? '0x0';
    return {
      dev_id: `${m.dev_major ?? 0}:${m.dev_minor ?? 0}`,
      mount_point: m.mount_point ?? '',
      fs_type: fsType,
      s_magic: sMagic,
      aws_service: storageClass === 'nfs' ? 'AmazonEFS' : 'AmazonEBS',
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

function toProcessInput(proc: RawProcessMetric, intervalMs: number): ProcessTelemetryInput {
  const cgroupPath = proc.cgroup ?? '/';
  const cpuPercent = proc.cpu_percent ?? 0;
  const rssMb = proc.rss_mb ?? 0;
  const cpuDeltaNs = (cpuPercent / 100) * intervalMs * NS_PER_MS;
  return {
    tgid: proc.pid ?? 0,
    start_time_ticks: toSafeNumber(proc.start_time_ticks, 'process.start_time_ticks'),
    comm: proc.name ?? '',
    cgroup_id: fnv1a64Decimal(cgroupPath),
    cgroup_path: cgroupPath,
    cpu_delta_ns: cpuDeltaNs,
    rss_bytes: Math.round(rssMb * BYTES_PER_MIB),
    storage_io: [],
    network_flows: [],
  };
}

function toBatchInput(snapshot: RawTelemetrySnapshot, seq: number, droppedFrames = 0): BatchInput {
  const intervalMs = toSafeNumber(snapshot.interval_ms, 'telemetry.interval_ms');
  const so = snapshot.system_overview ?? {};
  const totalRamGb = so.total_ram_gb ?? 0;
  const usedRamGb = so.used_ram_gb ?? 0;
  const processes = (snapshot.active_processes ?? []).map((p) => toProcessInput(p, intervalMs));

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
      mem_used_bytes: Math.round(usedRamGb * BYTES_PER_GIB),
      mem_total_bytes: Math.round(totalRamGb * BYTES_PER_GIB),
      load_avg_1m: so.load_avg_1m ?? 0,
      load_avg_5m: so.load_avg_5m ?? 0,
    },
    processes,
  };
}

function snapshotTimestampMs(snapshot: RawTelemetrySnapshot): number {
  return toSafeNumber(snapshot.timestamp_unix_ms, 'telemetry.timestamp_unix_ms');
}

async function loadServerMessageType(protoPath: string): Promise<protobuf.Type> {
  const root = new protobuf.Root();
  await root.load(protoPath, { keepCase: true });
  root.resolveAll();
  return root.lookupType('varangian.v1.ServerMessage');
}

/**
 * Canonical decode path (Option A): raw bytes -> engine FrameDecoder (pushChunk/framing)
 * -> Protobuf ServerMessage decode -> HostInput/BatchInput -> CostEngine.
 */
async function decodeReplayBuffer(buf: Buffer, protoPath: string): Promise<DecodedReplay> {
  const ServerMessage = await loadServerMessageType(protoPath);

  // Feed raw bytes directly into the canonical engine decoder (ProtoAdapter.pushChunk).
  const protoAdapter = new ProtoAdapter();
  const frames = protoAdapter.pushChunk(buf);

  const messages: RawServerMessage[] = frames.map((frame) => {
    const msg = ServerMessage.decode(frame);
    return ServerMessage.toObject(msg, {
      longs: String,
      defaults: true,
      arrays: true,
      objects: true,
    }) as RawServerMessage;
  });

  const profileMsg = messages.find((m) => m.host_profile);
  if (!profileMsg?.host_profile) {
    throw new Error('Replay fixture missing HostProfile message');
  }

  let droppedFrames = 0;
  for (const m of messages) {
    if (m.stream_notice && m.stream_notice.dropped_frames != null) {
      droppedFrames += toSafeNumber(m.stream_notice.dropped_frames, 'stream_notice.dropped_frames');
    }
  }

  const telemetry = messages
    .map((m) => m.telemetry)
    .filter((t): t is RawTelemetrySnapshot => !!t);

  return { profile: profileMsg.host_profile, telemetry, droppedFrames };
}

export class ReplaySource extends EventEmitter {
  private readonly fixturePath: string;
  private readonly protoPath: string;
  private readonly loop: boolean;
  private readonly realtime: boolean;
  private timer: NodeJS.Timeout | null = null;
  private open = false;
  private index = 0;
  private snapshots: CostSnapshot[] = [];
  private banner: HostBanner | null = null;

  constructor(options: ReplaySourceOptions = {}) {
    super();
    const root = resolveReplayExtensionRoot();
    this.fixturePath = options.fixturePath ?? path.join(root, 'fixtures', 'replay', 'varangian_sample_v1.bin');
    this.protoPath = options.protoPath ?? path.join(root, 'proto', 'varangian.proto');
    this.loop = options.loop ?? true;
    this.realtime = options.realtime ?? true;
  }

  async connect(): Promise<void> {
    this.disconnect();
    this.open = true;

    // Read raw bytes (no local protoDecode module); resolve works from compiled out/.
    const rawBytes = fs.readFileSync(this.fixturePath);
    const decoded = await decodeReplayBuffer(rawBytes, this.protoPath);
    if (decoded.telemetry.length === 0) {
      throw new Error('Replay fixture contained no TelemetrySnapshot messages');
    }

    const firstTs = snapshotTimestampMs(decoded.telemetry[0]);
    const host = toHostInput(decoded.profile, firstTs);
    const store = PricingStore.fromDefaultFile();
    const engine = new CostEngine(store, host); // no workload_slice_prefix override (engine default)
    const engineBanner: EngineHostBanner = engine.buildHostBanner();

    // Contract check/mapping is applied to every emitted message.
    this.banner = toContractHostBanner(engineBanner);

    this.snapshots = decoded.telemetry.map((t, i) => {
      const batch = toBatchInput(t, i + 1, i === 0 ? decoded.droppedFrames : 0);
      const snap: EngineCostSnapshot = engine.processBatch(batch);
      return toContractCostSnapshot(snap);
    });
    this.index = 0;

    this.emit('message', { type: 'host_banner', host_banner: this.banner } satisfies ReplayHostBannerMessage);
    this.scheduleNext(0);
  }

  private scheduleNext(delayMs: number): void {
    if (!this.open) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.open || !this.banner) return;
      if (this.index >= this.snapshots.length) {
        if (!this.loop) {
          this.emit('end');
          return;
        }
        this.index = 0;
      }
      const snapshot = this.snapshots[this.index++];
      this.emit('message', { type: 'replay_snapshot', host_banner: this.banner, cost_snapshot: snapshot } satisfies ReplaySnapshotMessage);
      const nextDelay = this.realtime ? Math.max(0, snapshot.interval_ms) : 0;
      this.scheduleNext(nextDelay);
    }, delayMs);
  }

  disconnect(): void {
    this.open = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  getHostBanner(): HostBanner | null {
    return this.banner;
  }

  getSnapshots(): CostSnapshot[] {
    return [...this.snapshots];
  }
}

/**
 * Clean summary of engine-vs-contract gaps (for sharing with Cost Engine owner).
 * Derived from contractCheck.ts so there is one source of truth.
 */
export function getMissingFromEngineSummary(): string {
  const lines = ['MISSING_FROM_ENGINE (replay/engine -> contract gaps):'];
  for (const field of MISSING_FROM_ENGINE) {
    lines.push(`- ${field}`);
  }
  return lines.join('\n');
}
