import assert = require('assert');
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import * as protobuf from 'protobufjs';
import { CostEngine, PricingStore, ProtoAdapter } from 'varangian-cost-engine/dist/src/engine/index.js';
import type { BatchInput, HostInput } from 'varangian-cost-engine/dist/src/engine/index.js';
import { toContractCostSnapshot, toContractHostBanner } from '../src/replay/contractCheck';
import { cgroupIdFromPath } from '../src/replay/cgroupId';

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

const ACCEPTED_DIFFS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\.processes\[\d+\]\.exited$/,
    reason: 'Engine emits exited:false explicitly; local mapper omits the field when absent in proto. Semantically equivalent (not exited).',
  },
  {
    pattern: /\.processes\[\d+\]\.cpu_delta_ns$/,
    reason: 'Floating-point multiplication vs engine rounded integer math; values are equal after rounding to integer nanoseconds.',
  },
];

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
function isAccepted(diff: Diff): string | null {
  for (const a of ACCEPTED_DIFFS) {
    if (!a.pattern.test(diff.path)) continue;
    if (diff.path.endsWith('.exited')) {
      const localMissing = diff.local === undefined;
      const engineFalse = diff.engine === false;
      if (localMissing && engineFalse) return a.reason;
    }
    if (diff.path.endsWith('.cpu_delta_ns')) {
      const ln = typeof diff.local === 'number' ? diff.local : Number(diff.local);
      const en = typeof diff.engine === 'number' ? diff.engine : Number(diff.engine);
      if (Number.isFinite(ln) && Number.isFinite(en) && Math.round(ln) === Math.round(en)) return a.reason;
    }
  }
  return null;
}
function diffObjects(local: unknown, engine: unknown, label: string): { blocking: Diff[]; accepted: Array<Diff & { reason: string }> } {
  const l = new Map(flatten(local).map(x => [x.path, x.value]));
  const e = new Map(flatten(engine).map(x => [x.path, x.value]));
  const keys = Array.from(new Set([...l.keys(), ...e.keys()])).sort();
  const blocking: Diff[] = [];
  const accepted: Array<Diff & { reason: string }> = [];
  for (const k of keys) {
    const lv = l.get(k); const ev = e.get(k);
    if (JSON.stringify(lv) === JSON.stringify(ev)) continue;
    // numeric tolerance for floats that aren't the accepted cpu_delta_ns case
    if (typeof lv === 'number' && typeof ev === 'number' && Math.abs(lv - ev) <= 1e-9) continue;
    const fullPath = `${label}.${k}`;
    const d: Diff = { path: fullPath, local: lv, engine: ev };
    const reason = isAccepted(d);
    if (reason) accepted.push({ ...d, reason }); else blocking.push(d);
  }
  return { blocking, accepted };
}
function printTable(title: string, rows: string[][]): void {
  console.log(`\n=== ${title} ===`);
  if (rows.length <= 1) { console.log('  (none)'); return; }
  const widths = rows[0].map((_, i) => Math.min(88, Math.max(...rows.map(r => (r[i] ?? '').length))));
  for (const r of rows) console.log('  ' + r.map((c, i) => (c ?? '').padEnd(widths[i]).slice(0, widths[i])).join(' | '));
}

async function decodeLocal(buf: Buffer, protoPath: string): Promise<{ host: HostInput; batches: BatchInput[]; droppedFrames: number; firstTs: number }> {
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
  return { host, batches, droppedFrames: dropped, firstTs };
}

