// eslint-disable-next-line @typescript-eslint/no-var-requires
import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { MockTransport, type DaemonMessage, type RemediateParams } from './src/transport';
import { loadRates } from './src/prices';
import { estimate, summarize } from './src/estimator';
// Contract v1.0 adapter: the ONLY place legacy estimator fields are mapped to
// docs/FRONTEND-OUTPUT-CONTRACT.md shapes. Webviews/editors consume its output.
import * as contract from './src/mock-contract';
import { ReplaySource } from './src/replay/replaySource';
import type { ReplayMessage } from './src/replay/replaySource';
import { MISSING_FROM_ENGINE } from './src/replay/contractCheck';
import cfg = require('./src/config');
import type {
  HostProfile,
  HostRate,
  PriceRates,
  TelemetryBatch,
  EstimateRec,
  Summary
} from './src/estimator';

interface PendingRemediation {
  slice: string;
  action: RemediationAction;
  eventId: string;
  timeoutHandle: NodeJS.Timeout;
}

interface ExtensionState extends contract.ContractState {
  connected: boolean;
  isMock: boolean;
  connState: ConnectionState;
  retryInMs: number | null;
  profile: HostProfile | null;
  rate: HostRate | null;
  rates: PriceRates | null;
  batch: TelemetryBatch | null;
  recs: EstimateRec[];
  summary: Summary | null;
  history: HistoryPoint[];
  log: LogEntry[];
  bad: number;
  droppedFrames: number;
  seqGaps: number;
  lastSeq: number | null;
  host_banner: HostBanner | null;
  contract_snapshot: CostSnapshot | null;
  audit: RemediationEvent[];
  nextEventId: number;
  pending: Map<number, PendingRemediation>;
  nextId: number;
  retryTimer?: NodeJS.Timeout;
  manualClose?: boolean;
}

interface RemediateArg {
  cgroup_path?: string;
  slice?: string;
  action?: RemediationAction;
}

type EditorState = 'live' | 'anom' | 'none' | 'muted' | 'paused';

// Everything lives in RAM, including the opening handshake (S.profile).
const S: ExtensionState = {
  connected: false, isMock: false, dataSource: 'mock', missingFromEngine: [], connState: 'disconnected', retryInMs: null,
  profile: null, rate: null, rates: null,
  batch: null, recs: [], summary: null, history: [], log: [], bad: 0,
  droppedFrames: 0, seqGaps: 0, lastSeq: null,
  host_banner: null, contract_snapshot: null,
  audit: [], nextEventId: 1, pending: new Map(), nextId: 1
};

type DataSourceMode = 'mock' | 'replay';

let transport: MockTransport | undefined;
let replay: ReplaySource | undefined;
let panel: vscode.WebviewPanel | undefined;
let sidebarProvider: LazyWebviewProvider;
let panelProvider: LazyWebviewProvider;
let status: vscode.StatusBarItem;
let deco: vscode.TextEditorDecorationType;
let diags: vscode.DiagnosticCollection;
let codeLens: VarangianCodeLens | undefined;
let ext: vscode.ExtensionContext;
let shellTemplate = '';
let paintTimer: NodeJS.Timeout | null = null;
let lastDashboardTab: DashboardTab = 'overview';
const WEBVIEW_OUT = path.join('build', 'webview', 'media');
const webviewRoots = (): vscode.Uri[] => [
  vscode.Uri.file(path.join(ext.extensionPath, 'media')),
  vscode.Uri.file(path.join(ext.extensionPath, WEBVIEW_OUT))
];
const lineDeco: Record<EditorState, vscode.TextEditorDecorationType> = {} as Record<EditorState, vscode.TextEditorDecorationType>;
let output: vscode.OutputChannel | undefined;

function logLine(msg: string): void {
  const line = `[${clock()}] ${msg}`;
  console.log(line);
  if (output) output.appendLine(line);
}

const STATE_STYLE: Record<EditorState, { fg: string; border: string }> = {
  live:   { fg: 'editorInlayHint.foreground', border: 'textLink.foreground' },
  anom:   { fg: 'editorWarning.foreground',    border: 'editorWarning.foreground' },
  none:   { fg: 'editorInlayHint.foreground',  border: 'descriptionForeground' },
  muted:  { fg: 'disabledForeground',          border: 'descriptionForeground' },
  paused: { fg: 'editorInlayHint.foreground',  border: 'disabledForeground' }
};

const usd = (n: unknown) => '$' + Number(n || 0).toFixed(4);
const usdMo = (n: unknown) => '$' + Number(n || 0).toFixed(2);
const clock = () => new Date().toTimeString().slice(0, 8);

