const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { MockTransport } = require('./src/transport');
const { loadRates } = require('./src/prices');
const { estimate } = require('./src/estimator');
const cfg = require('./src/config');

// Everything lives in RAM, including the opening handshake (S.profile).
const S = { connected: false, profile: null, rate: null, rates: null, batch: null,
  recs: [], history: [], log: [], bad: 0, pending: new Map(), nextId: 1 };
let transport, panel, tree, status, deco, ext;
const lineDeco = {};
// Inline-note colour per state: live telemetry (green), slice not found (yellow), daemon offline (orange).
const STATE_STYLE = {
  live:   { c: 'charts.green',  rgb: '63,185,80' },
  none:   { c: 'charts.yellow', rgb: '227,179,65' },
  paused: { c: 'charts.orange', rgb: '240,136,62' }
};

const usd = n => '$' + n.toFixed(4);
const sum = (a, f) => a.reduce((x, r) => x + f(r), 0);
const clock = () => new Date().toTimeString().slice(0, 8);

function bySlice() {
  const m = new Map();
  for (const r of S.recs) {
    const g = m.get(r.slice) || { slice: r.slice, usd: 0, gco2: 0, water: 0, pids: [] };
    g.usd += r.usdPerHr; g.gco2 += r.gCO2PerHr; g.water += r.waterLPerHr; g.pids.push(r);
    m.set(r.slice, g);
  }
  return [...m.values()].sort((a, b) => b.usd - a.usd);
}

// ---------- transport ----------
function connect() {
  if (transport) { transport.removeAllListeners(); transport.disconnect(); }
  transport = new MockTransport();
  transport.on('message', onMessage);
  transport.on('bad-line', () => { S.bad++; });
  transport.on('closed', () => { S.connected = false; addLog('DISCONNECTED', 'Daemon unreachable (mock)'); pushAll(); });
  S.connected = true;
  addLog('CONNECTED', 'Opened mock stream to /run/varangian/daemon.sock');
  transport.connect();
  pushAll();
}

function onMessage(m) {
  if (m.type === 'HostProfile') {
    S.profile = m;
    loadRates(m).then(({ rate, rates }) => { S.rate = rate; S.rates = rates; pushAll(); })
      .catch(e => vscode.window.showErrorMessage('Varangian: price load failed: ' + e.message));
    pushAll();
  } else if (m.type === 'TelemetryBatch') {
    if (!S.rate) return;
    S.batch = m;
    S.recs = estimate(m, S.rate, S.rates, cfg.energy);
    const c = k => sum(S.recs, r => r.catHr[k]);
    S.history.push({ t: m.ts_ms, compute: c('compute'), memory: c('memory'), storage: c('storage'), network: c('network') });
    if (S.history.length > 60) S.history.shift();
    pushAll();
  } else if (m.jsonrpc === '2.0' && m.id != null) {
    const p = S.pending.get(m.id);
    S.pending.delete(m.id);
    if (m.result) {
      addLog('ACK', `#${m.id} ${p ? p.action : ''} applied: ${m.result.file} = ${m.result.applied} (${m.result.latency_ms} ms)`);
      vscode.window.showInformationMessage(`Varangian: ${p ? p.action : 'action'} applied to ${p ? p.slice : 'target'}.`);
    } else {
      addLog('REJECTED', `#${m.id} ${m.error.message}${m.error.data ? ' (' + m.error.data.slice + ')' : ''}`);
      vscode.window.showWarningMessage('Varangian: command rejected, ' + m.error.message);
    }
    pushAll();
  }
}

function addLog(kind, text) { S.log.unshift({ t: clock(), kind, text }); if (S.log.length > 30) S.log.pop(); }

