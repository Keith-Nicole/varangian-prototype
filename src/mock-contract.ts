// Mock contract adapter (v1.0). This is the ONLY place that maps the prototype
// estimator's legacy field names onto docs/FRONTEND-OUTPUT-CONTRACT.md.
// Delete this file once the real Extension Host engine ships.
import type {
  Anomaly,
  EstimateRec,
  HostProfile,
  HostRate,
  PriceRates,
  SliceAggregate,
  Summary,
  TelemetryBatch,
  TelemetryProcess
} from './estimator';

// `config.ts` uses `export =`, so the module's type is the config object itself.
type AppConfig = typeof import('./config');

const GIB = 2 ** 30;
const SCHEMA_VERSION = '1.0';
const PRICE_SNAPSHOT_DATE = '2026-12-10';

const FREE_EGRESS_TIER_NOTE: Warning = {
  code: 'FREE_EGRESS_TIER_NOTE',
  severity: 'info',
  message: 'Marginal egress rates shown; AWS 100 GB/month account-wide free tier is not subtracted per host.'
};

const CAT_FIELDS: (keyof CategoryTotals)[] = [
  'compute_usd_hr', 'memory_usd_hr', 'storage_usd_hr', 'network_usd_hr'
];
const CAT_KEY_BY_FIELD: Record<keyof CategoryTotals, CatKey> = {
  compute_usd_hr: 'compute',
  memory_usd_hr: 'memory',
  storage_usd_hr: 'storage',
  network_usd_hr: 'network'
};

// Stable per-PID start-time synthesis. A PID reuse with a new identity
// (comm / slice / cgroup) gets a new start_time_ticks, so process_key stays unique.
const procRegistry = new Map<number, { sig: string; ticks: number }>();
let nextStartTicks = 900000;

// Mock-only short-lived process, advanced once per telemetry seq.
const ephemeral: { lastSeq: number | null; tick: number; entry: ProcessRow | null } = {
  lastSeq: null,
  tick: 0,
  entry: null
};

export interface ProcessIdentity {
  pid?: number;
  tgid?: number | null;
  comm?: string;
  slice?: string;
  cgroup_id?: unknown;
  start_time_ticks?: number | null;
}

export interface ProcessKey {
  tgid: number;
  start: number;
  key: string;
}

export interface RemediationEventInput {
  id?: string | number | null;
  target_cgroup_path?: string;
  target?: string;
  target_tgid?: number | null;
  action?: RemediationAction;
  status?: RemediationStatus;
  kernel_file?: string | null;
  applied_value?: string | null;
  latency_ms?: number | null;
  rejection_reason?: string | null;
  timeout_ms?: number | null;
}

export interface ContractState {
  connected?: boolean;
  connState?: ConnectionState;
  isMock?: boolean;
  dataSource?: 'mock' | 'replay';
  missingFromEngine?: readonly string[];
  profile?: HostProfile | null;
  rate?: HostRate | null;
  rates?: PriceRates | null;
  batch?: TelemetryBatch | null;
  recs?: EstimateRec[];
  summary?: Summary | null;
  history?: HistoryPoint[];
  log?: LogEntry[];
  audit?: RemediationEvent[];
  bad?: number;
  droppedFrames?: number;
  seqGaps?: number;
  retryInMs?: number | null;
  host_banner?: HostBanner | null;
  contract_snapshot?: CostSnapshot | null;
  overrides?: Record<string, SliceOverride>;
}

export interface ViewPayloads {
  sidebar: () => ViewUpdate;
  panel: () => ViewUpdate;
  dashboard: () => ViewUpdate;
}

function n(v: unknown): number { return Number(v) || 0; }

export function stringId(v: unknown, fallback?: unknown): string {
  if (v === undefined || v === null || v === '') return fallback ? String(fallback) : '';
  if (typeof v === 'bigint') return v.toString();
  return String(v);
}

function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function isSystemScope(slice: unknown): boolean {
  const s = String(slice || '').toLowerCase();
  const base = s.split('/').pop();
  if (base === 'root' || base === 'varangian.service') return true;
  return /(^|[\/.])(sshd?|ssh|systemd)([.\/-]|$)/.test(s);
}