// Contract slices are matched by path / name; the transport still wants the
// cgroup slice relative to /sys/fs/cgroup.
const normSlice = (p: unknown) => String(p || '').replace(/^\/sys\/fs\/cgroup\//, '').replace(/^\/+/, '');
const matchSlice = (slices: readonly Slice[], token: string): Slice | undefined => {
  const t = normSlice(token);
  return slices.find(g =>
    g.cgroup_path === token || g.cgroup_path === '/' + t ||
    g.slice_name === t || g.slice_name === token ||
    g.cgroup_path.endsWith('/' + t) || g.cgroup_id === token
  );
};

function dataSourceMode(): DataSourceMode {
  const v = vscode.workspace.getConfiguration('varangian').get<string>('dataSource', 'mock');
  return v === 'replay' ? 'replay' : 'mock';
}

function demoState(): DemoState {
  return transport && typeof transport.getDemoState === 'function'
    ? transport.getDemoState() : { spike: false, overrides: {} };
}

function addLog(kind: string, text: string): void {
  S.log.unshift({ t: clock(), kind, text });
  if (S.log.length > 30) S.log.pop();
}

// ---------- transport ----------
function disconnectActiveSource(): void {
  if (transport) { transport.removeAllListeners(); transport.disconnect(); transport = undefined; }
  if (replay) { replay.removeAllListeners(); replay.disconnect(); replay = undefined; }
}

function onReplayMessage(m: ReplayMessage): void {
  if (m.type === 'host_banner') {
    S.host_banner = m.host_banner;
    S.profile = null;
    S.rate = null;
    S.rates = null;
    S.dataSource = 'replay';
    S.missingFromEngine = MISSING_FROM_ENGINE;
    if (!S.contract_snapshot) S.contract_snapshot = contract.buildCostSnapshot(S, cfg, m.host_banner);
    logLine(`Replay banner emitted (instance_type=${m.host_banner.instance_type}, discovery_mode=${m.host_banner.discovery_mode})`);
    pushAll();
    return;
  }
  S.host_banner = m.host_banner;
  S.contract_snapshot = m.cost_snapshot;
  S.dataSource = 'replay';
  S.missingFromEngine = MISSING_FROM_ENGINE;
  S.batch = null;
  S.recs = [];
  S.summary = null;
  S.seqGaps = m.cost_snapshot.connection.seq_gaps;
  S.droppedFrames = m.cost_snapshot.connection.dropped_frames;
  S.bad = m.cost_snapshot.connection.malformed_lines;
  const t = m.cost_snapshot.totals.workloads_only;
  const c = t as unknown as { compute_usd_hr: number; memory_usd_hr: number; storage_usd_hr: number; network_usd_hr: number };
  S.history.push({
    t: m.cost_snapshot.timestamp_ms,
    compute: c.compute_usd_hr,
    memory: c.memory_usd_hr,
    storage: c.storage_usd_hr,
    network: c.network_usd_hr,
    anomaly: m.cost_snapshot.warnings.some((w: { severity: string }) => w.severity !== 'info')
  });
  if (S.history.length > 60) S.history.shift();
  if (m.cost_snapshot.seq % 5 === 0) {
    logLine(`Replay snapshot pushed (seq=${m.cost_snapshot.seq}, workload $/hr=${m.cost_snapshot.totals.workloads_only.direct_usd_hr.toFixed(4)})`);
  }
  pushAll();
}

function connectMock(): void {
  S.dataSource = 'mock';
  S.missingFromEngine = [];
  transport = new MockTransport();
  S.isMock = !!transport.isMock;
  transport.on('message', onMessage);
  transport.on('bad-line', () => { S.bad++; });
  transport.on('closed', () => {
    S.connected = false;
    S.connState = S.manualClose ? 'disconnected' : 'reconnecting';
    S.retryInMs = S.manualClose ? null : 3000;
    S.manualClose = false;
    S.pending.clear();
    for (const ev of S.audit) {
      if (ev.status === 'pending') {
        ev.status = 'timeout';
        ev.rejection_reason = `No RemediationAck within ${ev.timeout_ms} ms (stream closed)`;
      }
    }
    addLog('DISCONNECTED', S.connState === 'reconnecting' ? 'Daemon unreachable - retrying in 3s' : 'Daemon disconnected');
    pushAll();
    clearTimeout(S.retryTimer);
    if (S.connState === 'reconnecting') S.retryTimer = setTimeout(connect, 3000);
  });
  S.connected = true;
  S.connState = 'connected';
  S.retryInMs = null;
  S.manualClose = false;
  addLog('CONNECTED', 'Opened mock stream to /run/varangian/daemon.sock');
  logLine('Mock source connected');
  transport.connect();
  pushAll();
}

function connect(): void {
  clearTimeout(S.retryTimer);
  disconnectActiveSource();
  S.pending.clear();
  S.bad = 0;
  S.droppedFrames = 0;
  S.seqGaps = 0;
  S.lastSeq = null;

  const mode = dataSourceMode();
  if (mode === 'replay') {
    const fixturePath = path.join(ext.extensionPath, 'fixtures', 'replay', 'varangian_sample_v1.bin');
    const protoPath = path.join(ext.extensionPath, 'proto', 'varangian.proto');
    logLine(`data source=replay fixture=${fixturePath} proto=${protoPath}`);
    try {
      S.isMock = false;
      replay = new ReplaySource({ fixturePath, protoPath });
      replay.on('message', onReplayMessage);
      replay.on('end', () => { addLog('REPLAY', 'Replay ended'); pushAll(); });
      addLog('CONNECTING', 'Loading replay fixture (proto to cost engine)');
      void replay.connect().then(() => {
        S.connected = true;
        S.connState = 'connected';
        S.retryInMs = null;
        S.manualClose = false;
        addLog('CONNECTED', 'Opened replay fixture (proto to cost engine)');
        logLine('Replay source connected');
        pushAll();
      }).catch((e: unknown) => {
        const detail = e instanceof Error ? `${e.message}${e.stack ? `\n${e.stack}` : ''}` : String(e);
        logLine(`Replay load failed; falling back to mock. ${detail}`);
        addLog('ERROR', 'Replay load failed; falling back to mock: ' + (e instanceof Error ? e.message : String(e)));
        void vscode.window.showErrorMessage('Varangian replay failed; falling back to mock. See "Varangian" output for details.');
        disconnectActiveSource();
        connectMock();
      });
      pushAll();
      return;
    } catch (e: unknown) {
      const detail = e instanceof Error ? `${e.message}${e.stack ? `\n${e.stack}` : ''}` : String(e);
      logLine(`Replay initialization failed; falling back to mock. ${detail}`);
      addLog('ERROR', 'Replay init failed; falling back to mock: ' + (e instanceof Error ? e.message : String(e)));
      void vscode.window.showErrorMessage('Varangian replay init failed; falling back to mock. See "Varangian" output for details.');
      disconnectActiveSource();
      // fall through to mock
    }
  }

  logLine(`data source=mock`);
  connectMock();
}

function disconnect(): void {
  clearTimeout(S.retryTimer);
  S.manualClose = true;
  S.connState = 'disconnected';
  S.retryInMs = null;
  if (transport) transport.disconnect();
  else pushAll();
}

function toggleDemoSpike(on?: boolean): void {
  if (!transport || typeof transport.setDemoSpike !== 'function') return;
  const next = on != null ? !!on : !demoState().spike;
  transport.setDemoSpike(next);
  addLog('DEMO', next ? 'Injected Cross-AZ spike on postgresql.service' : 'Cleared forced Cross-AZ spike');
  pushAll();
}

function resetDemo(): void {
  if (!transport || typeof transport.resetDemo !== 'function') return;
  transport.resetDemo();
  addLog('DEMO', 'Reset mock remediations and demo spikes');
  pushAll();
}

function onMessage(m: DaemonMessage): void {
  if ('type' in m && m.type === 'HostProfile') {
    S.profile = m;
    loadRates(m).then(({ rate, rates }) => { S.rate = rate; S.rates = rates; pushAll(); })
      .catch((e: Error) => vscode.window.showErrorMessage('Varangian: price load failed: ' + e.message));
    pushAll();
  } else if ('type' in m && m.type === 'TelemetryBatch') {
    if (!S.rate || !S.rates) return;
    if (S.lastSeq != null && Number.isFinite(m.seq) && m.seq > S.lastSeq + 1) {
      S.seqGaps += m.seq - S.lastSeq - 1;
    }
    S.lastSeq = m.seq;
    S.batch = m;
    S.recs = estimate(m, S.rate, S.rates, cfg.energy);
    const summary = summarize(m, S.recs, S.rate, cfg.anomalies, cfg.hoursPerMonth);
    S.summary = summary;
    const cat = summary.totals.cat;
    S.history.push({
      t: m.ts_ms, compute: cat.compute, memory: cat.memory,
      storage: cat.storage, network: cat.network,
      anomaly: summary.anomalies.length > 0
    });
    if (S.history.length > 60) S.history.shift();
    pushAll();
  } else if ('jsonrpc' in m && m.jsonrpc === '2.0' && m.id != null) {
    const p = S.pending.get(m.id);
    S.pending.delete(m.id);
    const ev = p && S.audit.find(e => e.id === p.eventId);
    if (p) clearTimeout(p.timeoutHandle);
    if (m.result) {
      if (ev) Object.assign(ev, {
        status: 'applied', kernel_file: m.result.file, applied_value: m.result.applied,
        latency_ms: m.result.latency_ms, rejection_reason: null
      });
      addLog('ACK', `#${m.id} ${p ? p.action : ''} applied: ${m.result.file} = ${m.result.applied} (${m.result.latency_ms} ms)`);
      vscode.window.showInformationMessage(`Varangian: ${p ? p.action : 'action'} applied to ${p ? p.slice : 'target'}.`);
    } else {
      const error = m.error;
      if (ev) Object.assign(ev, {
        status: 'rejected', rejection_reason: error.message,
        latency_ms: error.latency_ms == null ? null : error.latency_ms
      });
      addLog('REJECTED', `#${m.id} ${error.message}${error.data ? ' (' + error.data.slice + ')' : ''}`);
      vscode.window.showWarningMessage('Varangian: command rejected, ' + error.message);
    }
    pushAll();
  }
}

// ---------- remediation ----------
function auditEvent(slice: string, tgid: number | null, action: RemediationAction, status: RemediationStatus = 'pending'): RemediationEvent {
  const ev = contract.buildRemediationEvent({
    id: 'rem-' + String(S.nextEventId++).padStart(3, '0'),
    target_cgroup_path: '/' + normSlice(slice),
    target_tgid: tgid,
    action,
    status
  });
  S.audit.unshift(ev);
  if (S.audit.length > 30) S.audit.pop();
  return ev;
}

async function remediate(arg?: string | RemediateArg): Promise<void> {
  if (!S.connected) { vscode.window.showWarningMessage('Varangian: daemon disconnected.'); return; }
  if (!transport) return;
  const snap = S.contract_snapshot;
  const slices = snap ? snap.slices : [];
  let target = typeof arg === 'string' ? arg : arg && (arg.cgroup_path || arg.slice);
  if (!target) {
    const pick = await vscode.window.showQuickPick(
      slices.map(g => ({
        label: g.cgroup_path,
        description: `${usd(g.direct_usd_hr)}/hr (${usdMo(g.projected_monthly_usd)}/mo) · ${g.scope}`
      })),
      { title: 'Choose a cgroup slice' }
    );
    if (!pick) return;
    target = pick.label;
  }
  const g = matchSlice(slices, target);
  const slice = normSlice(target);
  if (g && !g.remediable) {
    vscode.window.showWarningMessage(`Varangian: ${g.slice_name} is a denylisted system slice (target_protected).`);
    return;
  }
  const ACTIONS: RemediationAction[] = ['ThrottleCpu', 'ThrottleMemory', 'ThrottleIo', 'KillCgroup'];
  const requested = arg && typeof arg === 'object' && !Array.isArray(arg) && arg.action != null && ACTIONS.includes(arg.action)
    ? arg.action : null;
  const choices: { label: string; action: RemediationAction }[] = [
    { label: 'Throttle CPU (cpu.max, 20% of one core)', action: 'ThrottleCpu' },
    { label: 'Throttle memory (memory.high, 256 MiB)', action: 'ThrottleMemory' },
    { label: 'Throttle I/O (io.max, 1,000 IOPS)', action: 'ThrottleIo' },
    { label: 'Kill cgroup (cgroup.kill, atomic)', action: 'KillCgroup' }
  ];
  const act = requested ? { action: requested } : await vscode.window.showQuickPick(choices, { title: 'Remediate ' + slice });
  if (!act) return;
  if (act.action === 'KillCgroup') {
    const ok = await vscode.window.showWarningMessage(
      `Kill every process in ${slice}? This writes cgroup.kill and cannot be undone.`,
      { modal: true }, 'Kill cgroup'
    );
    if (ok !== 'Kill cgroup') return;
  }

  // ThrottleIo is a contract v1.0 action the mock daemon does not implement yet.
  if (act.action === 'ThrottleIo') {
    auditEvent(slice, null, act.action, 'not_yet_implemented');
    addLog('NOT IMPLEMENTED', `remediate.enforce ${act.action} -> ${slice}`);
    vscode.window.showInformationMessage('Varangian: ThrottleIo is not implemented by the mock daemon yet.');
    pushAll();
    return;
  }

  const id = S.nextId++;
  const ev = auditEvent(slice, null, act.action, 'pending');
  const params: RemediateParams = { target: { cgroup: '/sys/fs/cgroup/' + slice }, action: act.action };
  if (act.action === 'ThrottleCpu') Object.assign(params, cfg.throttle);
  if (act.action === 'ThrottleMemory') params.high_bytes = cfg.memoryHighBytes;
  if (act.action === 'KillCgroup') params.atomic = true;
  const timeoutHandle = setTimeout(() => {
    if (!S.pending.has(id)) return;
    S.pending.delete(id);
    if (ev.status === 'pending') {
      ev.status = 'timeout';
      ev.rejection_reason = `No RemediationAck within ${ev.timeout_ms} ms`;
    }
    addLog('TIMEOUT', `#${id} ${ev.action} -> ${slice} (no ack in ${ev.timeout_ms} ms)`);
    pushAll();
  }, ev.timeout_ms);
  S.pending.set(id, { slice, action: act.action, eventId: ev.id, timeoutHandle });
  addLog('SENT', `#${id} remediate.enforce ${act.action} -> ${slice}`);
  transport.send({ jsonrpc: '2.0', id, method: 'remediate.enforce', params });
  pushAll();
}

// ---------- webview shell & visibility-gated IPC ----------
function renderShell(webview: vscode.Webview, view: string, scriptFile: string): string {
  const nonce = crypto.randomBytes(16).toString('base64');
  const mediaUri = (file: string) => webview.asWebviewUri(vscode.Uri.file(path.join(ext.extensionPath, 'media', file)));
  // Views are compiled from media/*.ts into the webview build folder.
  const viewUri = (file: string) => webview.asWebviewUri(vscode.Uri.file(path.join(ext.extensionPath, WEBVIEW_OUT, file)));
  return shellTemplate
    .split('{{nonce}}').join(nonce)
    .split('{{csp}}').join(webview.cspSource)
    .split('{{view}}').join(view)
    .split('{{themeUri}}').join(String(mediaUri('theme.css')))
    .split('{{coreUri}}').join(String(viewUri('ui-core.js')))
    .split('{{scriptUri}}').join(String(viewUri(scriptFile)));
}

function handleWebviewMsg(m: WebviewToHostMessage | undefined, replyFn: () => void): void {
  if (!m) return;
  switch (m.type) {
    case 'ready': replyFn(); break;
    case 'openConsole': openConsole(m.tab); break;
    case 'remediate': void remediate(m.slice); break;
    case 'connect': connect(); break;
    case 'disconnect': disconnect(); break;
    case 'demoSpike': toggleDemoSpike(m.on); break;
    case 'demoReset': resetDemo(); break;
    case 'export_focus':
      vscode.window.showInformationMessage('FOCUS export is provided by the engine (not connected in the prototype)');
      break;
  }
}

class LazyWebviewProvider {
  viewName: string;
  scriptFile: string;
  payloadKey: 'sidebar' | 'panel';
  _view: vscode.WebviewView | null;

  constructor(viewName: string, scriptFile: string, payloadKey: 'sidebar' | 'panel') {
    this.viewName = viewName;
    this.scriptFile = scriptFile;
    this.payloadKey = payloadKey;
    this._view = null;
  }
  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this._view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: webviewRoots()
    };
    webviewView.webview.html = renderShell(webviewView.webview, this.viewName, this.scriptFile);
    webviewView.webview.onDidReceiveMessage((m: unknown) => handleWebviewMsg(m as WebviewToHostMessage | undefined, () => this.post()));
    // Visibility-gated IPC: push a fresh snapshot immediately when revealed; stay silent while hidden.
    webviewView.onDidChangeVisibility(() => { if (webviewView.visible) this.post(); });
    webviewView.onDidDispose(() => { this._view = null; });
    logLine(`View resolved (${this.viewName})`);
    this.post();
  }
  post(payloads?: contract.ViewPayloads): void {
    if (!this._view || !this._view.visible) return;
    const p = payloads || contract.buildViewPayloads(S, cfg, demoState());
    this._view.webview.postMessage(p[this.payloadKey]());
  }
}

