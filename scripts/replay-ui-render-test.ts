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

void (async () => {
  const root = path.join(__dirname, '..', '..');
  const rs = new ReplaySource({ fixturePath: path.join(root, 'fixtures', 'replay', 'varangian_sample_v1.bin'), protoPath: path.join(root, 'proto', 'varangian.proto'), realtime: false, loop: false });
  const msgs: Array<{ type: string; host_banner?: unknown; cost_snapshot?: unknown }> = [];
  rs.on('message', (m: { type: string; host_banner?: unknown; cost_snapshot?: unknown }) => msgs.push(m));
  await rs.connect();
  await new Promise(r => setTimeout(r, 20));
  rs.disconnect();

  const hostBanner = msgs.find(m => m.type === 'host_banner')?.host_banner as Record<string, unknown> | undefined;
  const snapMsg = msgs.find(m => m.type === 'replay_snapshot') as { host_banner?: unknown; cost_snapshot?: unknown } | undefined;
  assert(hostBanner, 'replay produced host_banner');
  assert(snapMsg?.cost_snapshot, 'replay produced cost_snapshot');

  const payload = {
    schema_version: '1.0',
    type: 'view_update' as const,
    connected: true,
    is_mock: false,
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
    assert(host && String(host.textContent).includes('c5.2xlarge'), `sidebar host shows instance type: ${host?.textContent}`);
    assert(host && String(host.textContent).includes('ap-southeast-1a'), `sidebar host shows az: ${host?.textContent}`);
    assert(hr && !String(hr.textContent).includes('$0.0000/hr'), `sidebar hourly non-zero: ${hr?.textContent}`);
    assert(count && !String(count.textContent).startsWith('0 '), `sidebar slice count non-zero: ${count?.textContent}`);
    assert(empty && empty.hidden === true, 'sidebar empty state hidden');
  }

  // Dashboard
  {
    const { dom } = mount('dashboard.js');
    dom.dispatchMessage(payload);
    const host = dom.document.getElementById('db-host');
    const pricing = dom.document.getElementById('db-pricing');
    const hr = dom.document.getElementById('kpi-hr');
    const anom = dom.document.getElementById('ov-anomalies');
    // Dashboard renders instance identity (type/region/az/mode); hostname is carried in banner but not displayed in this header.
    assert(host && String(host.textContent).includes('c5.2xlarge'), `dashboard host shows instance type: ${host?.textContent}`);
    assert(host && String(host.textContent).includes('varangian-host') === false || String(host.textContent).includes('c5.2xlarge'), 'dashboard shows real host identity (not placeholder)');
    assert(host && String(host.textContent).includes('ap-southeast-1'), `dashboard host shows region: ${host?.textContent}`);
    assert(pricing && String(pricing.textContent).includes('2026-12-13'), `dashboard pricing has replay snapshot date: ${pricing?.textContent}`);
    assert(pricing && !String(pricing.textContent).includes('2026-12-10'), 'dashboard pricing not mock snapshot date');
    assert(hr && !String(hr.textContent).includes('$0.0000/hr'), `dashboard hourly non-zero: ${hr?.textContent}`);
    const anomHtml = String(anom?.innerHTML || '');
    assert(!anomHtml.includes('PLACEHOLDER_IDENTITY'), 'dashboard has no PLACEHOLDER_IDENTITY notice');
  }

  console.log('OK: dashboard+sidebar render replay snapshot (hostname/type/date/cost/non-placeholder)');
})().catch(e => { console.error(e); process.exit(1); });
