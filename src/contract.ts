// Shared message contract for docs/FRONTEND-OUTPUT-CONTRACT.md (v1.0).
//
// This file intentionally contains types only: no imports/exports and no
// runtime values. It is compiled by both the Extension Host project and the
// browser webview project, so every interface below is available as a global
// type in both programs and is fully erased from emitted JavaScript.

type SchemaVersion = string; // v1.0 wire value: "1.0"

type Scope = 'workload' | 'system';

type WarningSeverity = 'info' | 'warn';

type RemediationStatus =
  | 'pending'
  | 'applied'
  | 'rejected'
  | 'timeout'
  | 'not_yet_implemented';

type RemediationAction = 'ThrottleCpu' | 'ThrottleMemory' | 'ThrottleIo' | 'KillCgroup';

type ConnectionState = 'connected' | 'reconnecting' | 'disconnected';

type DashboardTab = 'overview' | 'processes' | 'carbon' | 'remediation';

type CatKey = 'compute' | 'memory' | 'storage' | 'network';

type CatValues = Record<CatKey, number>;

type ServiceCategory = 'compute_memory' | 'storage' | 'network';

interface EnergyModel {
  pMinW: number;
  pMaxW: number;
  pue: number;
  gco2Kwh: number;
  wue: number;
}

interface UnitRates {
  ebs_gp3_gb_month: number;
  ebs_io2_gb_month: number;
  efs_standard_gb_month: number;
  cross_az_gb: number;
  privatelink_gb: number;
  public_egress_gb: number;
  nat_processing_gb: number;
  nat_uptime_hr: number;
  public_ipv4_hr: number;
  s3_put_per_1k: number;
  s3_get_per_1k: number;
}

interface PricingMeta {
  pricing_basis: string;
  esr_discount_pct: number;
  os_billing_mode: string;
  instance_hourly_rate_usd: number;
  r_vcpu_usd_hr: number;
  r_mem_gib_usd_hr: number;
  price_snapshot_date: string;
  price_snapshot_region: string;
  source_label: string;
  is_placeholder: boolean;
  io2_provisioned_gib: number;
  unit_rates: UnitRates;
}

// A. host_banner: sent once on daemon connect.
interface HostBanner {
  schema_version: SchemaVersion;
  daemon_version: string;
  discovery_mode: string;
  hostname: string;
  instance_id: string;
  instance_type: string;
  region: string;
  availability_zone: string;
  ami_os: string;
  instance_life_cycle: string;
  vcpu_count: number;
  total_mem_gib: number;
  public_ipv4_present: boolean;
  nat_routed: boolean;
  source_label: string;
  is_placeholder: boolean;
  pricing_meta: PricingMeta;
}

interface Connection {
  state: ConnectionState;
  retry_in_ms: number | null;
  dropped_frames: number;
  malformed_lines: number;
  seq_gaps: number;
}

interface HostMetrics {
  cpu_util_pct: number;
  mem_used_bytes: number;
  mem_total_bytes: number;
  mem_util_pct: number;
  load_avg_1m: number;
  load_avg_5m: number;
}

interface CategoryTotals {
  compute_usd_hr: number;
  memory_usd_hr: number;
  storage_usd_hr: number;
  network_usd_hr: number;
}

interface CostTotals extends CategoryTotals {
  direct_usd_hr: number;
  projected_monthly_usd: number;
}

interface HostReconciliation {
  provisioned_instance_usd_hr: number;
  public_ipv4_usd_hr: number;
  nat_uptime_usd_hr: number;
  idle_host_usd_hr: number;
  idle_host_pct: number;
  total_host_usd_hr: number;
  projected_monthly_usd: number;
}

interface EnvironmentalTotals {
  energy_kwh_interval: number;
  gco2eq_hr: number;
  water_liters_hr: number;
  grid_intensity_gco2_kwh: number;
  pue: number;
  wue_l_kwh: number;
  p_min_w: number;
  p_max_w: number;
  source_label: string;
  is_placeholder: boolean;
}

// B. cost_snapshot.totals
interface Totals {
  window_seconds: number;
  workloads_only: CostTotals;
  system_overhead: CostTotals;
  host_reconciliation: HostReconciliation;
  environmental: EnvironmentalTotals;
}

