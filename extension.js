const vscode = require('vscode');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { MockTransport } = require('./src/transport');
const { loadRates } = require('./src/prices');
const { estimate, summarize, buildViewPayloads } = require('./src/estimator');
const cfg = require('./src/config');

// Everything lives in RAM, including the opening handshake (S.profile).
const S = {
  connected: false, isMock: false, profile: null, rate: null, rates: null,
  batch: null, recs: [], summary: null, history: [], log: [], bad: 0,
  pending: new Map(), nextId: 1
};

let transport, panel, sidebarProvider, panelProvider, status, deco, diags, codeLens, ext;
let shellTemplate = '';
let paintTimer = null;
let lastDashboardTab = 'overview';
const lineDeco = {};

const STATE_STYLE = {
  live:   { fg: 'editorInlayHint.foreground', border: 'textLink.foreground' },
  anom:   { fg: 'editorWarning.foreground',    border: 'editorWarning.foreground' },
  none:   { fg: 'editorInlayHint.foreground',  border: 'descriptionForeground' },
  paused: { fg: 'editorInlayHint.foreground',  border: 'disabledForeground' }
};

const usd = n => '$' + Number(n || 0).toFixed(4);
const usdMo = n => '$' + Number(n || 0).toFixed(2);
const clock = () => new Date().toTimeString().slice(0, 8);
const matchSlice = (slices, token) => slices.find(g => g.slice === token || g.slice.endsWith('/' + token));

function demoState() {
  return transport && typeof transport.getDemoState === 'function'
    ? transport.getDemoState() : { spike: false, overrides: {} };
}

function addLog(kind, text) {
  S.log.unshift({ t: clock(), kind, text });
  if (S.log.length > 30) S.log.pop();
}

// ---------- transport ----------
function connect() {
  if (transport) { transport.removeAllListeners(); transport.disconnect(); }
  S.pending.clear();
  transport = new MockTransport();
  S.isMock = !!transport.isMock;
  transport.on('message', onMessage);
  transport.on('bad-line', () => { S.bad++; });
  transport.on('closed', () => {
    S.connected = false;
    S.pending.clear();
    addLog('DISCONNECTED', 'Daemon unreachable (mock)');
    pushAll();
  });
  S.connected = true;
  addLog('CONNECTED', 'Opened mock stream to /run/varangian/daemon.sock');
  transport.connect();
  pushAll();
}

function disconnect() {
  if (transport) transport.disconnect();
}

function toggleDemoSpike(on) {
  if (!transport || typeof transport.setDemoSpike !== 'function') return;
  const next = on != null ? !!on : !demoState().spike;
  transport.setDemoSpike(next);
  addLog('DEMO', next ? 'Injected Cross-AZ spike on postgresql.service' : 'Cleared forced Cross-AZ spike');
  pushAll();
}

