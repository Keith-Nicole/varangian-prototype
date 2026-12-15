import type { BatchInput, HostInput, MountInput, ProcessTelemetryInput } from 'varangian-cost-engine';
import { SCHEMA_VERSION, toDecimalString, toSafeNumber } from './protoDecode';
import type { RawHostProfile, RawProcessMetric, RawTelemetrySnapshot } from './protoDecode';

/**
 * Unit/field assumptions (flagged, unconfirmed):
 * - CPU_PERCENT_IS_PER_CORE: cpu_percent is "percent of one core" (0-100 = one core). cpu_delta_ns = cpu_percent/100 * interval_ms * 1e6.
 * - RSS_MB_IS_MEBIBYTES: rss_mb treated as MiB (1024^2 bytes), matching common /proc-based reporters.
 * - RAM_GB_IS_GIBIBYTES: total/used ram_gb treated as GiB (1024^3 bytes) for host bytes.
 * - MISSING_NETWORK_STORAGE_IO: daemon sample has no per-process storage/network deltas; emitted as empty arrays.
 * - NO_WORKLOAD_PREFIX_OVERRIDE: workload_slice_prefix is intentionally not set; engine default classifies docker-/containerd/kubepods as workload.
 * - AMI_OS_DEFAULT_LINUX: daemon profile does not carry ami_os; default "linux".
 * - INSTANCE_LIFECYCLE_DEFAULT_ON_DEMAND: default "on-demand".
 * - PUBLIC_IPV4_DEFAULT_FALSE / NAT_ROUTED_DEFAULT_TRUE: network topology defaults.
 */
export const CPU_PERCENT_IS_PER_CORE = 'cpu_percent treated as % of one core (unconfirmed)' as const;
export const RSS_MB_IS_MEBIBYTES = 'rss_mb treated as MiB (unconfirmed)' as const;
export const RAM_GB_IS_GIBIBYTES = 'ram_gb treated as GiB (unconfirmed)' as const;
export const MISSING_NETWORK_STORAGE_IO = 'per-process storage_io/network_flows absent in replay sample; empty arrays' as const;
export const NO_WORKLOAD_PREFIX_OVERRIDE = 'workload_slice_prefix not set; engine default used' as const;

export const BYTES_PER_GIB = 1024 ** 3;
export const BYTES_PER_MIB = 1024 ** 2;
export const NS_PER_MS = 1_000_000;

const S_MAGIC_BY_FS: Record<string, string> = {
  ext4: '0xef53',
  nfs4: '0x6969',
  vfat: '0x4d44',
};

function asDiscoveryMode(mode: string | undefined): HostInput['discovery_mode'] {
  if (mode === 'aws-imdsv2') return 'imdsv2';
  if (mode === 'local-fallback' || mode === 'disabled' || mode === 'placeholder' || mode === 'imdsv2') {
    return mode;
  }
  // Conservative fallback for unknown values.
  return 'placeholder';
}

export function fnv1a64Decimal(input: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < input.length; i++) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return hash.toString(10);
}

export function toHostInput(profile: RawHostProfile, timestampMs: number): HostInput {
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
    ami_os: 'linux', // assumption: daemon profile has no ami_os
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

export function toBatchInput(
  snapshot: RawTelemetrySnapshot,
  seq: number,
  droppedFrames = 0
): BatchInput {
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

export function snapshotTimestampMs(snapshot: RawTelemetrySnapshot): number {
  return toSafeNumber(snapshot.timestamp_unix_ms, 'telemetry.timestamp_unix_ms');
}

export function normalizeIntervalMs(snapshot: RawTelemetrySnapshot): number {
  const ms = toSafeNumber(snapshot.interval_ms, 'telemetry.interval_ms');
  // Tolerate 1999/2000 jitter by passing through; callers may round for pacing.
  return ms;
}

export function telemetryIdentity(snapshot: RawTelemetrySnapshot): string {
  // Useful for debugging; keeps start_time_ticks as exact string.
  const procs = (snapshot.active_processes ?? []).map((p) => {
    return `${p.pid}:${toDecimalString(p.start_time_ticks, 'process.start_time_ticks')}:${p.name}`;
  });
  return procs.join('|');
}