export function isRemediable(slice: unknown, cfg?: AppConfig): boolean {
  const base = String(slice || '').split('/').pop();
  const protectedSlices = (cfg && cfg.protectedSlices) || ['root', 'ssh.service', 'sshd.service', 'varangian.service'];
  return !protectedSlices.includes(base || '');
}

function scopeOf(slice: unknown): Scope {
  return isSystemScope(slice) ? 'system' : 'workload';
}

export function processKeyFor(p: ProcessIdentity): ProcessKey {
  const tgid = Math.trunc(n(p.tgid != null ? p.tgid : p.pid));
  const sig = [p.comm, p.slice, stringId(p.cgroup_id)].join('|');
  const prev = procRegistry.get(tgid);
  let start: number;
  if (p.start_time_ticks != null) {
    start = Math.trunc(n(p.start_time_ticks));
  } else if (prev && prev.sig === sig) {
    start = prev.ticks;
  } else {
    nextStartTicks += 7919;
    start = nextStartTicks;
  }
  procRegistry.set(tgid, { sig, ticks: start });
  return { tgid, start, key: `${tgid}:${start}` };
}

function roundRate(v: unknown): number { return Math.round(n(v) * 1e8) / 1e8; }

export function buildHostBanner(
  profileMsg: HostProfile | null | undefined,
  rate: HostRate | null | undefined,
  rates: PriceRates | null | undefined,
  cfg: AppConfig
): HostBanner {
  const inst: Partial<HostProfile['instance']> = (profileMsg && profileMsg.instance) || profileMsg || {};
  const vcpu = n(rate && rate.vcpu) || 1;
  const gib = n(rate && rate.gib) || 1;
  const hourly = n(rate && rate.usdHr);
  const hours = (cfg && cfg.hoursPerMonth) || 730;
  const volumeGiB = (cfg && cfg.volumeGiB) || 100;
  const ebsGbMonth = rates ? n(rates.ebsHr) * hours / volumeGiB : 0;

  return {
    schema_version: SCHEMA_VERSION,
    daemon_version: 'mock-0.2.0',
    discovery_mode: 'placeholder',
    hostname: 'varangian-host',
    instance_id: 'i-0varangianmock0001',
    instance_type: inst.type || 'unknown',
    region: inst.region || 'unknown',
    availability_zone: inst.az || 'unknown',
    ami_os: 'linux',
    instance_life_cycle: 'on-demand',
    vcpu_count: vcpu,
    total_mem_gib: gib,
    public_ipv4_present: false,
    nat_routed: true,
    source_label: 'Mock',
    is_placeholder: true,
    pricing_meta: {
      pricing_basis: 'On-Demand List Equivalent',
      esr_discount_pct: 0.0,
      os_billing_mode: 'linux_60s_floor',
      instance_hourly_rate_usd: hourly,
      r_vcpu_usd_hr: roundRate(0.9 * hourly / vcpu),
      r_mem_gib_usd_hr: roundRate(0.1 * hourly / gib),
      price_snapshot_date: PRICE_SNAPSHOT_DATE,
      price_snapshot_region: inst.region || 'unknown',
      source_label: 'Mock',
      is_placeholder: true,
      io2_provisioned_gib: 0,
      unit_rates: {
        ebs_gp3_gb_month: roundRate(ebsGbMonth),
        ebs_io2_gb_month: roundRate(ebsGbMonth * 1.5625),
        efs_standard_gb_month: 0.3,
        cross_az_gb: roundRate(rates && rates.crossAzGb),
        privatelink_gb: 0.01,
        public_egress_gb: roundRate(rates && rates.egressGb),
        nat_processing_gb: 0.045,
        nat_uptime_hr: 0.045,
        public_ipv4_hr: 0.005,
        s3_put_per_1k: 0.005,
        s3_get_per_1k: 0.0004
      }
    }
  };
}