function resetDemo() {
  if (!transport || typeof transport.resetDemo !== 'function') return;
  transport.resetDemo();
  addLog('DEMO', 'Reset mock remediations and demo spikes');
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
    S.summary = summarize(m, S.recs, S.rate, cfg.anomalies, cfg.hoursPerMonth);
    const cat = S.summary.totals.cat;
    S.history.push({
      t: m.ts_ms, compute: cat.compute, memory: cat.memory,
      storage: cat.storage, network: cat.network,
      anomaly: S.summary.anomalies.length > 0
    });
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

// ---------- remediation ----------
async function remediate(arg) {
  if (!S.connected) { vscode.window.showWarningMessage('Varangian: daemon disconnected.'); return; }
  let slice = typeof arg === 'string' ? arg : arg && arg.slice;
  if (!slice) {
    const slices = S.summary ? S.summary.slices : [];
    const pick = await vscode.window.showQuickPick(
      slices.map(g => ({ label: g.slice, description: `${usd(g.usdHr)}/hr (${usdMo(g.usdMo)}/mo)` })),
      { title: 'Choose a cgroup slice' }
    );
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
    const ok = await vscode.window.showWarningMessage(
      `Kill every process in ${slice}? This writes cgroup.kill and cannot be undone.`,
      { modal: true }, 'Kill cgroup'
    );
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

// ---------- webview shell & visibility-gated IPC ----------
function renderShell(webview, view, scriptFile) {
  const nonce = crypto.randomBytes(16).toString('base64');
  const mediaUri = file => webview.asWebviewUri(vscode.Uri.file(path.join(ext.extensionPath, 'media', file)));
  return shellTemplate
    .split('{{nonce}}').join(nonce)
    .split('{{csp}}').join(webview.cspSource)
    .split('{{view}}').join(view)
    .split('{{themeUri}}').join(String(mediaUri('theme.css')))
    .split('{{coreUri}}').join(String(mediaUri('ui-core.js')))
    .split('{{scriptUri}}').join(String(mediaUri(scriptFile)));
}

function handleWebviewMsg(m, replyFn) {
  if (!m) return;
  if (m.type === 'ready') replyFn();
  else if (m.type === 'openConsole') openConsole(m.tab);
  else if (m.type === 'remediate') remediate(m.slice);
  else if (m.type === 'connect') connect();
  else if (m.type === 'disconnect') disconnect();
  else if (m.type === 'demoSpike') toggleDemoSpike(m.on);
  else if (m.type === 'demoReset') resetDemo();
}

class LazyWebviewProvider {
  constructor(viewName, scriptFile, payloadKey) {
    this.viewName = viewName;
    this.scriptFile = scriptFile;
    this.payloadKey = payloadKey;
    this._view = null;
  }
  resolveWebviewView(webviewView) {
    this._view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.file(path.join(ext.extensionPath, 'media'))]
    };
    webviewView.webview.html = renderShell(webviewView.webview, this.viewName, this.scriptFile);
    webviewView.webview.onDidReceiveMessage(m => handleWebviewMsg(m, () => this.post()));
    // Visibility-gated IPC: push a fresh snapshot immediately when revealed; stay silent while hidden.
    webviewView.onDidChangeVisibility(() => { if (webviewView.visible) this.post(); });
    webviewView.onDidDispose(() => { this._view = null; });
  }
  post(payloads) {
    if (!this._view || !this._view.visible) return;
    const p = payloads || buildViewPayloads(S, cfg, demoState());
    this._view.webview.postMessage(p[this.payloadKey]());
  }
}

function postDashboard(payloads) {
  if (!panel || !panel.visible) return;
  const p = payloads || buildViewPayloads(S, cfg, demoState());
  panel.webview.postMessage(p.dashboard());
}

function openConsole(tab) {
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
    { enableScripts: true, localResourceRoots: [vscode.Uri.file(path.join(ext.extensionPath, 'media'))] }
  );
  panel.webview.html = renderShell(panel.webview, 'dashboard', 'dashboard.js');
  panel.webview.onDidReceiveMessage(m => handleWebviewMsg(m, () => {
    if (lastDashboardTab && lastDashboardTab !== 'overview') {
      panel.webview.postMessage({ type: 'switchTab', tab: lastDashboardTab });
    }
    postDashboard();
  }));
  panel.onDidChangeViewState(() => { if (panel && panel.visible) postDashboard(); });
  panel.onDidDispose(() => { panel = undefined; });
}

// ---------- status bar ----------
function updateStatus() {
  if (S.connected && S.summary) {
    const t = S.summary.totals;
    const nAnom = S.summary.anomalies.length;
    status.text = `$(pulse) ${usd(t.usdHr)}/hr`;
    status.backgroundColor = nAnom ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    status.tooltip = [
      `Attributed burn: ${usd(t.usdHr)}/hr · ${usdMo(t.usdMo)}/mo`,
      nAnom ? `${nAnom} active cost alert${nAnom > 1 ? 's' : ''}` : 'No active cost alerts',
      `Carbon: ${t.gco2Hr.toFixed(1)} gCO₂eq/hr · Water: ${t.waterHr.toFixed(2)} L/hr`,
      'Click to open FinOps Studio'
    ].join('\n');
  } else if (S.connected) {
    status.text = '$(sync~spin) Waiting for telemetry';
    status.backgroundColor = undefined;
    status.tooltip = 'Connecting to host telemetry stream';
  } else {
    status.text = '$(debug-disconnect) Varangian: Disconnected';
    status.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
    status.tooltip = 'Daemon offline — click to open FinOps Studio or reconnect';
  }
}