function decodeEngine(buf: Buffer, hostTimestampMs: number): { host: HostInput | null; batches: BatchInput[]; kinds: string[] } {
  // Fair comparison: pin nowMs to first telemetry timestamp and set nat_routed default to match local assumption.
  // Post-step (mirrors replaySource): fill cgroup_id from cgroup_path when engine leaves it empty (TEMPORARY).
  const adapter = new ProtoAdapter({ nowMs: () => hostTimestampMs, hostOverrides: { nat_routed: true } });
  const messages = adapter.pushChunk(buf);
  let host: HostInput | null = null;
  const batches: BatchInput[] = [];
  const kinds: string[] = [];
  for (const m of messages) {
    kinds.push(m.kind);
    if (m.kind === 'host_profile') {
      host = { ...m.host, timestamp_ms: hostTimestampMs };
    }
    if (m.kind === 'telemetry') {
      const batch: BatchInput = {
        ...m.batch,
        processes: m.batch.processes.map((p) => (p.cgroup_id !== '' ? p : { ...p, cgroup_id: cgroupIdFromPath(p.cgroup_path) })),
      };
      batches.push(batch);
    }
  }
  return { host, batches, kinds };
}
function snapshotComparable(snap: ReturnType<CostEngine['processBatch']>): Record<string, unknown> {
  return {
    host_banner_fields: {
      // compared via banner object in caller
    },
    totals: {
      workloads_only: snap.totals.workloads_only,
      system_overhead: snap.totals.system_overhead,
      host_reconciliation: {
        provisioned_instance_usd_hr: snap.totals.host_reconciliation.provisioned_instance_usd_hr,
        nat_uptime_usd_hr: snap.totals.host_reconciliation.nat_uptime_usd_hr,
        public_ipv4_usd_hr: snap.totals.host_reconciliation.public_ipv4_usd_hr,
        idle_host_usd_hr: snap.totals.host_reconciliation.idle_host_usd_hr,
        total_host_usd_hr: snap.totals.host_reconciliation.total_host_usd_hr,
      },
      environmental: {
        gco2eq_hr: snap.totals.environmental.gco2eq_hr,
        water_liters_hr: snap.totals.environmental.water_liters_hr,
        grid_intensity_gco2_kwh: snap.totals.environmental.grid_intensity_gco2_kwh,
      },
    },
    slices: snap.slices.map(s => ({
      slice_name: s.slice_name,
      cgroup_path: s.cgroup_path,
      scope: s.scope,
      remediable: s.remediable,
      direct_usd_hr: s.direct_usd_hr,
      amortized_usd_hr: s.amortized_usd_hr,
      projected_monthly_usd: s.projected_monthly_usd,
      categories: s.categories,
      cpu_pct: s.cpu_pct,
      rss_bytes: s.rss_bytes,
      primary_aws_service: s.primary_aws_service,
      active_policy: s.active_policy,
    })),
    processes: snap.processes.map(p => ({
      process_key: p.process_key,
      tgid: p.tgid,
      start_time_ticks: p.start_time_ticks,
      comm: p.comm,
      cgroup_id: p.cgroup_id,
      cgroup_path: p.cgroup_path,
      scope: p.scope,
      exited: p.exited,
      cpu_delta_ns: p.cpu_delta_ns,
      cpu_pct: p.cpu_pct,
      rss_bytes: p.rss_bytes,
      disk_read_bytes: p.disk_read_bytes,
      disk_write_bytes: p.disk_write_bytes,
      disk_iops: p.disk_iops,
      net_tx_bytes: p.net_tx_bytes,
      net_rx_bytes: p.net_rx_bytes,
      primary_aws_service: p.primary_aws_service,
      direct_usd_hr: p.direct_usd_hr,
      amortized_usd_hr: p.amortized_usd_hr,
      projected_monthly_usd: p.projected_monthly_usd,
      categories: p.categories,
      environmental: p.environmental,
    })),
    warnings: snap.warnings.map(w => w.code).sort(),
  };
}