function synthesizeWarnings(hostBanner: HostBanner | null, S: ContractState): Warning[] {
  const out: Warning[] = [{ ...FREE_EGRESS_TIER_NOTE }];
  if (!hostBanner || hostBanner.discovery_mode !== 'imdsv2') {
    out.push({
      code: 'PLACEHOLDER_IDENTITY',
      severity: 'warn',
      message: `Host identity is a placeholder (discovery_mode: ${hostBanner ? hostBanner.discovery_mode : 'unknown'}). Instance metadata, region and rates are mock values.`
    });
  }
  const type = String(hostBanner && hostBanner.instance_type || '');
  if (/^t[234]/i.test(type)) {
    out.push({
      code: 'T_SERIES_UNLIMITED',
      severity: 'warn',
      message: 'Burstable T-series instance may run in Unlimited mode; CPU credit surplus is billed separately and is not included here.'
    });
  }
  if (/^(p[2345]|g[3-6]|inf|trn)/i.test(type)) {
    out.push({
      code: 'GPU_SCAD_9_9_1',
      severity: 'warn',
      message: 'GPU instance uses the 9:9:1 split-cost allocation; vCPU and memory attribution is approximate.'
    });
  }
  const rates = hostBanner && hostBanner.pricing_meta && hostBanner.pricing_meta.unit_rates;
  const io2Used = ((S.batch && S.batch.processes) || []).some(p =>
    (p.disk || []).some(d => /io2/i.test(String(d.volume_type || d.volumeType || d.service || ''))));
  if (hostBanner && hostBanner.pricing_meta && (n(hostBanner.pricing_meta.io2_provisioned_gib) > 0 || io2Used) && rates && rates.ebs_io2_gb_month != null) {
    out.push({
      code: 'EBS_IO2_BLOAT_1000_1',
      severity: 'warn',
      message: 'io2 volumes are costed at the forced 1,000:1 IOPS:GB ratio; over-provisioned IOPS inflates storage spend.'
    });
  }
  const anomalies = (S.summary && S.summary.anomalies) || [];
  for (const a of anomalies) {
    // Estimate anomalies use the legacy "warning" token; the contract uses "warn".
    const severity: WarningSeverity = a.severity === 'info' ? 'info' : 'warn';
    out.push({
      code: a.code,
      severity,
      message: `${a.title}: ${a.detail}`,
      slice: a.slice
    });
  }
  return out;
}

function categoriesOf(g: SliceAggregate | null | undefined): CategoryTotals {
  const cat: Partial<CatValues> = (g && g.cat) || {};
  return {
    compute_usd_hr: n(cat.compute),
    memory_usd_hr: n(cat.memory),
    storage_usd_hr: n(cat.storage),
    network_usd_hr: n(cat.network)
  };
}

function zeroCategories(): CategoryTotals {
  return { compute_usd_hr: 0, memory_usd_hr: 0, storage_usd_hr: 0, network_usd_hr: 0 };
}

function serviceCategory(name: string): ServiceCategory {
  if (name === 'AmazonEC2') return 'compute_memory';
  if (name === 'AmazonEBS' || name === 'AmazonEFS') return 'storage';
  return 'network';
}

function sliceCgroupId(S: ContractState, g: { slice?: string }): string {
  const procs = (S.batch && S.batch.processes) || [];
  const p = procs.find(x => x.slice === g.slice);
  if (p && p.cgroup_id != null) return stringId(p.cgroup_id);
  return String(4294967296 + hashString(String(g.slice)));
}

function activePolicy(overrides: Record<string, SliceOverride> | null | undefined, slice: string): ActivePolicy | null {
  const ov = overrides && overrides[slice];
  if (!ov) return null;
  if (ov.killed) return { action: 'KillCgroup', label: 'Killed' };
  if (ov.cpuCapRatio != null) return { action: 'ThrottleCpu', label: `CPU ${Math.round(ov.cpuCapRatio * 100)}%` };
  if (ov.memHighBytes != null) return { action: 'ThrottleMemory', label: `MEM ${Math.round(ov.memHighBytes / 1048576)} MiB` };
  return null;
}