function postDashboard(payloads?: contract.ViewPayloads): void {
  if (!panel || !panel.visible) return;
  const p = payloads || contract.buildViewPayloads(S, cfg, demoState());
  panel.webview.postMessage(p.dashboard());
}

function openConsole(tab?: DashboardTab): void {
  if (tab) lastDashboardTab = tab;
  if (panel) {
    panel.reveal();
    if (tab) panel.webview.postMessage({ type: 'switchTab', tab });
    postDashboard();
    return;
  }
  // Omit retainContextWhenHidden to avoid holding idle Chromium RAM when the tab is hidden.
  panel = vscode.window.createWebviewPanel(
    'varangianConsole', 'Varangian: FinOps Studio',
    { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false },
    { enableScripts: true, localResourceRoots: webviewRoots() }
  );
  panel.webview.html = renderShell(panel.webview, 'dashboard', 'dashboard.js');
  panel.webview.onDidReceiveMessage((m: unknown) => handleWebviewMsg(m as WebviewToHostMessage | undefined, () => {
    if (lastDashboardTab && lastDashboardTab !== 'overview') {
      panel!.webview.postMessage({ type: 'switchTab', tab: lastDashboardTab });
    }
    postDashboard();
  }));
  panel.onDidChangeViewState(() => { if (panel && panel.visible) postDashboard(); });
  panel.onDidDispose(() => { panel = undefined; });
}

