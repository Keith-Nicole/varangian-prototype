import * as fs from 'fs';
import * as path from 'path';
import { EventEmitter } from 'events';
import { CostEngine, PricingStore } from 'varangian-cost-engine';
import type { CostSnapshot as EngineCostSnapshot, HostBanner as EngineHostBanner } from 'varangian-cost-engine';
import { decodeReplayFile, resolveReplayExtensionRoot } from './protoDecode';
import { toBatchInput, toHostInput, snapshotTimestampMs } from './protoAdapter';
import { toContractCostSnapshot, toContractHostBanner } from './contractCheck';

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

export class ReplaySource extends EventEmitter {
  private readonly fixturePath: string;
  private readonly protoPath?: string;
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
    this.protoPath = options.protoPath;
    this.loop = options.loop ?? true;
    this.realtime = options.realtime ?? true;
  }

  async connect(): Promise<void> {
    this.disconnect();
    this.open = true;
    const decoded = await decodeReplayFile(this.fixturePath, { protoPath: this.protoPath });
    if (decoded.telemetry.length === 0) {
      throw new Error('Replay fixture contained no TelemetrySnapshot messages');
    }

    const firstTs = snapshotTimestampMs(decoded.telemetry[0]);
    const host = toHostInput(decoded.profile, firstTs);
    const store = PricingStore.fromDefaultFile();
    const engine = new CostEngine(store, host); // no workload_slice_prefix override (engine default)
    const engineBanner: EngineHostBanner = engine.buildHostBanner();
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
