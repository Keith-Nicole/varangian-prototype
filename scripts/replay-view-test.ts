import assert = require('assert');
import Module = require('module');
import * as path from 'path';

type Handler = (...args: unknown[]) => void;

class FakeWebview {
  public html = '';
  public cspSource = 'vscode-webview://test';
  public options: unknown;
  public messages: unknown[] = [];
  private readyHandler: ((m: unknown) => void) | null = null;
  asWebviewUri(u: { fsPath?: string; path?: string }): { toString(): string } {
    const p = (u && (u.fsPath || u.path)) || '';
    return { toString: () => 'vscode-webview://test/' + path.basename(String(p)) };
  }
  onDidReceiveMessage(fn: (m: unknown) => void): { dispose(): void } { this.readyHandler = fn; return { dispose() {} }; }
  postMessage(msg: unknown): Thenable<boolean> { this.messages.push(msg); return Promise.resolve(true); }
  receive(msg: unknown): void { if (this.readyHandler) this.readyHandler(msg); }
}

class FakeWebviewView {
  public webview = new FakeWebview();
  public visible = true;
  onDidChangeVisibility(_fn: Handler): { dispose(): void } { return { dispose() {} }; }
  onDidDispose(_fn: Handler): { dispose(): void } { return { dispose() {} }; }
}

const sidebarView = new FakeWebviewView();
const panelView = new FakeWebviewView();
const registeredProviders = new Map<string, { resolveWebviewView(v: FakeWebviewView): void }>();
const configValues: Record<string, unknown> = { dataSource: 'replay' };

const vscodeStub = {
  window: {
    createOutputChannel: () => ({ appendLine: (_: string) => {}, dispose: () => {} }),
    createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {}, text: '', tooltip: '', command: '', backgroundColor: undefined }),
    createWebviewPanel: () => { throw new Error('not used'); },
    showErrorMessage: async () => undefined,
    showWarningMessage: async () => undefined,
    showInformationMessage: async () => undefined,
    registerWebviewViewProvider: (name: string, provider: { resolveWebviewView(v: FakeWebviewView): void }) => { registeredProviders.set(name, provider); return { dispose() {} }; },
    visibleTextEditors: [],
    onDidChangeVisibleTextEditors: () => ({ dispose() {} }),
    createTextEditorDecorationType: () => ({ dispose() {} }),
  },
  workspace: {
    getConfiguration: (_ns?: string) => ({ get: (k: string, d?: unknown) => (k in configValues ? configValues[k] : d) }),
    onDidChangeTextDocument: () => ({ dispose() {} }),
  },
  commands: { registerCommand: () => ({ dispose() {} }) },
  languages: {
    registerCodeLensProvider: () => ({ dispose() {} }),
    registerHoverProvider: () => ({ dispose() {} }),
    createDiagnosticCollection: () => ({ set() {}, clear() {}, dispose() {} }),
  },
  StatusBarAlignment: { Left: 1 },
  ThemeColor: class { constructor(public id: string) {} },
  Uri: { file: (p: string) => ({ fsPath: p, path: p }) },
  ViewColumn: { Beside: 2 },
  CodeLens: class { constructor(public range: unknown, public command: unknown) {} },
  DiagnosticSeverity: { Warning: 1 },
  Diagnostic: class { constructor(public range: unknown, public message: string, public severity: number) { this.source=''; this.code=''; } source: string; code: string; },
  EventEmitter: class { private listeners: Array<() => void> = []; event = (fn: () => void) => { this.listeners.push(fn); return { dispose() {} }; }; fire() { for (const l of this.listeners) l(); } },
  MarkdownString: class { value=''; isTrusted=false; constructor(s=''){ this.value=s; } appendMarkdown(s:string){ this.value+=s; } },
  Hover: class { constructor(public contents: unknown, public range: unknown) {} },
};