// ---------- status bar ----------
function updateStatus(): void {
  const snap = S.contract_snapshot;
  if (S.connected && snap && snap.slices.length) {
    const work = snap.totals.workloads_only;
    const sys = snap.totals.system_overhead;
    const env = snap.totals.environmental;
    const nWarn = snap.warnings.filter(w => w.severity !== 'info').length;
    status.text = `$(pulse) ${usd(work.direct_usd_hr)}/hr`;
    status.backgroundColor = nWarn ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    status.tooltip = [
      `Workload burn: ${usd(work.direct_usd_hr)}/hr · ${usdMo(work.projected_monthly_usd)}/mo`,
      `System overhead: ${usd(sys.direct_usd_hr)}/hr`,
      nWarn ? `${nWarn} active engine warning${nWarn > 1 ? 's' : ''}` : 'No active engine warnings',
      `Carbon: ${Number(env.gco2eq_hr || 0).toFixed(1)} gCO₂eq/hr · Water: ${Number(env.water_liters_hr || 0).toFixed(2)} L/hr`,
      'Click to open FinOps Studio'
    ].join('\n');
  } else if (S.connected) {
    status.text = '$(sync~spin) Waiting for telemetry';
    status.backgroundColor = undefined;
    status.tooltip = 'Connecting to host telemetry stream';
  } else {
    status.text = S.connState === 'reconnecting'
      ? '$(sync~spin) Varangian: Reconnecting'
      : '$(debug-disconnect) Varangian: Disconnected';
    status.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
    status.tooltip = S.connState === 'reconnecting'
      ? `Daemon offline — retrying in ${Math.ceil((S.retryInMs || 0) / 1000)}s`
      : 'Daemon offline — click to open FinOps Studio or reconnect';
  }
}

