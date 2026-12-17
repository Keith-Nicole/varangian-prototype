import assert = require('assert');
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import { ReplaySource } from '../src/replay/replaySource';

type MiniListener = (ev: unknown) => void;
interface MiniElement {
  tagName: string; attrs: Record<string,string>; dataset: Record<string,string>; style: Record<string,unknown>;
  children: MiniElement[]; parentNode: MiniElement | null; hidden: boolean; className: string; value: string;
  listeners: Record<string, MiniListener[]>; clientWidth: number; clientHeight: number; width: number; height: number;
  textContent: string; innerHTML: string; _html: string; _text: string; _lastHtml?: string;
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
        while ((m = tagRe.exec(html))) { const [, t, raw] = m; if (!raw) continue; const a: Record<string,string> = {}; const ar = /([a-zA-Z0-9:-]+)(?:="([^"]*)")?/g; let am: RegExpExecArray | null; while ((am = ar.exec(raw))) a[am[1]] = am[2] ?? ''; if (a.id || a.role || Object.keys(a).some(k=>k.startsWith('data-'))) this.appendChild(makeEl(t,a)); }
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

function mount(scriptFile: string): { dom: ReturnType<typeof createMiniDom>; posted: unknown[] } {
  const dom = createMiniDom();
  const posted: unknown[] = [];
  const ctx: Record<string, unknown> = { document: dom.document, window: dom.window, globalThis: dom.window, console, performance, acquireVsCodeApi: () => ({ postMessage: (m: unknown) => posted.push(m) }) };
  dom.window.document = dom.document;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../build/webview/media/ui-core.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../build/webview/media', scriptFile), 'utf8'), ctx);
  return { dom, posted };
}

function walk(node: unknown): MiniElement[] {
  const out: MiniElement[] = [];
  const n = node as { children?: MiniElement[] };
  for (const c of (n.children || [])) { out.push(c); out.push(...walk(c)); }
  return out;
}

void (async () => {
  const root = path.join(__dirname, '..', '..');
  const rs = new ReplaySource({ fixturePath: path.join(root, 'fixtures', 'replay', 'varangian_sample_v1.bin'), protoPath: path.join(root, 'proto', 'varangian.proto'), realtime: false, loop: false });
  const msgs: Array<{ type: string; host_banner?: unknown; cost_snapshot?: unknown }> = [];
  rs.on('message', (m: { type: string; host_banner?: unknown; cost_snapshot?: unknown }) => msgs.push(m));
  await rs.connect();
  await new Promise(r => setTimeout(r, 20));
  rs.disconnect();

  const hostBanner = msgs.find(m => m.type === 'host_banner')?.host_banner as Record<string, unknown> | undefined;
  const snapMsg = msgs.find(m => m.type === 'replay_snapshot') as { host_banner?: unknown; cost_snapshot?: { timestamp_ms: number; slices: Array<{ slice_name: string; scope: string; remediable: boolean }> } } | undefined;
  assert(hostBanner, 'replay produced host_banner');
  assert(snapMsg?.cost_snapshot, 'replay produced cost_snapshot');

  const payload = {
    schema_version: '1.0',
    type: 'view_update' as const,
    connected: true,
    is_mock: false,
    data_source: 'replay' as const,
    missing_from_engine: ['totals.environmental.p_min_w','totals.environmental.p_max_w','pricing_meta.io2_provisioned_gib','totals.system_overhead.compute_usd_hr','totals.system_overhead.memory_usd_hr','totals.system_overhead.storage_usd_hr'],
    host_banner: hostBanner,
    cost_snapshot: snapMsg.cost_snapshot,
    remediation_events: [],
    view_state: { history: [], log: [], demo_spike: false, overrides: {}, energy: { gco2Kwh: 340, pue: 1.2, wue: 1.8, pMinW: 60, pMaxW: 280 } },
    ipcBytes: 1234,
  };

  // Sidebar
  {
    const { dom } = mount('sidebar.js');
    dom.dispatchMessage(payload);
    const host = dom.document.getElementById('sb-host');
    const hr = dom.document.getElementById('sb-hr');
    const count = dom.document.getElementById('sb-count');
    const empty = dom.document.getElementById('sb-empty');
    const status = dom.document.getElementById('sb-status-txt');
    assert(host && String(host.textContent).includes('c5.2xlarge'), `sidebar host shows instance type: ${host?.textContent}`);
    assert(host && String(host.textContent).includes('ap-southeast-1a'), `sidebar host shows az: ${host?.textContent}`);
    assert(hr && !String(hr.textContent).includes('$0.0000/hr'), `sidebar hourly non-zero: ${hr?.textContent}`);
    assert(count && !String(count.textContent).startsWith('0 '), `sidebar slice count non-zero: ${count?.textContent}`);
    assert(count && /slice/.test(String(count.textContent)), `sidebar count pluralized: ${count?.textContent}`);
    assert(empty && empty.hidden === true, 'sidebar empty state hidden');
    assert(status && String(status.textContent) === 'Replay', `sidebar shows Replay status: ${status?.textContent}`);

    const list = dom.document.getElementById('sb-list');
    assert(list, 'sidebar list exists');
    const cards = walk(list);
    const dockerCard = cards.find(n => String(n.innerHTML || '').includes('docker-b9350b71'));
    assert(dockerCard, 'sidebar renders docker workload slice card');
    const cardHtml = String(dockerCard.innerHTML || '');
    assert(cardHtml.includes('docker-b9350b71'), 'sidebar shows shortened docker name');
    assert(cardHtml.includes('docker-b9350b71dcd674702d926609ddd6791ddaf368ef3acaae71a740ac231e4abf40.scope'), 'sidebar keeps full docker name in title/markup');
    const action = dockerCard.querySelector('[data-role="action"]');
    const badges = dockerCard.querySelector('[data-role="badges"]');
    const actionHtml = String(action?.innerHTML || '');
    const badgesHtml = String(badges?.innerHTML || '');
    assert(actionHtml.includes('readonly-chip') || badgesHtml.includes('readonly-chip'), 'sidebar shows read-only chip for non-remediable workload slice');
    assert(actionHtml.includes('Read-only') || badgesHtml.includes('Read-only'), 'sidebar read-only label present');
    assert(!actionHtml.includes('>Protected<') && !badgesHtml.includes('>Protected<'), 'sidebar has no Protected label for workload docker slice');
  }

  // Dashboard
  {
    const { dom } = mount('dashboard.js');
    dom.dispatchMessage(payload);
    const host = dom.document.getElementById('db-host');
    const pricing = dom.document.getElementById('db-pricing');
    const hr = dom.document.getElementById('kpi-hr');
    const anom = dom.document.getElementById('ov-anomalies');
    const status = dom.document.getElementById('db-status-txt');
    assert(host && String(host.textContent).includes('c5.2xlarge'), `dashboard host shows instance type: ${host?.textContent}`);
    assert(host && String(host.textContent).includes('ap-southeast-1'), `dashboard host shows region: ${host?.textContent}`);
    assert(pricing && String(pricing.textContent).includes('2026-12-13'), `dashboard pricing has replay snapshot date: ${pricing?.textContent}`);
    assert(pricing && String(pricing.textContent).includes('recorded 2026-12-10'), `dashboard pricing shows recorded capture date: ${pricing?.textContent}`);
    assert(hr && !String(hr.textContent).includes('$0.0000/hr'), `dashboard hourly non-zero: ${hr?.textContent}`);
    assert(status && String(status.textContent) === 'Replay', `dashboard shows Replay status: ${status?.textContent}`);
    const anomHtml = String(anom?.innerHTML || '');
    assert(!anomHtml.includes('PLACEHOLDER_IDENTITY'), 'dashboard has no PLACEHOLDER_IDENTITY notice');

    const all = walk(dom.app);
    const rows = all.filter(n => n.tagName === 'TR');
    const dockerRow = rows.find(n => {
      const action = n.querySelector('[data-role="action"]');
      return String(action?.innerHTML || '').includes('readonly-chip');
    });
    assert(dockerRow, 'dashboard renders docker workload slice row with readonly action');
    const actionCell = dockerRow.querySelector('[data-role="action"]');
    const actionHtml = String(actionCell?.innerHTML || '');
    assert(actionHtml.includes('readonly-chip'), 'dashboard shows read-only chip');
    assert(actionHtml.includes('Read-only'), 'dashboard read-only chip label present');
    assert(!actionHtml.includes('>Protected<'), 'dashboard has no Protected label for workload docker slice');

    // The mini DOM doesn't parse class/title-only nodes; assert against the row HTML.
    const rowHtml = String(dockerRow._html || dockerRow.innerHTML || '');
    assert(rowHtml.includes('docker-b9350b71dcd674702d926609ddd6791ddaf368ef3acaae71a740ac231e4abf40.scope'), `dashboard keeps full docker name in title/markup: ${rowHtml.slice(0,200)}`);
    assert(rowHtml.includes('docker-b9350b71'), 'dashboard shows shortened docker name');

    const kpiPids = dom.document.getElementById('kpi-pids');
    const kpiPidsText = String(kpiPids?.textContent || '');
    assert(/1 (process|PID|slice)/.test(kpiPidsText), `dashboard pluralizes singular counts (kpi-pids=${kpiPidsText})`);
    const top = dom.document.getElementById('kpi-top-slice');
    const topTitle = String(top?.attrs?.title || top?.getAttribute('title') || '');
    // top slice title should carry full name when it is the docker slice
    if (String(top?.textContent || '').includes('docker-b9350b71')) {
      assert(topTitle.includes('docker-b9350b71dcd674702d926609ddd6791ddaf368ef3acaae71a740ac231e4abf40.scope'), `dashboard top slice keeps full title: ${topTitle}`);
    }

    // Carbon tab n/a
    dom.dispatchMessage({ type: 'switchTab', tab: 'carbon' });
    const watts = dom.document.getElementById('cb-watts');
    assert(watts && String(watts.textContent).includes('Pmin n/a'), `carbon shows Pmin n/a: ${watts?.textContent}`);
    assert(watts && String(watts.textContent).includes('Pmax n/a'), `carbon shows Pmax n/a: ${watts?.textContent}`);
  }

  console.log('OK: dashboard+sidebar render replay snapshot (hostname/type/date/cost/non-placeholder)');
})().catch(e => { console.error(e); process.exit(1); });
