// Client-side synthesis: AWS 9:1 split cost allocation + the architecture's energy model.
// ASSUMPTION: 90% of the instance price is attributed to vCPU, 10% to memory. Confirm against your cost model.

export interface HostInstance {
  type: string;
  region: string;
  az: string;
  source?: string;
}

export interface HostProfile {
  v?: number;
  type?: 'HostProfile';
  instance: HostInstance;
}

export interface HostRate {
  usdHr: number;
  vcpu: number;
  gib: number;
}

export interface PriceRates {
  ebsHr: number;
  egressGb: number;
  crossAzGb: number;
}

export interface TelemetryDisk {
  dev_id?: number;
  service?: string;
  volume_type?: string;
  volumeType?: string;
  read_bytes: number;
  write_bytes: number;
  read_ops: number;
  write_ops: number;
}

export interface TelemetryNet {
  daddr?: string;
  dport?: number;
  proto?: string;
  service: string;
  tx_bytes: number;
  rx_bytes: number;
}

export interface TelemetryProcess {
  pid: number;
  tgid?: number;
  comm: string;
  slice: string;
  cgroup_id?: string | number | bigint | null;
  start_time_ticks?: number | null;
  cpu_ns: number;
  rss_bytes: number;
  exited?: boolean;
  disk: TelemetryDisk[];
  net: TelemetryNet[];
}

export interface TelemetryBatch {
  v?: number;
  type?: 'TelemetryBatch';
  seq: number;
  ts_ms: number;
  interval_ms: number;
  processes: TelemetryProcess[];
}

export interface Anomaly {
  code: string;
  severity: string;
  slice: string;
  title: string;
  detail: string;
  usdHr: number;
  usdMo: number;
}

export interface EstimateRec {
  pid: number;
  comm: string;
  slice: string;
  catHr: CatValues;
  svcHr: Record<string, number>;
  usdPerHr: number;
  gCO2PerHr: number;
  waterLPerHr: number;
}

export interface SlicePid {
  pid: number;
  comm: string;
  cpuPct: number;
  rssMb: number;
  usdHr: number;
  gco2: number;
  water: number;
}

export interface SliceAggregate {
  slice: string;
  usdHr: number;
  usdMo: number;
  gco2: number;
  water: number;
  cat: CatValues;
  svcHr: Record<string, number>;
  pids: SlicePid[];
  anomalies: Anomaly[];
}

export interface ServiceTotal {
  name: string;
  usdHr: number;
  usdMo: number;
}

export interface Summary {
  totals: {
    usdHr: number;
    usdDay: number;
    usdMo: number;
    gco2Hr: number;
    waterHr: number;
    cat: CatValues;
  };
  host: {
    rateHr: number;
    rateMo: number;
    attributedHostHr: number;
    idleHostHr: number;
    externalHr: number;
    fullBillHr: number;
    fullBillMo: number;
  };
  slices: SliceAggregate[];
  services: ServiceTotal[];
  anomalies: Anomaly[];
}

export interface AnomalyThresholds {
  crossAzUsdHr?: number;
  egressUsdHr?: number;
  sliceUsdHr?: number;
}

export interface LegacyViewState {
  connected?: boolean;
  isMock?: boolean;
  profile?: HostProfile | null;
  rate?: HostRate | null;
  summary?: Summary | null;
  history?: HistoryPoint[];
  batch?: TelemetryBatch | null;
  recs?: EstimateRec[];
  log?: LogEntry[];
}

export interface LegacyViewPayloads {
  sidebar: () => Record<string, unknown> & { ipcBytes: number };
  panel: () => Record<string, unknown> & { ipcBytes: number };
  dashboard: () => Record<string, unknown> & { ipcBytes: number };
}

const GIB = 2 ** 30;
const HRS_MO = 730;
const CAT_KEYS: CatKey[] = ['compute', 'memory', 'storage', 'network'];