function diskTotals(p: TelemetryProcess): { read: number; write: number; ops: number } {
  return (p.disk || []).reduce((a, d) => ({
    read: a.read + n(d.read_bytes),
    write: a.write + n(d.write_bytes),
    ops: a.ops + n(d.read_ops) + n(d.write_ops)
  }), { read: 0, write: 0, ops: 0 });
}

function netTotals(p: TelemetryProcess): { tx: number; rx: number } {
  return (p.net || []).reduce((a, x) => ({ tx: a.tx + n(x.tx_bytes), rx: a.rx + n(x.rx_bytes) }), { tx: 0, rx: 0 });
}

function primaryService(r: EstimateRec | null | undefined): string | null {
  const svc = (r && r.svcHr) || {};
  return Object.entries(svc).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
}

function ephemeralProcesses(S: ContractState): ProcessRow[] {
  const seq = S.batch ? S.batch.seq : null;
  if (seq != null && seq !== ephemeral.lastSeq) {
    ephemeral.lastSeq = seq;
    ephemeral.tick++;
  }
  const phase = ephemeral.tick % 12;
  const cycle = Math.floor(ephemeral.tick / 12);
  if (phase === 8) {
    const tgid = 90000 + (cycle % 50);
    ephemeral.entry = {
      process_key: `${tgid}:${640000 + cycle * 31}`,
      tgid,
      start_time_ticks: 640000 + cycle * 31,
      comm: 'short-lived-script',
      cgroup_id: String(18446744073709550000n + BigInt(cycle)),
      cgroup_path: '/varangian.slice/varangian-workloads.slice/short-lived-script.service',
      scope: 'workload',
      exited: false,
      cpu_delta_ns: 12000000,
      cpu_pct: 0.6,
      rss_bytes: 18 * 1048576,
      disk_read_bytes: 0,
      disk_write_bytes: 4096,
      disk_iops: 2,
      net_tx_bytes: 0,
      net_rx_bytes: 0,
      primary_aws_service: null,
      direct_usd_hr: 0.0003,
      amortized_usd_hr: 0.0003,
      projected_monthly_usd: 0.22,
      categories: { compute_usd_hr: 0.0003, memory_usd_hr: 0, storage_usd_hr: 0, network_usd_hr: 0 },
      environmental: { gco2eq_hr: 0.1, water_liters_hr: 0.0001 }
    };
  }
  const rows: ProcessRow[] = [];
  if ((phase === 8 || phase === 9) && ephemeral.entry) {
    rows.push({ ...ephemeral.entry, exited: phase === 9 });
  }
  if (phase === 10) ephemeral.entry = null;
  return rows;
}