// ---------- editor UX: markers, decorations, diagnostics, CodeLens, Hover ----------
function findMarkers(doc: vscode.TextDocument): { line: vscode.TextLine; token: string }[] {
  const out: { line: vscode.TextLine; token: string }[] = [];
  for (let i = 0; i < doc.lineCount; i++) {
    const line = doc.lineAt(i);
    const m = /@varangian\s+(\S+)/.exec(line.text);
    if (m) out.push({ line, token: m[1] });
  }
  return out;
}

function sliceWarnings(snapshot: CostSnapshot | null, g: Slice): Warning[] {
  return ((snapshot && snapshot.warnings) || []).filter(w => w.slice &&
    (normSlice(w.slice) === normSlice(g.cgroup_path) || w.slice === g.cgroup_path || g.cgroup_path.endsWith('/' + normSlice(w.slice))));
}

function paintEditors(editors: readonly vscode.TextEditor[]): void {
  const snap = S.contract_snapshot;
  const slices = snap ? snap.slices : [];
  for (const ed of editors) {
    const pills: vscode.DecorationOptions[] = [];
    const ranges: Record<EditorState, vscode.Range[]> = { live: [], anom: [], none: [], muted: [], paused: [] };
    const docDiags: vscode.Diagnostic[] = [];

    for (const { line, token } of findMarkers(ed.document)) {
      const g = matchSlice(slices, token);
      const warns = g ? sliceWarnings(snap, g) : [];
      const hasAnom = warns.some(w => w.severity !== 'info');
      const state: EditorState = !S.connected ? 'paused'
        : !g ? 'none'
        : g.scope === 'system' ? 'muted'
        : hasAnom ? 'anom' : 'live';
      const env = g?.environmental;
      // When state is not paused/none, matchSlice found a slice, so g is defined.
      const text = state === 'paused' ? '\u00a0paused · daemon offline\u00a0'
        : state === 'none' ? '\u00a0no telemetry for this slice\u00a0'
        : hasAnom
          ? `\u00a0${usd(g!.direct_usd_hr)}/hr · ${usdMo(g!.projected_monthly_usd)}/mo · ${Number(env?.gco2eq_hr || 0).toFixed(1)} gCO₂e/hr · ⚠ ${warns[0].code}\u00a0`
          : `\u00a0${usd(g!.direct_usd_hr)}/hr · ${usdMo(g!.projected_monthly_usd)}/mo · ${Number(env?.gco2eq_hr || 0).toFixed(1)} gCO₂e/hr${g!.scope === 'system' ? ' · system' : ''}\u00a0`;
      const st = STATE_STYLE[state];
      ranges[state].push(line.range);
      pills.push({
        range: line.range,
        renderOptions: {
          after: {
            contentText: text, color: new vscode.ThemeColor(st.fg),
            backgroundColor: new vscode.ThemeColor('editorInlayHint.background'),
            margin: '0 0 0 1em', fontWeight: 'normal', fontStyle: 'normal'
          }
        }
      });

      if (S.connected && hasAnom) {
        for (const w of warns.filter(x => x.severity !== 'info')) {
          const d = new vscode.Diagnostic(line.range, `${w.code}: ${w.message}`, vscode.DiagnosticSeverity.Warning);
          d.source = 'Varangian FinOps';
          d.code = w.code;
          docDiags.push(d);
        }
      }
    }

    ed.setDecorations(deco, pills);
    for (const k of Object.keys(lineDeco) as EditorState[]) ed.setDecorations(lineDeco[k], ranges[k]);
    diags.set(ed.document.uri, docDiags);
  }
}

