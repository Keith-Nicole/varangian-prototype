import * as fs from 'fs';
import * as path from 'path';
import { EventEmitter } from 'events';
import { CostEngine, PricingStore, ProtoAdapter } from 'varangian-cost-engine/dist/src/engine/index.js';
import type {
  BatchInput,
  CostSnapshot as EngineCostSnapshot,
  HostBanner as EngineHostBanner,
  HostInput,
} from 'varangian-cost-engine/dist/src/engine/index.js';
import { MISSING_FROM_ENGINE, toContractCostSnapshot, toContractHostBanner } from './contractCheck';
import { cgroupIdFromPath } from './cgroupId';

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
  protoPath?: string; // kept for API compat; engine ProtoAdapter uses bundled descriptor
  loop?: boolean;
  /** Pace emission; defaults to snapshot interval_ms. */
  realtime?: boolean;
}

// Demo/replay host override: the sample fixture lacks nat/public-ipv4 identity fields;
// nat_routed=true preserves the previous local replay assumption for parity.
const DEMO_HOST_OVERRIDES: { nat_routed: boolean } = { nat_routed: true };

export function resolveReplayExtensionRoot(): string {
  // Works from both TS source (src/replay -> ../.. = root) and compiled output
  // (out/src/replay -> ../../.. = root). Avoid process.cwd().
  const candidate2 = path.resolve(__dirname, '..', '..');
  if (fs.existsSync(path.join(candidate2, 'proto', 'varangian.proto'))) return candidate2;
  const candidate3 = path.resolve(__dirname, '..', '..', '..');
  if (fs.existsSync(path.join(candidate3, 'proto', 'varangian.proto'))) return candidate3;
  return candidate2;
}

function firstTelemetryTimestampMs(batches: BatchInput[]): number {
  if (batches.length === 0) {
    throw new Error('Replay fixture contained no TelemetrySnapshot messages');
  }
  return batches[0].timestamp_ms;
}

function withHostTimestamp(host: HostInput, timestampMs: number): HostInput {
  // Copy; do not mutate the adapter-produced host object.
  return { ...host, timestamp_ms: timestampMs };
}

function withCgroupIds(batch: BatchInput): BatchInput {
  // Copy batch/process objects; only fill missing cgroup_id (engine default "").
  // TEMPORARY: remove when the engine adapter or daemon supplies cgroup_id.
  return {
    ...batch,
    processes: batch.processes.map((p) => {
      if (p.cgroup_id !== '') {
        return p;
      }
      return { ...p, cgroup_id: cgroupIdFromPath(p.cgroup_path) };
    }),
  };
}

function decodeReplayBuffer(buf: Buffer): { host: HostInput; batches: BatchInput[] } {
  const adapter = new ProtoAdapter({ hostOverrides: DEMO_HOST_OVERRIDES });
  const messages = adapter.pushChunk(buf);

  let host: HostInput | null = null;
  const batches: BatchInput[] = [];
  for (const msg of messages) {
    if (msg.kind === 'host_profile') {
      host = msg.host;
    } else if (msg.kind === 'telemetry') {
      batches.push(msg.batch);
    }
    // stream_notice / other messages: no-op for replay (dropped_frames already carried in batch by engine)
  }

  if (!host) {
    throw new Error('Replay fixture missing HostProfile message');
  }
  if (batches.length === 0) {
    throw new Error('Replay fixture contained no TelemetrySnapshot messages');
  }

  const ts = firstTelemetryTimestampMs(batches);
  const normalizedHost = withHostTimestamp(host, ts);
  const normalizedBatches = batches.map((b) => withCgroupIds(b));
  return { host: normalizedHost, batches: normalizedBatches };
}

export class ReplaySource extends EventEmitter {
  private readonly fixturePath: string;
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
    // protoPath retained in options for API compat (not used; engine adapter has bundled descriptor).
    void options.protoPath;
    this.loop = options.loop ?? true;
    this.realtime = options.realtime ?? true;
  }

  async connect(): Promise<void> {
    this.disconnect();
    this.open = true;

    // Read raw bytes and decode via the engine ProtoAdapter.
    const rawBytes = fs.readFileSync(this.fixturePath);
    const decoded = decodeReplayBuffer(rawBytes);

    const store = PricingStore.fromDefaultFile();
    const engine = new CostEngine(store, decoded.host); // no workload_slice_prefix override (engine default)
    const engineBanner: EngineHostBanner = engine.buildHostBanner();

    // Contract check/mapping is applied to every emitted message.
    this.banner = toContractHostBanner(engineBanner);

    this.snapshots = decoded.batches.map((batch) => {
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