// ---------- remediation ----------
async function remediate(arg) {
  if (!S.connected) { vscode.window.showWarningMessage('Varangian: daemon disconnected.'); return; }
  let slice = typeof arg === 'string' ? arg : arg && arg.slice;
  if (!slice) {
    const pick = await vscode.window.showQuickPick(bySlice().map(g => ({ label: g.slice, description: usd(g.usd) + '/hr' })), { title: 'Choose a cgroup slice' });
    if (!pick) return;
    slice = pick.label;
  }
  const act = await vscode.window.showQuickPick([
    { label: 'Throttle CPU (cpu.max, 20% of one core)', action: 'ThrottleCpu' },
    { label: 'Throttle memory (memory.high, 256 MiB)', action: 'ThrottleMemory' },
    { label: 'Kill cgroup (cgroup.kill, atomic)', action: 'KillCgroup' }
  ], { title: 'Remediate ' + slice });
  if (!act) return;
  if (act.action === 'KillCgroup') {
    const ok = await vscode.window.showWarningMessage(`Kill every process in ${slice}? This writes cgroup.kill and cannot be undone.`, { modal: true }, 'Kill cgroup');
    if (ok !== 'Kill cgroup') return;
  }
  const id = S.nextId++;
  const params = { target: { cgroup: '/sys/fs/cgroup/' + slice }, action: act.action };
  if (act.action === 'ThrottleCpu') Object.assign(params, cfg.throttle);
  if (act.action === 'ThrottleMemory') params.high_bytes = cfg.memoryHighBytes;
  if (act.action === 'KillCgroup') params.atomic = true;
  S.pending.set(id, { slice, action: act.action });
  addLog('SENT', `#${id} remediate.enforce ${act.action} -> ${slice}`);
  transport.send({ jsonrpc: '2.0', id, method: 'remediate.enforce', params });
  pushAll();
}

// ---------- tree view ----------
class Tree {
  constructor() { this._e = new vscode.EventEmitter(); this.onDidChangeTreeData = this._e.event; }
  refresh() { this._e.fire(); }
  getTreeItem(e) { return e; }
  getChildren(el) {
    if (el) return el.children || [];
    const items = [];
    if (!S.connected) {
      const w = new vscode.TreeItem('Daemon disconnected', vscode.TreeItemCollapsibleState.None);
      w.description = 'run “Varangian: Connect”';
      w.iconPath = new vscode.ThemeIcon('warning');
      items.push(w);
    }
    if (S.profile) {
      const i = S.profile.instance;
      const h = new vscode.TreeItem(`${i.type} · ${i.az}`, vscode.TreeItemCollapsibleState.None);
      h.description = i.region + (S.rate ? ` · ${usd(S.rate.usdHr)}/hr` : '');
      h.tooltip = 'Static host profile from the opening handshake (kept in RAM)';
      h.iconPath = new vscode.ThemeIcon('server');
      items.push(h);
    }
    for (const g of bySlice()) {
      const n = new vscode.TreeItem(g.slice, vscode.TreeItemCollapsibleState.Expanded);
      n.description = `${usd(g.usd)}/hr · ${g.gco2.toFixed(1)} gCO₂eq/hr`;
      n.contextValue = 'slice'; n.slice = g.slice;
      n.children = g.pids.map(r => {
        const p = S.batch.processes.find(x => x.pid === r.pid);
        const c = new vscode.TreeItem(`PID ${r.pid} (${r.comm})`, vscode.TreeItemCollapsibleState.None);
        const cpu = p ? p.cpu_ns / (S.batch.interval_ms * 1e6) * 100 : 0;
        c.description = `${cpu.toFixed(1)}% · ${p ? Math.round(p.rss_bytes / 1048576) : 0} MB · ${usd(r.usdPerHr)}/hr`;
        return c;
      });
      items.push(n);
    }
    return items;
  }
}

// ---------- status bar and inline decorations ----------
function updateStatus() {
  if (S.connected && S.recs.length) {
    status.text = `$(pulse) Varangian: ${usd(sum(S.recs, r => r.usdPerHr))}/hr · ${sum(S.recs, r => r.gCO2PerHr).toFixed(1)} gCO₂eq/hr`;
    status.backgroundColor = undefined;
  } else if (S.connected) {
    status.text = '$(sync~spin) Varangian: waiting for telemetry';
    status.backgroundColor = undefined;
  } else {
    status.text = '$(debug-disconnect) Varangian: Disconnected';
    status.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
  }
}

