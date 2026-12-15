import * as fs from 'fs';
import * as path from 'path';
import * as protobuf from 'protobufjs';

export const SCHEMA_VERSION = '1.0' as const;

export function resolveReplayExtensionRoot(): string {
  // Works from both TS source (src/replay -> ../.. = root) and compiled output
  // (out/src/replay -> ../../.. = root). Avoid process.cwd().
  const candidate2 = path.resolve(__dirname, '..', '..');
  if (fs.existsSync(path.join(candidate2, 'proto', 'varangian.proto'))) return candidate2;
  const candidate3 = path.resolve(__dirname, '..', '..', '..');
  if (fs.existsSync(path.join(candidate3, 'proto', 'varangian.proto'))) return candidate3;
  return candidate2;
}

export interface RawStorageMount {
  device: string;
  mount_point: string;
  fs_type: string;
  storage_class: string;
  dev_major?: number;
  dev_minor?: number;
}

export interface RawHostProfile {
  hostname?: string;
  cpu_cores?: number;
  total_ram_gb?: number;
  btf_available?: boolean;
  discovery_mode?: string;
  instance_id?: string;
  instance_type?: string;
  region?: string;
  availability_zone?: string;
  storage_mounts?: RawStorageMount[];
  warnings?: string[];
  kernel_release?: string;
  daemon_version?: string;
  active_backend?: string;
  remediation_enabled?: boolean;
  remediation_slice?: string;
}

export interface RawSystemOverview {
  total_cpu_percent?: number;
  used_ram_gb?: number;
  total_ram_gb?: number;
  ram_used_percent?: number;
  load_avg_1m?: number;
  load_avg_5m?: number;
}

export interface RawCgroupMetric {
  cgroup: string;
  process_count: number;
  total_cpu_percent: number;
  total_rss_mb: number;
}

export interface RawProcessMetric {
  pid: number;
  start_time_ticks: string | number;
  name: string;
  cpu_percent: number;
  rss_mb: number;
  cgroup: string;
}

export interface RawTelemetrySnapshot {
  timestamp_unix_ms: string | number;
  interval_ms: string | number;
  system_overview?: RawSystemOverview;
  cgroup_summaries?: RawCgroupMetric[];
  active_processes?: RawProcessMetric[];
  warnings?: string[];
  collector_backend?: string;
}

export interface RawStreamNotice {
  event?: string;
  dropped_frames?: string | number;
}

export interface RawServerMessage {
  protocol_version?: string;
  host_profile?: RawHostProfile;
  telemetry?: RawTelemetrySnapshot;
  stream_notice?: RawStreamNotice;
  command_response?: Record<string, unknown>;
  daemon_status?: Record<string, unknown>;
  workload_list?: Record<string, unknown>;
  watch_filter_status?: Record<string, unknown>;
  passive_policy_list?: Record<string, unknown>;
  remediation_event?: Record<string, unknown>;
  session_config_status?: Record<string, unknown>;
}

export interface DecodedReplay {
  profile: RawHostProfile;
  telemetry: RawTelemetrySnapshot[];
  droppedFrames: number;
}

const DEFAULT_PROTO_PATH = path.join(resolveReplayExtensionRoot(), 'proto', 'varangian.proto');

let serverMessageTypePromise: Promise<protobuf.Type> | undefined;

async function getServerMessageType(protoPath = DEFAULT_PROTO_PATH): Promise<protobuf.Type> {
  if (!serverMessageTypePromise) {
    serverMessageTypePromise = (async () => {
      const root = new protobuf.Root();
      await root.load(protoPath, { keepCase: true });
      root.resolveAll();
      return root.lookupType('varangian.v1.ServerMessage');
    })();
  }
  return serverMessageTypePromise;
}

export function resetProtoDecoderForTests(): void {
  serverMessageTypePromise = undefined;
}

export function decodeLengthPrefixedFrames(buf: Buffer): Buffer[] {
  const frames: Buffer[] = [];
  let off = 0;
  while (off < buf.length) {
    if (off + 4 > buf.length) {
      throw new Error(`Truncated frame header at offset ${off} (have ${buf.length - off} bytes)`);
    }
    const len = buf.readUInt32BE(off);
    off += 4;
    if (len === 0) throw new Error(`Zero-length frame at offset ${off - 4}`);
    if (off + len > buf.length) {
      throw new Error(`Truncated frame payload at offset ${off - 4}: declared ${len}, available ${buf.length - off}`);
    }
    frames.push(Buffer.from(buf.subarray(off, off + len)));
    off += len;
  }
  return frames;
}

export async function decodeReplayBuffer(
  buf: Buffer,
  options: { protoPath?: string } = {}
): Promise<DecodedReplay> {
  const ServerMessage = await getServerMessageType(options.protoPath);
  const frames = decodeLengthPrefixedFrames(buf);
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

export async function decodeReplayFile(
  fixturePath: string,
  options: { protoPath?: string } = {}
): Promise<DecodedReplay> {
  const buf = fs.readFileSync(fixturePath);
  return decodeReplayBuffer(buf, options);
}

export function toSafeNumber(value: string | number | undefined, field: string): number {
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

export function toDecimalString(value: string | number | undefined, field: string): string {
  if (typeof value === 'string') {
    if (!/^-?\d+$/.test(value)) throw new Error(`Expected integer string for ${field}, got ${value}`);
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      throw new Error(`Expected integer number for ${field}`);
    }
    // Only safe when integer and within safe range; callers should prefer string from decoder.
    return String(value);
  }
  throw new Error(`Missing integer value for ${field}`);
}