interface SliceEnvironmental {
  gco2eq_hr: number;
  water_liters_hr: number;
}

interface ActivePolicy {
  action: RemediationAction;
  label: string;
}

interface Slice {
  cgroup_id: string;
  cgroup_path: string;
  slice_name: string;
  scope: Scope;
  remediable: boolean;
  cpu_pct: number;
  rss_bytes: number;
  direct_usd_hr: number;
  amortized_usd_hr: number;
  projected_monthly_usd: number;
  categories: CategoryTotals;
  environmental: SliceEnvironmental;
  primary_aws_service: string | null;
  active_policy: ActivePolicy | null;
}

interface ProcessRow {
  process_key: string;
  tgid: number;
  start_time_ticks: number;
  comm: string;
  cgroup_id: string;
  cgroup_path: string;
  scope: Scope;
  exited: boolean;
  cpu_delta_ns: number;
  cpu_pct: number;
  rss_bytes: number;
  disk_read_bytes: number;
  disk_write_bytes: number;
  disk_iops: number;
  net_tx_bytes: number;
  net_rx_bytes: number;
  primary_aws_service: string | null;
  direct_usd_hr: number;
  amortized_usd_hr: number;
  projected_monthly_usd: number;
  categories: CategoryTotals;
  environmental: SliceEnvironmental;
}

interface ServiceBreakdownEntry {
  aws_service: string;
  category: ServiceCategory;
  usd_hr: number;
  projected_monthly_usd: number;
}

interface Warning {
  code: string;
  severity: WarningSeverity;
  message: string;
  slice?: string;
}

interface CostSnapshot {
  schema_version: SchemaVersion;
  type: 'cost_snapshot';
  seq: number;
  timestamp_ms: number;
  interval_ms: number;
  connection: Connection;
  host_metrics: HostMetrics;
  totals: Totals;
  service_breakdown: ServiceBreakdownEntry[];
  slices: Slice[];
  processes: ProcessRow[];
  warnings: Warning[];
}

// C. remediation_event: sent whenever a remediation is requested or resolved.
interface RemediationEvent {
  id: string;
  target_cgroup_path: string;
  target_tgid: number | null;
  action: RemediationAction;
  status: RemediationStatus;
  kernel_file: string | null;
  applied_value: string | null;
  latency_ms: number | null;
  rejection_reason: string | null;
  timeout_ms: number;
}

interface HistoryPoint extends CatValues {
  t: number;
  anomaly: boolean;
}

interface LogEntry {
  t: string;
  kind: string;
  text: string;
}

interface SliceOverride {
  cpuCapRatio?: number;
  memHighBytes?: number;
  killed?: boolean;
}

interface DemoState {
  spike: boolean;
  overrides: Record<string, SliceOverride>;
}

interface ViewState {
  history: HistoryPoint[];
  log: LogEntry[];
  demo_spike: boolean;
  overrides: Record<string, SliceOverride>;
  energy: EnergyModel;
}

// Envelope pushed by the Extension Host to every webview.
interface ViewUpdate {
  schema_version: SchemaVersion;
  type: 'view_update';
  connected: boolean;
  is_mock: boolean;
  /** Host-only: which data source produced this payload. */
  data_source?: 'mock' | 'replay';
  /** Host-only: replay engine fields that are intentionally missing (render as n/a). */
  missing_from_engine?: readonly string[];
  host_banner: HostBanner | null;
  cost_snapshot: CostSnapshot;
  remediation_events: RemediationEvent[];
  view_state: ViewState;
  ipcBytes: number;
}

interface SwitchTabMessage {
  type: 'switchTab';
  tab: DashboardTab;
}

type HostToWebviewMessage = ViewUpdate | SwitchTabMessage;

// Messages a webview posts back to the Extension Host.
type WebviewToHostMessage =
  | { type: 'ready' }
  | { type: 'openConsole'; tab?: DashboardTab }
  | { type: 'remediate'; slice?: string }
  | { type: 'connect' }
  | { type: 'disconnect' }
  | { type: 'demoSpike'; on?: boolean }
  | { type: 'demoReset' }
  | { type: 'export_focus' };