export function buildCostSnapshot(S: ContractState, cfg: AppConfig, hostBanner: HostBanner | null): CostSnapshot {
  const batch = S.batch || null;
  const summary = S.summary || null;
  const overrides = S.overrides;
  const connected = !!S.connected;
  const intervalMs = n(batch && batch.interval_ms) || ((cfg && cfg.tickMs) || 2000);
  const hours = (cfg && cfg.hoursPerMonth) || 730;

  const warnings = synthesizeWarnings(hostBanner, S);

  if (!batch || !summary) {
    const state: ConnectionState = connected ? 'connected' : (S.connState || 'disconnected');
    return {
      schema_version: SCHEMA_VERSION,
      type: 'cost_snapshot',
      seq: n(batch && batch.seq),
      timestamp_ms: n(batch && batch.ts_ms),
      interval_ms: intervalMs,
      connection: {
        state,
        retry_in_ms: connected ? null : (S.retryInMs || null),
        dropped_frames: n(S.droppedFrames),
        malformed_lines: n(S.bad),
        seq_gaps: n(S.seqGaps)
      },
      host_metrics: { cpu_util_pct: 0, mem_used_bytes: 0, mem_total_bytes: n(hostBanner && hostBanner.total_mem_gib) * GIB, mem_util_pct: 0, load_avg_1m: 0, load_avg_5m: 0 },
      totals: {
        window_seconds: intervalMs / 1000,
        workloads_only: { direct_usd_hr: 0, projected_monthly_usd: 0, compute_usd_hr: 0, memory_usd_hr: 0, storage_usd_hr: 0, network_usd_hr: 0 },
        system_overhead: { direct_usd_hr: 0, projected_monthly_usd: 0, compute_usd_hr: 0, memory_usd_hr: 0, storage_usd_hr: 0, network_usd_hr: 0 },
        host_reconciliation: { provisioned_instance_usd_hr: 0, public_ipv4_usd_hr: 0, nat_uptime_usd_hr: 0, idle_host_usd_hr: 0, idle_host_pct: 0, total_host_usd_hr: 0, projected_monthly_usd: 0 },
        environmental: { energy_kwh_interval: 0, gco2eq_hr: 0, water_liters_hr: 0, grid_intensity_gco2_kwh: 0, pue: 0, wue_l_kwh: 0, p_min_w: 0, p_max_w: 0, source_label: 'Mock / WattTime Placeholder', is_placeholder: true }
      },
      service_breakdown: [],
      slices: [],
      processes: [],
      warnings
    };
  }

  const slices = summary.slices || [];
  const procs = batch.processes || [];
  const recs = S.recs || [];
  const recByPid = new Map(recs.map(r => [r.pid, r]));
  const units: Partial<UnitRates> = (hostBanner && hostBanner.pricing_meta && hostBanner.pricing_meta.unit_rates) || {};

  let workloadDirect = 0;
  let systemDirect = 0;
  const workloadCat: CategoryTotals = { compute_usd_hr: 0, memory_usd_hr: 0, storage_usd_hr: 0, network_usd_hr: 0 };
  const systemCat: CategoryTotals = { compute_usd_hr: 0, memory_usd_hr: 0, storage_usd_hr: 0, network_usd_hr: 0 };

  for (const g of slices) {
    const scope = scopeOf(g.slice);
    if (scope === 'workload') {
      workloadDirect += n(g.usdHr);
      for (const k of CAT_FIELDS) workloadCat[k] += n(g.cat && g.cat[CAT_KEY_BY_FIELD[k]]);
    } else {
      systemDirect += n(g.usdHr);
      for (const k of CAT_FIELDS) systemCat[k] += n(g.cat && g.cat[CAT_KEY_BY_FIELD[k]]);
    }
  }

  const idleHost = n(summary.host && summary.host.idleHostHr);
  const amortize = (direct: number, scope: Scope) => direct + (scope === 'workload' && workloadDirect > 0 ? idleHost * (direct / workloadDirect) : 0);

  const contractSlices: Slice[] = slices.map(g => {
    const scope = scopeOf(g.slice);
    const base = String(g.slice || '').split('/').pop() || '';
    const direct = n(g.usdHr);
    const pids = g.pids || [];
    return {
      cgroup_id: sliceCgroupId(S, g),
      cgroup_path: '/' + String(g.slice || ''),
      slice_name: base,
      scope,
      remediable: isRemediable(g.slice, cfg),
      cpu_pct: pids.reduce((a, p) => a + n(p.cpuPct), 0),
      rss_bytes: pids.reduce((a, p) => a + n(p.rssMb) * 1048576, 0),
      direct_usd_hr: direct,
      amortized_usd_hr: amortize(direct, scope),
      projected_monthly_usd: direct * hours,
      categories: categoriesOf(g),
      environmental: {
        gco2eq_hr: n(g.gco2),
        water_liters_hr: n(g.water)
      },
      primary_aws_service: Object.entries(g.svcHr || {}).sort((a, b) => b[1] - a[1])[0]?.[0] || null,
      active_policy: activePolicy(overrides, g.slice)
    };
  }).sort((a, b) => b.direct_usd_hr - a.direct_usd_hr);

  const totalWorkloadProcessDirect = recs.reduce((a, r) => {
    const p = procs.find(x => x.pid === r.pid);
    return a + (p && scopeOf(p.slice) === 'workload' ? n(r.usdPerHr) : 0);
  }, 0);

  const contractProcesses: ProcessRow[] = procs.map(p => {
    const rec = recByPid.get(p.pid);
    const pk = processKeyFor(p);
    const scope = scopeOf(p.slice);
    const direct = n(rec && rec.usdPerHr);
    const d = diskTotals(p);
    const net = netTotals(p);
    const amortized = direct + (scope === 'workload' && totalWorkloadProcessDirect > 0 ? idleHost * (direct / totalWorkloadProcessDirect) : 0);
    return {
      process_key: pk.key,
      tgid: pk.tgid,
      start_time_ticks: pk.start,
      comm: p.comm,
      cgroup_id: stringId(p.cgroup_id, sliceCgroupId(S, { slice: p.slice })),
      cgroup_path: '/' + String(p.slice || ''),
      scope,
      exited: !!p.exited,
      cpu_delta_ns: n(p.cpu_ns),
      cpu_pct: n(p.cpu_ns) / (intervalMs * 1e6) * 100,
      rss_bytes: n(p.rss_bytes),
      disk_read_bytes: d.read,
      disk_write_bytes: d.write,
      disk_iops: d.ops,
      net_tx_bytes: net.tx,
      net_rx_bytes: net.rx,
      primary_aws_service: primaryService(rec),
      direct_usd_hr: direct,
      amortized_usd_hr: amortized,
      projected_monthly_usd: direct * hours,
      categories: rec ? {
        compute_usd_hr: n(rec.catHr && rec.catHr.compute),
        memory_usd_hr: n(rec.catHr && rec.catHr.memory),
        storage_usd_hr: n(rec.catHr && rec.catHr.storage),
        network_usd_hr: n(rec.catHr && rec.catHr.network)
      } : zeroCategories(),
      environmental: {
        gco2eq_hr: n(rec && rec.gCO2PerHr),
        water_liters_hr: n(rec && rec.waterLPerHr)
      }
    };
  }).sort((a, b) => b.direct_usd_hr - a.direct_usd_hr);

  const ephemeralRows = ephemeralProcesses(S);
  for (const row of ephemeralRows) contractProcesses.push(row);

  const provisioned = n(hostBanner && hostBanner.pricing_meta && hostBanner.pricing_meta.instance_hourly_rate_usd);
  const publicIpv4 = hostBanner && hostBanner.public_ipv4_present ? n(units.public_ipv4_hr) : 0;
  const natUptime = hostBanner && hostBanner.nat_routed ? n(units.nat_uptime_hr) : 0;
  const totalHost = provisioned + publicIpv4 + natUptime;

  const serviceBreakdown: ServiceBreakdownEntry[] = (summary.services || []).map(sv => ({
    aws_service: sv.name,
    category: serviceCategory(sv.name),
    usd_hr: n(sv.usdHr),
    projected_monthly_usd: n(sv.usdMo)
  }));

  const cpuUtil = procs.reduce((a, p) => a + n(p.cpu_ns), 0) / (intervalMs * 1e6 * (n(hostBanner && hostBanner.vcpu_count) || 1)) * 100;
  const memUsed = procs.reduce((a, p) => a + n(p.rss_bytes), 0);
  const memTotal = n(hostBanner && hostBanner.total_mem_gib) * GIB;
  const energy = (cfg && cfg.energy) || ({} as EnergyModel);

  const state: ConnectionState = connected ? 'connected' : (S.connState || 'disconnected');
  return {
    schema_version: SCHEMA_VERSION,
    type: 'cost_snapshot',
    seq: n(batch.seq),
    timestamp_ms: n(batch.ts_ms),
    interval_ms: intervalMs,
    connection: {
      state,
      retry_in_ms: connected ? null : (S.retryInMs || null),
      dropped_frames: n(S.droppedFrames),
      malformed_lines: n(S.bad),
      seq_gaps: n(S.seqGaps)
    },
    host_metrics: {
      cpu_util_pct: cpuUtil,
      mem_used_bytes: memUsed,
      mem_total_bytes: memTotal,
      mem_util_pct: memTotal > 0 ? memUsed / memTotal * 100 : 0,
      load_avg_1m: cpuUtil / 100 * (n(hostBanner && hostBanner.vcpu_count) || 1),
      load_avg_5m: cpuUtil / 100 * (n(hostBanner && hostBanner.vcpu_count) || 1) * 0.6
    },
    totals: {
      window_seconds: intervalMs / 1000,
      workloads_only: {
        direct_usd_hr: workloadDirect,
        projected_monthly_usd: workloadDirect * hours,
        ...workloadCat
      },
      system_overhead: {
        direct_usd_hr: systemDirect,
        projected_monthly_usd: systemDirect * hours,
        ...systemCat
      },
      host_reconciliation: {
        provisioned_instance_usd_hr: provisioned,
        public_ipv4_usd_hr: publicIpv4,
        nat_uptime_usd_hr: natUptime,
        idle_host_usd_hr: idleHost,
        idle_host_pct: provisioned > 0 ? idleHost / provisioned * 100 : 0,
        total_host_usd_hr: totalHost,
        projected_monthly_usd: totalHost * hours
      },
      environmental: {
        energy_kwh_interval: n(energy.gco2Kwh) > 0 ? n(summary.totals && summary.totals.gco2Hr) / n(energy.gco2Kwh) * intervalMs / 3.6e6 : 0,
        gco2eq_hr: n(summary.totals && summary.totals.gco2Hr),
        water_liters_hr: n(summary.totals && summary.totals.waterHr),
        grid_intensity_gco2_kwh: n(energy.gco2Kwh),
        pue: n(energy.pue),
        wue_l_kwh: n(energy.wue),
        p_min_w: n(energy.pMinW),
        p_max_w: n(energy.pMaxW),
        source_label: 'Mock / WattTime Placeholder',
        is_placeholder: true
      }
    },
    service_breakdown: serviceBreakdown,
    slices: contractSlices,
    processes: contractProcesses,
    warnings
  };
}