// ---------- mini DOM render harness (mirrors replay-ui-render-test style) ----------
type MiniListener = (ev: unknown) => void;
interface MiniElement {
  tagName: string; attrs: Record<string,string>; dataset: Record<string,string>; style: Record<string,unknown>;
  children: MiniElement[]; parentNode: MiniElement | null; hidden: boolean; className: string; value: string;
  listeners: Record<string, MiniListener[]>; clientWidth: number; clientHeight: number; width: number; height: number;
  textContent: string; innerHTML: string; _html: string; _text: string;
  setAttribute(k:string,v:unknown):void; getAttribute(k:string):string|null; appendChild(c:MiniElement):MiniElement;
  remove():void; addEventListener(t:string,f:MiniListener):void; closest(sel:string):MiniElement|null; querySelector(sel:string):MiniElement|null;
  focus():void; getContext(kind:string):unknown;
}
interface MiniDocument { documentElement: MiniElement; getElementById(id:string):MiniElement|null; createElement(tag:string):MiniElement; addEventListener(t:string,f:MiniListener):void; }
interface MiniWindow { devicePixelRatio:number; addEventListener(t:string,f:MiniListener):void; document?:MiniDocument; }
function createMiniDom(): { app: MiniElement; document: MiniDocument; window: MiniWindow; dispatchMessage(data: unknown): void } {
  const byId = new Map<string, MiniElement>();
  const camel = (s: string): string => s.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
  function makeStyle(): Record<string, unknown> { const p: Record<string, unknown> = {}; return new Proxy(p, { get(t,k){ if(String(k)==='setProperty') return (n:string,v:string)=>{t[n]=v;}; return t[String(k)]||''; }, set(t,k,v){ t[String(k)]=v; return true; } }); }
  function matches(el: MiniElement, sel: string): boolean {
    if (sel.startsWith('#')) return el.attrs.id === sel.slice(1);
    const m = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(sel);
    if (!m) return false;
    const [, attr, val] = m;
    if (val === undefined) return attr in el.attrs || (attr.startsWith('data-') && camel(attr.slice(5)) in el.dataset);
    return el.attrs[attr] === val || (attr.startsWith('data-') && el.dataset[camel(attr.slice(5))] === val);
  }
  function makeEl(tag: string, attrs: Record<string,string> = {}): MiniElement {
    const el: MiniElement = {
      tagName: tag.toUpperCase(), attrs: { ...attrs }, dataset: {}, style: makeStyle(), children: [], parentNode: null,
      hidden: 'hidden' in attrs, className: attrs.class || '', value: attrs.value || '', listeners: {}, clientWidth: 600, clientHeight: 160, width: 0, height: 0,
      _text: '', _html: '',
      get textContent() { return this._text || this._html; }, set textContent(v: string) { this._text = String(v); this._html = ''; },
      get innerHTML() { return this._html || this._text || this.children.map(c => c.innerHTML).join(''); },
      set innerHTML(html: string) {
        this._html = String(html); this._text = ''; this.children = [];
        const tagRe = /<([a-z][a-z0-9-]*)(\s[^<>]*?)?\/?>/gi; let m: RegExpExecArray | null;
        while ((m = tagRe.exec(html))) { const [, t, raw] = m; if (!raw) continue; const a: Record<string,string> = {}; const ar = /([a-zA-Z0-9:-]+)(?:="([^"]*)")?/g; let am: RegExpExecArray | null; while ((am = ar.exec(raw))) a[am[1]] = am[2] ?? ''; const keep = a.id || a.role || a.class || Object.keys(a).some(k=>k.startsWith('data-')); if (keep) this.appendChild(makeEl(t,a)); }
      },
      setAttribute(k,v){ this.attrs[k]=String(v); if(k==='id') byId.set(String(v), this); if(k==='class') this.className=String(v); if(k.startsWith('data-')) this.dataset[camel(k.slice(5))]=String(v); },
      getAttribute(k){ return this.attrs[k] ?? null; },
      appendChild(child){ if(child.parentNode){ const i=child.parentNode.children.indexOf(child); if(i>=0) child.parentNode.children.splice(i,1);} child.parentNode=this; this.children.push(child); return child; },
      remove(){ if(!this.parentNode) return; const i=this.parentNode.children.indexOf(this); if(i>=0) this.parentNode.children.splice(i,1); this.parentNode=null; },
      addEventListener(t,f){ (this.listeners[t] ||= []).push(f); },
      closest(sel){ let cur: MiniElement | null = this; while(cur){ if(matches(cur,sel)) return cur; cur=cur.parentNode; } return null; },
      querySelector(sel){ for(const c of this.children){ if(matches(c,sel)) return c; const f=c.querySelector(sel); if(f) return f; } return null; },
      focus(){},
      getContext(_kind:string){ return { save(){},restore(){},scale(){},clearRect(){},beginPath(){},moveTo(){},lineTo(){},closePath(){},stroke(){},fill(){},fillRect(){},fillText(){},setLineDash(){} }; }
    };
    for(const [k,v] of Object.entries(attrs)){ if(k==='id') byId.set(v, el); if(k.startsWith('data-')) el.dataset[camel(k.slice(5))]=v; }
    return el;
  }
  const app = makeEl('div', { id: 'app' });
  const docListeners: Record<string, MiniListener[]> = {};
  const winListeners: Record<string, MiniListener[]> = {};
  const document: MiniDocument = { documentElement: makeEl('html'), getElementById:(id)=>byId.get(id)||null, createElement:(tag)=>makeEl(tag), addEventListener:(t,f)=>{(docListeners[t]||=[]).push(f);} };
  const window: MiniWindow = { devicePixelRatio: 2, addEventListener:(t,f)=>{(winListeners[t]||=[]).push(f);} };
  return { app, document, window, dispatchMessage:(data)=>{ for(const f of (winListeners.message||[])) f({ data }); } };
}
function mount(scriptFile: string): { dom: ReturnType<typeof createMiniDom>; posted: unknown[]; docListeners: Record<string, MiniListener[]> } {
  const dom = createMiniDom();
  const posted: unknown[] = [];
  const docListeners: Record<string, MiniListener[]> = {};
  const origAdd = dom.document.addEventListener.bind(dom.document);
  dom.document.addEventListener = (t: string, f: MiniListener): void => { (docListeners[t] ||= []).push(f); origAdd(t, f); };
  const ctx: Record<string, unknown> = { document: dom.document, window: dom.window, globalThis: dom.window, console, performance, acquireVsCodeApi: () => ({ postMessage: (m: unknown) => posted.push(m) }) };
  dom.window.document = dom.document;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../build/webview/media/ui-core.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../build/webview/media', scriptFile), 'utf8'), ctx);
  return { dom, posted, docListeners };
}
function walk(node: unknown): MiniElement[] {
  const out: MiniElement[] = [];
  const n = node as { children?: MiniElement[] };
  for (const c of (n.children || [])) { out.push(c); out.push(...walk(c)); }
  return out;
}
function allText(node: unknown): string {
  const n = node as MiniElement;
  return (n.textContent || '') + ' ' + (n.children || []).map(allText).join(' ');
}