export function estimate(
  batch: TelemetryBatch,
  rate: HostRate,
  rates: PriceRates,
  energy: EnergyModel
): EstimateRec[] {
  const h = batch.interval_ms / 3.6e6;                         // interval length in hours
  const rCpu = 0.9 * rate.usdHr / rate.vcpu;                   // $/vCPU-hour
  const rMem = 0.1 * rate.usdHr / rate.gib;                    // $/GiB-hour
  const util = (p: TelemetryProcess) => p.cpu_ns / (batch.interval_ms * 1e6 * rate.vcpu);   // share of whole instance
  const ops = (p: TelemetryProcess) => p.disk.reduce((a, d) => a + d.read_ops + d.write_ops, 0);
  const sumV = batch.processes.reduce((a, p) => a + util(p), 0) || 1;
  const sumOps = batch.processes.reduce((a, p) => a + ops(p), 0) || 1;

  return batch.processes.map(p => {
    const v = util(p);
    const compute = p.cpu_ns / 3.6e12 * rCpu;                  // vCPU-hours x rate (per interval)
    const memory = p.rss_bytes / GIB * h * rMem;
    const storage = ops(p) / sumOps * rates.ebsHr * h;         // share of provisioned volume cost by IOPS
    const svcInt: Record<string, number> = {};
    const addSvc = (k: string, amt: number) => { svcInt[k] = (svcInt[k] || 0) + amt; };
    addSvc('AmazonEC2', compute + memory);
    if (storage > 0) addSvc('AmazonEBS', storage);

    let network = 0;
    for (const n of p.net) {
      const unit = n.service === 'PublicInternetEgress' ? rates.egressGb
        : n.service === 'CrossAZTransfer' ? rates.crossAzGb : 0;
      const cost = n.tx_bytes / GIB * unit;
      network += cost;
      addSvc(n.service, cost);
    }

    const kWh = ((energy.pMinW * v / sumV + (energy.pMaxW - energy.pMinW) * v) * energy.pue) * batch.interval_ms / 3.6e6 / 1000;
    const perHr = (x: number) => x / h;
    const svcHr: Record<string, number> = {};
    for (const k of Object.keys(svcInt)) svcHr[k] = perHr(svcInt[k]);

    return {
      pid: p.pid, comm: p.comm, slice: p.slice,
      catHr: { compute: perHr(compute), memory: perHr(memory), storage: perHr(storage), network: perHr(network) },
      svcHr,
      usdPerHr: perHr(compute + memory + storage + network),
      gCO2PerHr: perHr(kWh * energy.gco2Kwh),
      waterLPerHr: perHr(kWh * energy.wue)
    };
  });
}