function schedulePaintForDoc(doc: vscode.TextDocument): void {
  if (paintTimer) clearTimeout(paintTimer);
  paintTimer = setTimeout(() => {
    const targets = vscode.window.visibleTextEditors.filter(e => e.document === doc);
    if (targets.length) paintEditors(targets);
    if (codeLens) codeLens.refresh();
  }, 150);
}

class VarangianCodeLens implements vscode.CodeLensProvider {
  _e: vscode.EventEmitter<void>;
  onDidChangeCodeLenses: vscode.Event<void>;
  constructor() { this._e = new vscode.EventEmitter<void>(); this.onDidChangeCodeLenses = this._e.event; }
  refresh(): void { this._e.fire(); }
  provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
    const lenses: vscode.CodeLens[] = [];
    const snap = S.contract_snapshot;
    const slices = snap ? snap.slices : [];
    for (const { line, token } of findMarkers(doc)) {
      const g = matchSlice(slices, token);
      if (!S.connected) {
        lenses.push(new vscode.CodeLens(line.range, { title: '$(debug-disconnect) Varangian offline — Connect', command: 'varangian.connect' }));
        continue;
      }
      if (!g) continue;
      const env = g.environmental;
      lenses.push(new vscode.CodeLens(line.range, {
        title: `$(graph) ${usd(g.direct_usd_hr)}/hr (${usdMo(g.projected_monthly_usd)}/mo) · ${Number(env.gco2eq_hr || 0).toFixed(1)} gCO₂eq/hr · ${Number(env.water_liters_hr || 0).toFixed(2)} L/hr`,
        command: 'varangian.openConsole'
      }));
      if (g.remediable) {
        lenses.push(new vscode.CodeLens(line.range, {
          title: '$(zap) Remediate',
          command: 'varangian.remediate',
          arguments: [g.cgroup_path]
        }));
        lenses.push(new vscode.CodeLens(line.range, {
          title: '$(dashboard) Throttle I/O (not yet implemented)',
          command: 'varangian.remediate',
          arguments: [{ slice: g.cgroup_path, action: 'ThrottleIo' }]
        }));
      } else {
        lenses.push(new vscode.CodeLens(line.range, {
          title: '$(lock) Protected system slice (target_protected)',
          command: 'varangian.openConsole'
        }));
      }
      const warns = sliceWarnings(snap, g).filter(w => w.severity !== 'info');
      if (warns.length) {
        lenses.push(new vscode.CodeLens(line.range, {
          title: `$(warning) ${warns[0].code}`,
          command: 'varangian.openConsole'
        }));
      }
    }
    return lenses;
  }
}