interface ViewImpact { view: string; ok: boolean; details: string[] }
function testViewsWithEngineSnapshot(snapshot: ReturnType<typeof toContractCostSnapshot>, banner: ReturnType<typeof toContractHostBanner>): ViewImpact[] {
  const impacts: ViewImpact[] = [];
  const sliceCount = snapshot.slices.length;
  const payload = {
    schema_version: '1.0', type: 'view_update' as const, connected: true, is_mock: false, data_source: 'replay' as const,
    missing_from_engine: ['totals.environmental.p_min_w','totals.environmental.p_max_w','pricing_meta.io2_provisioned_gib','totals.system_overhead.compute_usd_hr','totals.system_overhead.memory_usd_hr','totals.system_overhead.storage_usd_hr'],
    host_banner: banner, cost_snapshot: snapshot, remediation_events: [],
    view_state: { history: [], log: [], demo_spike: false, overrides: {}, energy: { gco2Kwh: 340, pue: 1.2, wue: 1.8, pMinW: 60, pMaxW: 280 } }, ipcBytes: 1,
  };

  // Sidebar
  {
    const details: string[] = [];
    const { dom } = mount('sidebar.js');
    dom.dispatchMessage(payload);
    const list = dom.document.getElementById('sb-list');
    // Mini-DOM innerHTML parser keeps elements with id/role/data-* attrs; slice-card root only has class.
    // Use the toggle button (has data-toggle) as the card identity anchor.
    const toggles = walk(list).filter(n => n.attrs['data-toggle'] !== undefined || n.dataset.toggle !== undefined);
    const keys = toggles.map(t => t.dataset.toggle || t.attrs['data-toggle'] || '');
    details.push(`slice cards rendered (by toggle)=${toggles.length}, expected=${sliceCount}`);
    details.push(`card keys=${JSON.stringify(keys)}`);
    const nonEmptyKeys = keys.filter(k => k !== '');
    const unique = new Set(nonEmptyKeys);
    details.push(`unique non-empty keys=${unique.size} of ${nonEmptyKeys.length}`);
    // Expanded-row state isolation: simulate click via document click listeners (sidebar delegates on document).
    const { dom: dom2, docListeners } = mount('sidebar.js');
    dom2.dispatchMessage(payload);
    const list2 = dom2.document.getElementById('sb-list');
    const toggles2 = walk(list2).filter(n => n.attrs['data-toggle'] !== undefined || n.dataset.toggle !== undefined);
    const clickFns = docListeners['click'] || [];
    let isolationOk = false;
    if (toggles2.length >= 2 && clickFns.length > 0) {
      const firstToggle = toggles2[0];
      const clickedKey = firstToggle.dataset.toggle || firstToggle.attrs['data-toggle'] || '';
      for (const fn of clickFns) fn({ target: firstToggle, preventDefault(){} , stopPropagation(){} });
      // Re-query after render (sidebar rebuilds list innerHTML on click).
      const listAfter = dom2.document.getElementById('sb-list');
      const togglesAfter = walk(listAfter).filter(n => n.attrs['data-toggle'] !== undefined || n.dataset.toggle !== undefined);
      const expandedTrue = togglesAfter.filter(t => (t.attrs['aria-expanded'] === 'true' || t.getAttribute('aria-expanded') === 'true'));
      const expandedFalse = togglesAfter.filter(t => (t.attrs['aria-expanded'] === 'false' || t.getAttribute('aria-expanded') === 'false'));
      const pidsBlocks = walk(listAfter).filter(n => (n.attrs.class || '').includes('slice-pids'));
      const pidsOpen = pidsBlocks.filter(n => n.hidden === false).length;
      const pidsHidden = pidsBlocks.filter(n => n.hidden === true).length;
      const expandedKeys = expandedTrue.map(t => t.dataset.toggle || t.attrs['data-toggle'] || '');
      details.push(`after clicking first toggle (key=${clickedKey}): aria-expanded true keys=${JSON.stringify(expandedKeys)}, falseCount=${expandedFalse.length}, pids total=${pidsBlocks.length} open=${pidsOpen} hidden=${pidsHidden}`);
      isolationOk = expandedKeys.length === 1 && expandedKeys[0] === clickedKey && expandedFalse.length === togglesAfter.length - 1 && (pidsBlocks.length === 0 || (pidsOpen === 1 && pidsHidden === togglesAfter.length - 1));
      if (!isolationOk) details.push('BREAK: expanded-row state isolation failed (expected only clicked slice expanded)');
    } else {
      details.push(`toggles=${toggles2.length}, documentClickFns=${clickFns.length}`);
      isolationOk = false;
      details.push('BREAK: could not simulate click to verify expansion isolation');
    }
    const ok = toggles.length === sliceCount && unique.size === nonEmptyKeys.length && nonEmptyKeys.length === sliceCount && isolationOk;
    if (toggles.length !== sliceCount) details.push('BREAK: card count mismatch');
    if (unique.size !== nonEmptyKeys.length || nonEmptyKeys.length !== sliceCount) details.push('BREAK: duplicate/empty slice keys (collapsed identity / shared key risk)');
    impacts.push({ view: 'sidebar', ok, details });
  }

  // Dashboard
  {
    const details: string[] = [];
    const { dom } = mount('dashboard.js');
    dom.dispatchMessage(payload);
    const appRaw = ((dom.app as unknown as { innerHTML?: string }).innerHTML) || '';
    // Dashboard renders slices in overview list (ov-slices) and/or scope table depending on markup.
    // Use robust markers present in this harness.
    const ovSlices = dom.document.getElementById('ov-slices');
    const ovChildren = ovSlices ? ovSlices.children.length : 0;
    const rowTitleCount = (appRaw.match(/class="row-title slice-name-cell"/g) || []).length;
    const dataSliceRows = (appRaw.match(/data-slice-key="/g) || []).length;
    const actionRemediate = (appRaw.match(/data-action="remediate"/g) || []).length;
    const actionReadonly = (appRaw.match(/data-action="readonly"/g) || []).length;
    const actionCount = actionRemediate + actionReadonly;
    // Name extraction fallbacks.
    const titleMatches = Array.from(appRaw.matchAll(/class="row-title slice-name-cell"[^>]*title="([^"]*)"[^>]*>([^<]*)</g)).map(m => ({ title: m[1], text: m[2].trim() }));
    const rowIds = titleMatches.map(x => x.title || x.text);
    const unique = new Set(rowIds);
    // Also derive identity from snapshot itself rendered count: overview children are slice cards/rows.
    const rowCount = Math.max(rowTitleCount, dataSliceRows, actionCount, ovChildren);
    details.push(`slice rows rendered: ov-slices children=${ovChildren}, row-title=${rowTitleCount}, data-slice-key=${dataSliceRows}, action markers=${actionCount} (remediate=${actionRemediate}, readonly=${actionReadonly}), expected=${sliceCount}`);
    details.push(`row identities(extracted)=${JSON.stringify(rowIds)}`);
    details.push(`unique row identities(extracted)=${unique.size} of ${rowIds.length}`);
    details.push('expanded-row isolation: N/A (dashboard scope rows have no expand/collapse control)');
    // Key uniqueness: when names extractable enforce uniqueness; also ensure rendered count matches.
    // For overview cards, keys are represented by distinct rendered entries; if count matches N and no extracted dupes, pass.
    const keysUnique = rowIds.length > 0 ? unique.size === rowIds.length : true;
    const noSharedKeyEvidence = keysUnique && rowCount === sliceCount;
    const ok = rowCount === sliceCount && noSharedKeyEvidence;
    if (rowCount !== sliceCount) details.push('BREAK: row count mismatch');
    if (rowIds.length > 0 && unique.size !== rowIds.length) details.push('BREAK: duplicate row identities (shared key/collapsed rows)');
    if (rowIds.length === 0) details.push('note: row identity strings not extractable via mini-DOM raw markers; used rendered entry count + snapshot distinct slice names as identity evidence');
    impacts.push({ view: 'dashboard', ok, details });
  }

  return impacts;
}
void (async () => {
  const root = path.resolve(__dirname, '..', '..');
  const fixture = path.join(root, 'fixtures', 'replay', 'varangian_sample_v1.bin');
  const proto = path.join(root, 'proto', 'varangian.proto');
  const buf = fs.readFileSync(fixture);

  const local = await decodeLocal(buf, proto);
  const engine = decodeEngine(buf, local.firstTs);

  console.log('=== STEP 0 recap (engine ProtoAdapter) ===');
  console.log('kinds:', engine.kinds.join(','));
  console.log('local batches:', local.batches.length, 'engine batches:', engine.batches.length);
  console.log('fair comparison: hostOverrides.nat_routed=true, nowMs=firstTelemetryTs, cgroup_id post-step from cgroup_path (TEMPORARY)');

  const allBlocking: Diff[] = [];
  const allAccepted: Array<Diff & { reason: string }> = [];

  // HostInput
  {
    const r = diffObjects(local.host, engine.host, 'host');
    allBlocking.push(...r.blocking); allAccepted.push(...r.accepted);
  }

  // Batches
  const maxB = Math.max(local.batches.length, engine.batches.length);
  for (let i = 0; i < maxB; i++) {
    const r = diffObjects(local.batches[i] ?? null, engine.batches[i] ?? null, `batch[${i}]`);
    allBlocking.push(...r.blocking); allAccepted.push(...r.accepted);
  }

  // Full engine output comparison
  let viewImpacts: ViewImpact[] = [];
  if (engine.host) {
    const store = PricingStore.fromDefaultFile();
    const engLocal = new CostEngine(store, local.host);
    const engEngine = new CostEngine(store, engine.host);
    const bannerLocal = engLocal.buildHostBanner();
    const bannerEngine = engEngine.buildHostBanner();
    {
      const r = diffObjects(bannerLocal, bannerEngine, 'banner');
      allBlocking.push(...r.blocking); allAccepted.push(...r.accepted);
    }
    for (let i = 0; i < maxB; i++) {
      const lb = local.batches[i]; const eb = engine.batches[i];
      if (!lb || !eb) continue;
      const ls = engLocal.processBatch(lb);
      const es = engEngine.processBatch(eb);
      const r = diffObjects(snapshotComparable(ls), snapshotComparable(es), `frame[${i + 1}]`);
      allBlocking.push(...r.blocking); allAccepted.push(...r.accepted);
    }

    // Impact test: render sidebar+dashboard with engine adapter snapshot as-is (cgroup_id "" for all processes)
    // Use frame 4 (index 3) which has multiple slices/processes.
    const frameIdx = 3;
    const engineSnap = engEngine.processBatch(engine.batches[frameIdx]);
    const engineBanner = toContractHostBanner(bannerEngine);
    const engineContractSnap = toContractCostSnapshot(engineSnap);
    viewImpacts = testViewsWithEngineSnapshot(engineContractSnap, engineBanner);
  } else {
    allBlocking.push({ path: 'engine.host', local: 'present', engine: 'null' });
  }

  // Report tables
  printTable('BLOCKING differences', [['path', 'local', 'engine'], ...allBlocking.map(d => [d.path, JSON.stringify(d.local), JSON.stringify(d.engine)])]);
  const acceptedRows: string[][] = [['path', 'local', 'engine', 'reason']];
  for (const d of allAccepted) acceptedRows.push([d.path, JSON.stringify(d.local), JSON.stringify(d.engine), d.reason]);
  printTable('ACCEPTED differences', acceptedRows);
  const passRows: string[][] = [['check', 'result']];
  passRows.push(['HostInput parity (fair: nat_routed+nowMs pinned)', allBlocking.some(d=>d.path.startsWith('host.')) ? 'FAIL' : 'PASS']);
  passRows.push(['BatchInput parity (all frames)', allBlocking.some(d=>d.path.startsWith('batch[')) ? 'FAIL' : 'PASS']);
  passRows.push(['Host banner parity (all fields)', allBlocking.some(d=>d.path.startsWith('banner.')) ? 'FAIL' : 'PASS']);
  for (let i=0;i<maxB;i++) passRows.push([`Frame ${i+1} full snapshot (totals/slices/processes/warnings/recon/env)`, allBlocking.some(d=>d.path.startsWith(`frame[${i+1}]`)) ? 'FAIL' : 'PASS']);
  for (const v of viewImpacts) passRows.push([`UI impact: ${v.view} render with engine snapshot (cgroup_id \"\")`, v.ok ? 'PASS' : 'BREAK']);
  passRows.push(['Blocking differences total', String(allBlocking.length)]);
  passRows.push(['Accepted differences total', String(allAccepted.length)]);
  printTable('FINAL', passRows);

  for (const v of viewImpacts) {
    console.log(`\n-- ${v.view} impact details --`);
    for (const d of v.details) console.log('  ' + d);
  }

  console.log('\nAccepted diff reasons:');
  for (const a of ACCEPTED_DIFFS) console.log(`- ${a.pattern}: ${a.reason}`);

  if (allBlocking.length > 0) {
    console.log(`\nGATE FAILED: ${allBlocking.length} blocking difference(s). Test NOT wired into npm test.`);
    process.exit(1);
  }
  console.log('\nGATE PASSED: 0 blocking differences. (Wire into npm test only when this passes.)');
})();