// ---------- editor UX: markers, decorations, diagnostics, CodeLens, Hover ----------
function findMarkers(doc) {
  const out = [];
  for (let i = 0; i < doc.lineCount; i++) {
    const line = doc.lineAt(i);
    const m = /@varangian\s+(\S+)/.exec(line.text);
    if (m) out.push({ line, token: m[1] });
  }
  return out;
}

function paintEditors(editors) {
  const slices = S.summary ? S.summary.slices : [];
  for (const ed of editors) {
    const pills = [];
    const ranges = { live: [], anom: [], none: [], paused: [] };
    const docDiags = [];

    for (const { line, token } of findMarkers(ed.document)) {
      const g = matchSlice(slices, token);
      const hasAnom = !!(g && g.anomalies.length);
      const state = !S.connected ? 'paused' : !g ? 'none' : hasAnom ? 'anom' : 'live';
      const text = state === 'paused' ? '\u00a0paused · daemon offline\u00a0'
        : state === 'none' ? '\u00a0no telemetry for this slice\u00a0'
        : hasAnom
          ? `\u00a0${usd(g.usdHr)}/hr · ${usdMo(g.usdMo)}/mo · ${g.gco2.toFixed(1)} gCO₂e/hr · ⚠ ${g.anomalies[0].title}\u00a0`
          : `\u00a0${usd(g.usdHr)}/hr · ${usdMo(g.usdMo)}/mo · ${g.gco2.toFixed(1)} gCO₂e/hr\u00a0`;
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
        for (const a of g.anomalies) {
          const d = new vscode.Diagnostic(line.range, `${a.title}: ${a.detail}`, vscode.DiagnosticSeverity.Warning);
          d.source = 'Varangian FinOps';
          d.code = a.code;
          docDiags.push(d);
        }
      }
    }

    ed.setDecorations(deco, pills);
    for (const k of Object.keys(lineDeco)) ed.setDecorations(lineDeco[k], ranges[k]);
    diags.set(ed.document.uri, docDiags);
  }
}

function schedulePaintForDoc(doc) {
  clearTimeout(paintTimer);
  paintTimer = setTimeout(() => {
    const targets = vscode.window.visibleTextEditors.filter(e => e.document === doc);
    if (targets.length) paintEditors(targets);
    if (codeLens) codeLens.refresh();
  }, 150);
}

class VarangianCodeLens {
  constructor() { this._e = new vscode.EventEmitter(); this.onDidChangeCodeLenses = this._e.event; }
  refresh() { this._e.fire(); }
  provideCodeLenses(doc) {
    const lenses = [];
    const slices = S.summary ? S.summary.slices : [];
    for (const { line, token } of findMarkers(doc)) {
      const g = matchSlice(slices, token);
      if (!S.connected) {
        lenses.push(new vscode.CodeLens(line.range, { title: '$(debug-disconnect) Varangian offline — Connect', command: 'varangian.connect' }));
        continue;
      }
      if (!g) continue;
      lenses.push(new vscode.CodeLens(line.range, {
        title: `$(graph) ${usd(g.usdHr)}/hr (${usdMo(g.usdMo)}/mo) · ${g.gco2.toFixed(1)} gCO₂eq/hr · ${g.water.toFixed(2)} L/hr`,
        command: 'varangian.openConsole'
      }));
      lenses.push(new vscode.CodeLens(line.range, {
        title: '$(zap) Remediate',
        command: 'varangian.remediate',
        arguments: [g.slice]
      }));
      if (g.anomalies.length) {
        lenses.push(new vscode.CodeLens(line.range, {
          title: `$(warning) ${g.anomalies[0].title}`,
          command: 'varangian.openConsole'
        }));
      }
    }
    return lenses;
  }
}