// Aggregate per-slice attribution, host vs. idle breakdown, AWS service totals, and deterministic anomalies.
export function summarize(
  batch: TelemetryBatch | null | undefined,
  recs: EstimateRec[],
  rate: HostRate | null | undefined,
  anomalyCfg: AnomalyThresholds = {},
  hoursPerMonth = HRS_MO
): Summary {
  const bySlice = new Map<string, SliceAggregate>();
  const procByPid = new Map<number, TelemetryProcess>(
    ((batch && batch.processes) || []).map(p => [p.pid, p])
  );
  const intervalNs = ((batch && batch.interval_ms) || 2000) * 1e6;
  const cat: CatValues = { compute: 0, memory: 0, storage: 0, network: 0 };
  const byService: Record<string, number> = {};
  let totalUsdHr = 0, totalCO2Hr = 0, totalWaterHr = 0;

  for (const r of recs) {
    totalUsdHr += r.usdPerHr;
    totalCO2Hr += r.gCO2PerHr;
    totalWaterHr += r.waterLPerHr;
    for (const k of CAT_KEYS) cat[k] += r.catHr[k];

    let g = bySlice.get(r.slice);
    if (!g) {
      g = {
        slice: r.slice, usdHr: 0, usdMo: 0, gco2: 0, water: 0,
        cat: { compute: 0, memory: 0, storage: 0, network: 0 },
        svcHr: {}, pids: [], anomalies: []
      };
      bySlice.set(r.slice, g);
    }
    g.usdHr += r.usdPerHr;
    g.gco2 += r.gCO2PerHr;
    g.water += r.waterLPerHr;
    for (const k of CAT_KEYS) g.cat[k] += r.catHr[k];
    for (const [svc, v] of Object.entries(r.svcHr || {})) {
      g.svcHr[svc] = (g.svcHr[svc] || 0) + v;
      byService[svc] = (byService[svc] || 0) + v;
    }

    const p = procByPid.get(r.pid);
    g.pids.push({
      pid: r.pid, comm: r.comm,
      cpuPct: p ? (p.cpu_ns / intervalNs) * 100 : 0,
      rssMb: p ? Math.round(p.rss_bytes / 1048576) : 0,
      usdHr: r.usdPerHr, gco2: r.gCO2PerHr, water: r.waterLPerHr
    });
  }

  const slices = [...bySlice.values()].sort((a, b) => b.usdHr - a.usdHr);
  const anomalies: Anomaly[] = [];
  for (const g of slices) {
    g.usdMo = g.usdHr * hoursPerMonth;
    g.pids.sort((a, b) => b.usdHr - a.usdHr);

    const crossAz = g.svcHr.CrossAZTransfer || 0;
    const egress = g.svcHr.PublicInternetEgress || 0;
    if (anomalyCfg.crossAzUsdHr != null && crossAz >= anomalyCfg.crossAzUsdHr) {
      const a: Anomaly = {
        code: 'VARANGIAN_CROSS_AZ', severity: 'warning', slice: g.slice,
        title: 'Cross-AZ transfer spike',
        detail: `Cross-AZ egress at $${crossAz.toFixed(4)}/hr ($${(crossAz * hoursPerMonth).toFixed(2)}/mo)`,
        usdHr: crossAz, usdMo: crossAz * hoursPerMonth
      };
      g.anomalies.push(a); anomalies.push(a);
    }
    if (anomalyCfg.egressUsdHr != null && egress >= anomalyCfg.egressUsdHr) {
      const a: Anomaly = {
        code: 'VARANGIAN_PUBLIC_EGRESS', severity: 'warning', slice: g.slice,
        title: 'High public internet egress',
        detail: `Public egress at $${egress.toFixed(4)}/hr ($${(egress * hoursPerMonth).toFixed(2)}/mo)`,
        usdHr: egress, usdMo: egress * hoursPerMonth
      };
      g.anomalies.push(a); anomalies.push(a);
    }
    if (anomalyCfg.sliceUsdHr != null && g.usdHr >= anomalyCfg.sliceUsdHr) {
      const a: Anomaly = {
        code: 'VARANGIAN_BUDGET', severity: 'warning', slice: g.slice,
        title: 'Slice burn exceeds threshold',
        detail: `$${g.usdHr.toFixed(4)}/hr exceeds $${anomalyCfg.sliceUsdHr.toFixed(2)}/hr budget ($${g.usdMo.toFixed(2)}/mo)`,
        usdHr: g.usdHr, usdMo: g.usdMo
      };
      g.anomalies.push(a); anomalies.push(a);
    }
  }

  const hostRateHr = rate ? rate.usdHr : 0;
  const attributedHostHr = cat.compute + cat.memory;
  const idleHostHr = Math.max(0, hostRateHr - attributedHostHr);
  const externalHr = cat.storage + cat.network;

  const services: ServiceTotal[] = Object.entries(byService)
    .map(([name, usdHr]) => ({ name, usdHr, usdMo: usdHr * hoursPerMonth }))
    .sort((a, b) => b.usdHr - a.usdHr || a.name.localeCompare(b.name));

  return {
    totals: {
      usdHr: totalUsdHr,
      usdDay: totalUsdHr * 24,
      usdMo: totalUsdHr * hoursPerMonth,
      gco2Hr: totalCO2Hr,
      waterHr: totalWaterHr,
      cat
    },
    host: {
      rateHr: hostRateHr,
      rateMo: hostRateHr * hoursPerMonth,
      attributedHostHr,
      idleHostHr,
      externalHr,
      fullBillHr: hostRateHr + externalHr,
      fullBillMo: (hostRateHr + externalHr) * hoursPerMonth
    },
    slices,
    services,
    anomalies
  };
}

// Tailored compact payloads per Webview surface so each view only pays for data it renders.
function withBytes<T extends object>(obj: T): T & { ipcBytes: number } {
  return Object.assign(obj, { ipcBytes: Buffer.byteLength(JSON.stringify(obj), 'utf8') });
}

export function buildViewPayloads(
  S: LegacyViewState,
  cfg: { protectedSlices: string[]; energy: EnergyModel },
  demoState: DemoState = { spike: false, overrides: {} }
): LegacyViewPayloads {
  const profile = S.profile && S.profile.instance;
  const base = { connected: S.connected, isMock: !!S.isMock, profile };
  return {
    sidebar: () => withBytes({
      ...base,
      demoSpike: !!demoState.spike,
      summary: S.summary,
      overrides: demoState.overrides || {},
      protectedSlices: cfg.protectedSlices
    }),
    panel: () => withBytes({
      ...base,
      totals: S.summary && S.summary.totals,
      topSlices: S.summary ? S.summary.slices.slice(0, 5).map(g => ({ slice: g.slice, usdHr: g.usdHr, cat: g.cat })) : [],
      anomalies: S.summary ? S.summary.anomalies : [],
      history: S.history
    }),
    dashboard: () => withBytes({
      ...base,
      demoSpike: !!demoState.spike,
      rate: S.rate,
      intervalMs: S.batch && S.batch.interval_ms,
      ts: S.batch && S.batch.ts_ms,
      summary: S.summary,
      procs: S.batch ? S.batch.processes : [],
      recs: S.recs,
      history: S.history,
      log: S.log,
      energy: cfg.energy,
      overrides: demoState.overrides || {},
      protectedSlices: cfg.protectedSlices
    })
  };
}