function provideHover(doc: vscode.TextDocument, pos: vscode.Position): vscode.Hover | null {
  const line = doc.lineAt(pos.line);
  const m = /@varangian\s+(\S+)/.exec(line.text);
  if (!m) return null;
  const snap = S.contract_snapshot;
  const slices = snap ? snap.slices : [];
  const g = matchSlice(slices, m[1]);
  const md = new vscode.MarkdownString('', true);
  md.isTrusted = true;
  if (!S.connected) {
    md.appendMarkdown(`**Project Varangian** — Daemon disconnected.\n\n[$(plug) Connect](command:varangian.connect)`);
    return new vscode.Hover(md, line.range);
  }
  if (!g) {
    md.appendMarkdown(`**Project Varangian** — No live telemetry matched \`${m[1]}\`.`);
    return new vscode.Hover(md, line.range);
  }
  const fullName = g.slice_name || g.cgroup_path;
  const shortName = fullName.replace(/^docker-([0-9a-f]{64})\.scope$/, (_m, hex: string) => `docker-${hex.slice(0, 12)}…`);
  md.appendMarkdown(`### $(shield) ${shortName}\n\n`);
  if (shortName !== fullName) md.appendMarkdown(`Full: \`${fullName}\`\n\n`);
  const warns = sliceWarnings(snap, g).filter(w => w.severity !== 'info');
  if (warns.length) {
    md.appendMarkdown(`$(warning) **${warns[0].code}** — ${warns[0].message}\n\n`);
  }
  md.appendMarkdown(`| Category | Hourly | Monthly (×730h) |\n| :--- | ---: | ---: |\n`);
  const catRows: [string, keyof CategoryTotals][] = [
    ['Compute', 'compute_usd_hr'],
    ['Memory', 'memory_usd_hr'],
    ['Storage', 'storage_usd_hr'],
    ['Network', 'network_usd_hr']
  ];
  for (const [label, key] of catRows) {
    const v = Number(g.categories[key] || 0);
    md.appendMarkdown(`| ${label} | \`${usd(v)}/hr\` | \`${usdMo(v * cfg.hoursPerMonth)}/mo\` |\n`);
  }
  md.appendMarkdown(`| **Total (direct)** | **\`${usd(g.direct_usd_hr)}/hr\`** | **\`${usdMo(g.projected_monthly_usd)}/mo\`** |\n`);
  md.appendMarkdown(`| Amortized (host share) | \`${usd(g.amortized_usd_hr)}/hr\` | \`${usdMo(g.amortized_usd_hr * cfg.hoursPerMonth)}/mo\` |\n\n`);
  const env = g.environmental;
  md.appendMarkdown(`GreenOps: \`${Number(env.gco2eq_hr || 0).toFixed(1)} gCO₂eq/hr\` · \`${Number(env.water_liters_hr || 0).toFixed(2)} L/hr\` · ${g.scope} scope\n\n`);
  if (g.remediable) {
    const remArg = encodeURIComponent(JSON.stringify([g.cgroup_path]));
    md.appendMarkdown(`[$(graph) Open FinOps Studio](command:varangian.openConsole) &nbsp;|&nbsp; [$(zap) Remediate Slice](command:varangian.remediate?${remArg})`);
  } else {
    md.appendMarkdown(`[$(graph) Open FinOps Studio](command:varangian.openConsole) &nbsp;|&nbsp; $(lock) Denylisted system slice (target_protected)`);
  }
  return new vscode.Hover(md, line.range);
}