export function buildRemediationEvent(input?: RemediationEventInput): RemediationEvent {
  const e = input || {};
  return {
    id: String(e.id == null ? '' : e.id),
    target_cgroup_path: e.target_cgroup_path || e.target || '',
    target_tgid: e.target_tgid != null ? Math.trunc(n(e.target_tgid)) : null,
    action: e.action || 'ThrottleCpu',
    status: e.status || 'pending',
    kernel_file: e.kernel_file == null ? null : e.kernel_file,
    applied_value: e.applied_value == null ? null : e.applied_value,
    latency_ms: e.latency_ms == null ? null : n(e.latency_ms),
    rejection_reason: e.rejection_reason == null ? null : e.rejection_reason,
    timeout_ms: e.timeout_ms == null ? 5000 : n(e.timeout_ms)
  };
}

function withBytes<T extends object>(obj: T): T & { ipcBytes: number } {
  return Object.assign(obj, { ipcBytes: Buffer.byteLength(JSON.stringify(obj), 'utf8') });
}

export function buildViewPayloads(S: ContractState, cfg: AppConfig, demoState: DemoState = { spike: false, overrides: {} }): ViewPayloads {
  let hostBanner = S.host_banner || null;
  if (!hostBanner && S.rate) hostBanner = buildHostBanner(S.profile, S.rate, S.rates, cfg);
  const snapshot = S.contract_snapshot || buildCostSnapshot(S, cfg, hostBanner);
  const events = (S.audit || []).slice(0, 30);
  const viewState: ViewState = {
    history: S.history || [],
    log: S.log || [],
    demo_spike: !!demoState.spike,
    overrides: demoState.overrides || {},
    energy: cfg.energy
  };
  const payload = () => withBytes({
    schema_version: SCHEMA_VERSION,
    type: 'view_update' as const,
    connected: !!S.connected,
    is_mock: !!S.isMock,
    data_source: S.dataSource || (S.isMock ? 'mock' : 'replay'),
    missing_from_engine: S.missingFromEngine || [],
    host_banner: hostBanner,
    cost_snapshot: snapshot,
    remediation_events: events,
    view_state: viewState
  });
  return { sidebar: payload, panel: payload, dashboard: payload };
}

export {
  SCHEMA_VERSION,
  FREE_EGRESS_TIER_NOTE
};