function paint() {
  const groups = bySlice();
  for (const ed of vscode.window.visibleTextEditors) {
    const pills = [], ranges = { live: [], none: [], paused: [] };
    for (let i = 0; i < ed.document.lineCount; i++) {
      const line = ed.document.lineAt(i);
      const m = /@varangian\s+(\S+)/.exec(line.text);
      if (!m) continue;
      const g = groups.find(x => x.slice === m[1] || x.slice.endsWith(m[1]));
      const state = !S.connected ? 'paused' : g ? 'live' : 'none';
      const text = state === 'paused' ? '\u00a0⚠ telemetry paused (daemon offline)\u00a0'
        : state === 'live' ? `\u00a0◆ ${usd(g.usd)}/hr · ${g.gco2.toFixed(1)} gCO₂eq/hr · ${g.water.toFixed(2)} L/hr\u00a0`
        : '\u00a0◆ no telemetry for this slice\u00a0';
      const st = STATE_STYLE[state];
      ranges[state].push(line.range);
      pills.push({ range: line.range, renderOptions: { after: {
        contentText: text, color: new vscode.ThemeColor(st.c),
        backgroundColor: `rgba(${st.rgb},0.14)`, border: `1px solid rgba(${st.rgb},0.55)`,
        margin: '0 0 0 1.5em', fontWeight: '600', fontStyle: 'normal' } } });
    }
    ed.setDecorations(deco, pills);
    for (const k of Object.keys(lineDeco)) ed.setDecorations(lineDeco[k], ranges[k]);
  }
}

// ---------- webview ----------
function buildState() {
  return { connected: S.connected, profile: S.profile && S.profile.instance, rate: S.rate,
    intervalMs: S.batch && S.batch.interval_ms, ts: S.batch && S.batch.ts_ms,
    procs: S.batch ? S.batch.processes : [], recs: S.recs, history: S.history, log: S.log, energy: cfg.energy };
}
function postState() { if (panel) panel.webview.postMessage(buildState()); }

function openConsole() {
  if (panel) { panel.reveal(); return; }
  panel = vscode.window.createWebviewPanel('varangianConsole', 'Varangian: Telemetry Console',
    { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false }, { enableScripts: true, retainContextWhenHidden: true });
  const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
  panel.webview.html = fs.readFileSync(path.join(ext.extensionPath, 'media', 'console.html'), 'utf8')
    .split('{{nonce}}').join(nonce).split('{{csp}}').join(panel.webview.cspSource);
  panel.webview.onDidReceiveMessage(m => {
    if (m.type === 'ready') postState();
    else if (m.type === 'remediate') remediate(m.slice);
    else if (m.type === 'connect') connect();
  });
  panel.onDidDispose(() => { panel = undefined; });
}

function pushAll() { tree.refresh(); updateStatus(); paint(); postState(); }

function activate(context) {
  ext = context;
  tree = new Tree();
  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  status.command = 'varangian.openConsole';
  status.show();
  deco = vscode.window.createTextEditorDecorationType({});
  for (const k of Object.keys(STATE_STYLE)) {
    const st = STATE_STYLE[k];
    lineDeco[k] = vscode.window.createTextEditorDecorationType({
      isWholeLine: true, backgroundColor: `rgba(${st.rgb},0.08)`,
      borderWidth: '0 0 0 3px', borderStyle: 'solid', borderColor: new vscode.ThemeColor(st.c) });
  }
  context.subscriptions.push(status, deco, lineDeco.live, lineDeco.none, lineDeco.paused,
    vscode.window.createTreeView('varangian.cgroups', { treeDataProvider: tree }),
    vscode.commands.registerCommand('varangian.connect', connect),
    vscode.commands.registerCommand('varangian.disconnect', () => { if (transport) transport.disconnect(); }),
    vscode.commands.registerCommand('varangian.openConsole', openConsole),
    vscode.commands.registerCommand('varangian.remediate', remediate),
    vscode.window.onDidChangeVisibleTextEditors(paint),
    vscode.workspace.onDidChangeTextDocument(paint));
  updateStatus();
  connect();
}

function deactivate() { if (transport) transport.disconnect(); }
module.exports = { activate, deactivate };