// ---------- fan-out ----------
// Build the contract envelope once per tick so webviews, CodeLens, Hover and
// decorations all read the same host_banner / cost_snapshot / audit events.
function ensureContract(): void {
  // Replay source emits contract-shaped host_banner/cost_snapshot directly.
  // Do not overwrite them with the mock placeholder builder.
  if (!S.isMock && replay) return;
  S.host_banner = contract.buildHostBanner(S.profile, S.rate, S.rates, cfg);
  S.contract_snapshot = contract.buildCostSnapshot(S, cfg, S.host_banner);
}

function pushAll(): void {
  ensureContract();
  updateStatus();
  paintEditors(vscode.window.visibleTextEditors);
  if (codeLens) codeLens.refresh();
  const payloads = contract.buildViewPayloads(S, cfg, demoState());
  if (sidebarProvider) sidebarProvider.post(payloads);
  if (panelProvider) panelProvider.post(payloads);
  postDashboard(payloads);
}

export function activate(context: vscode.ExtensionContext): void {
  ext = context;
  output = vscode.window.createOutputChannel('Varangian');
  context.subscriptions.push(output);
  const mode = dataSourceMode();
  const replayFixture = path.join(ext.extensionPath, 'fixtures', 'replay', 'varangian_sample_v1.bin');
  const replayProto = path.join(ext.extensionPath, 'proto', 'varangian.proto');
  logLine(`Activating Varangian (extensionPath=${ext.extensionPath})`);
  logLine(`data source: ${mode} (fixture=${replayFixture}, proto=${replayProto})`);

  try {
    shellTemplate = fs.readFileSync(path.join(ext.extensionPath, 'media', 'console.html'), 'utf8');
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    logLine(`Failed to read console.html: ${msg}`);
    void vscode.window.showErrorMessage(`Varangian: failed to load UI template: ${msg}`);
    shellTemplate = '<html><body>Varangian UI template missing.</body></html>';
  }

  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  status.command = 'varangian.openConsole';
  status.show();

  diags = vscode.languages.createDiagnosticCollection('varangian');
  deco = vscode.window.createTextEditorDecorationType({});
  for (const k of Object.keys(STATE_STYLE) as EditorState[]) {
    const st = STATE_STYLE[k];
    lineDeco[k] = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: new vscode.ThemeColor('editor.lineHighlightBackground'),
      borderWidth: '0 0 0 2px', borderStyle: 'solid',
      borderColor: new vscode.ThemeColor(st.border)
    });
  }

  sidebarProvider = new LazyWebviewProvider('sidebar', 'sidebar.js', 'sidebar');
  panelProvider = new LazyWebviewProvider('panel', 'panel.js', 'panel');
  codeLens = new VarangianCodeLens();

  context.subscriptions.push(
    status, diags, deco,
    lineDeco.live, lineDeco.anom, lineDeco.none, lineDeco.muted, lineDeco.paused,
    vscode.window.registerWebviewViewProvider('varangian.sidebar', sidebarProvider),
    vscode.window.registerWebviewViewProvider('varangian.panel', panelProvider),
    vscode.languages.registerCodeLensProvider({ scheme: 'file' }, codeLens),
    vscode.languages.registerHoverProvider({ scheme: 'file' }, { provideHover }),
    vscode.commands.registerCommand('varangian.connect', connect),
    vscode.commands.registerCommand('varangian.disconnect', disconnect),
    vscode.commands.registerCommand('varangian.openConsole', openConsole),
    vscode.commands.registerCommand('varangian.remediate', remediate),
    vscode.commands.registerCommand('varangian.throttleIo', () => remediate({ action: 'ThrottleIo' })),
    vscode.commands.registerCommand('varangian.demoSpike', () => toggleDemoSpike()),
    vscode.commands.registerCommand('varangian.demoReset', resetDemo),
    vscode.window.onDidChangeVisibleTextEditors(eds => paintEditors(eds)),
    vscode.workspace.onDidChangeTextDocument(e => schedulePaintForDoc(e.document))
  );

  updateStatus();
  try {
    connect();
  } catch (e: unknown) {
    const detail = e instanceof Error ? `${e.message}${e.stack ? `\n${e.stack}` : ''}` : String(e);
    logLine(`Connect failed during activation: ${detail}`);
    void vscode.window.showErrorMessage('Varangian failed to start data source. See "Varangian" output for details.');
    try { disconnectActiveSource(); connectMock(); } catch (fallbackErr: unknown) {
      const msg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
      logLine(`Mock fallback also failed: ${msg}`);
    }
  }
}

export function deactivate(): void {
  if (paintTimer) clearTimeout(paintTimer);
  clearTimeout(S.retryTimer);
  for (const p of S.pending.values()) clearTimeout(p.timeoutHandle);
  disconnectActiveSource();
}