function installVscodeStub(): void {
  const original = (Module as unknown as { _load: (r: string, p: unknown, m: boolean) => unknown })._load;
  (Module as unknown as { _load: (r: string, p: unknown, m: boolean) => unknown })._load = function(request: string, parent: unknown, isMain: boolean) {
    if (request === 'vscode') return vscodeStub;
    return original.call(this, request, parent, isMain);
  };
}

void (async () => {
  installVscodeStub();
  const ext = require('../extension') as { activate(ctx: unknown): void; deactivate?: () => void };
  const context = { extensionPath: path.resolve(__dirname, '..', '..'), subscriptions: [] as { dispose(): void }[] };
  ext.activate(context);

  const started = Date.now();
  await new Promise(r => setTimeout(r, 800)); // let replay decode+emit

  const sidebarProvider = registeredProviders.get('varangian.sidebar');
  const panelProvider = registeredProviders.get('varangian.panel');
  assert(sidebarProvider, 'sidebar provider registered');
  assert(panelProvider, 'panel provider registered');

  // Resolve views AFTER replay has already connected/emitted (bug scenario)
  sidebarProvider.resolveWebviewView(sidebarView);
  panelProvider.resolveWebviewView(panelView);
  sidebarView.webview.receive({ type: 'ready' });
  panelView.webview.receive({ type: 'ready' });
  await new Promise(r => setTimeout(r, 200));
  const elapsedMs = Date.now() - started;

  const sidebarMsgs = sidebarView.webview.messages.filter((m): m is { type: string; [k: string]: unknown } => !!m && typeof m === 'object' && (m as { type?: unknown }).type === 'view_update');
  const panelMsgs = panelView.webview.messages.filter((m): m is { type: string; [k: string]: unknown } => !!m && typeof m === 'object' && (m as { type?: unknown }).type === 'view_update');
  assert(elapsedMs <= 4000, `expected within 2x interval (4000ms), got ${elapsedMs}ms`);
  assert(sidebarMsgs.length > 0, 'sidebar received a view_update (within 2x interval)');
  assert(panelMsgs.length > 0, 'panel received a view_update (within 2x interval)');

  type ViewMsg = {
  host_banner?: { hostname?: string; instance_type?: string; discovery_mode?: string; is_placeholder?: boolean; pricing_meta?: { price_snapshot_date?: string } };
  cost_snapshot?: { slices?: unknown[]; totals?: { workloads_only?: { direct_usd_hr?: number } }; warnings?: { code?: string }[] };
};
  const lastSidebar = sidebarMsgs[sidebarMsgs.length - 1] as unknown as ViewMsg;
  const lastPanel = panelMsgs[panelMsgs.length - 1] as unknown as ViewMsg;

  assert.strictEqual(lastSidebar.host_banner?.hostname, 'varangian-host', 'sidebar hostname from replay');
  assert.strictEqual(lastSidebar.host_banner?.instance_type, 'c5.2xlarge', 'sidebar instance type from replay');
  assert.strictEqual(lastSidebar.host_banner?.discovery_mode, 'imdsv2', 'sidebar discovery mode from replay');
  assert.strictEqual(lastSidebar.host_banner?.is_placeholder, false, 'sidebar not placeholder');
  assert.strictEqual(lastSidebar.host_banner?.pricing_meta?.price_snapshot_date, '2026-12-13', 'pricing snapshot date from replay');

  const snap = lastSidebar.cost_snapshot;
  assert(snap, 'sidebar has cost snapshot');
  assert((snap.slices?.length ?? 0) > 0, 'sidebar has slices');
  assert((snap.totals?.workloads_only?.direct_usd_hr ?? 0) > 0, 'workload cost non-zero');
  assert(!(snap.warnings || []).some((w) => w.code === 'PLACEHOLDER_IDENTITY'), 'no PLACEHOLDER_IDENTITY warning');

  assert.strictEqual(lastPanel.host_banner?.hostname, 'varangian-host', 'panel hostname');
  assert((lastPanel.cost_snapshot?.slices?.length ?? 0) > 0, 'panel has slices');

  if (typeof ext.deactivate === 'function') ext.deactivate();
  console.log('OK: replay -> webview view_update contains engine data');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