function provideHover(doc, pos) {
  const line = doc.lineAt(pos.line);
  const m = /@varangian\s+(\S+)/.exec(line.text);
  if (!m) return null;
  const slices = S.summary ? S.summary.slices : [];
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
  md.appendMarkdown(`### $(shield) ${g.slice}\n\n`);
  if (g.anomalies.length) {
    md.appendMarkdown(`$(warning) **${g.anomalies[0].title}** — ${g.anomalies[0].detail}\n\n`);
  }
  md.appendMarkdown(`| Category | Hourly | Monthly (×730h) |\n| :--- | ---: | ---: |\n`);
  for (const [label, key] of [['Compute', 'compute'], ['Memory', 'memory'], ['Storage', 'storage'], ['Network', 'network']]) {
    md.appendMarkdown(`| ${label} | \`${usd(g.cat[key])}/hr\` | \`${usdMo(g.cat[key] * cfg.hoursPerMonth)}/mo\` |\n`);
  }
  md.appendMarkdown(`| **Total** | **\`${usd(g.usdHr)}/hr\`** | **\`${usdMo(g.usdMo)}/mo\`** |\n\n`);
  md.appendMarkdown(`GreenOps: \`${g.gco2.toFixed(1)} gCO₂eq/hr\` · \`${g.water.toFixed(2)} L/hr\` · ${g.pids.length} PID(s)\n\n`);
  const remArg = encodeURIComponent(JSON.stringify([g.slice]));
  md.appendMarkdown(`[$(graph) Open FinOps Studio](command:varangian.openConsole) &nbsp;|&nbsp; [$(zap) Remediate Slice](command:varangian.remediate?${remArg})`);
  return new vscode.Hover(md, line.range);
}

// ---------- fan-out ----------
function pushAll() {
  updateStatus();
  paintEditors(vscode.window.visibleTextEditors);
  if (codeLens) codeLens.refresh();
  const payloads = buildViewPayloads(S, cfg, demoState());
  if (sidebarProvider) sidebarProvider.post(payloads);
  if (panelProvider) panelProvider.post(payloads);
  postDashboard(payloads);
}

function activate(context) {
  ext = context;
  shellTemplate = fs.readFileSync(path.join(ext.extensionPath, 'media', 'console.html'), 'utf8');

  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  status.command = 'varangian.openConsole';
  status.show();

  diags = vscode.languages.createDiagnosticCollection('varangian');
  deco = vscode.window.createTextEditorDecorationType({});
  for (const k of Object.keys(STATE_STYLE)) {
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
    status, diags, deco, lineDeco.live, lineDeco.anom, lineDeco.none, lineDeco.paused,
    vscode.window.registerWebviewViewProvider('varangian.sidebar', sidebarProvider),
    vscode.window.registerWebviewViewProvider('varangian.panel', panelProvider),
    vscode.languages.registerCodeLensProvider({ scheme: 'file' }, codeLens),
    vscode.languages.registerHoverProvider({ scheme: 'file' }, { provideHover }),
    vscode.commands.registerCommand('varangian.connect', connect),
    vscode.commands.registerCommand('varangian.disconnect', disconnect),
    vscode.commands.registerCommand('varangian.openConsole', openConsole),
    vscode.commands.registerCommand('varangian.remediate', remediate),
    vscode.commands.registerCommand('varangian.demoSpike', () => toggleDemoSpike()),
    vscode.commands.registerCommand('varangian.demoReset', resetDemo),
    vscode.window.onDidChangeVisibleTextEditors(eds => paintEditors(eds)),
    vscode.workspace.onDidChangeTextDocument(e => schedulePaintForDoc(e.document))
  );

  updateStatus();
  connect();
}

function deactivate() {
  clearTimeout(paintTimer);
  if (transport) transport.disconnect();
}

module.exports = { activate, deactivate };
