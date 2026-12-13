// Mock transport. Same interface a real ssh2 (or future Protobuf) wrapper will expose:
//   connect(), send(jsonRpcRequest), disconnect(), events: 'message' | 'bad-line' | 'closed'
import fs = require('fs');
import path = require('path');
import { EventEmitter } from 'events';
import cfg = require('./config');
import type { HostProfile, TelemetryBatch } from './estimator';

export interface JsonRpcError {
  code: number;
  message: string;
  data?: { slice?: string };
  latency_ms?: number;
}

export interface JsonRpcResult {
  status: string;
  file: string;
  applied: string;
  latency_ms: number;
}

// A JSON-RPC response carries exactly one of result/error.
export type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: number; result: JsonRpcResult; error?: undefined }
  | { jsonrpc: '2.0'; id: number; result?: undefined; error: JsonRpcError };

export interface RemediateParams {
  target?: { cgroup?: string };
  action?: RemediationAction;
  quota_us?: number;
  period_us?: number;
  high_bytes?: number;
  atomic?: boolean;
}

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: RemediateParams;
}

export type DaemonMessage = HostProfile | TelemetryBatch | JsonRpcResponse;

export interface MockTransport {
  on(event: 'message', listener: (message: DaemonMessage) => void): this;
  on(event: 'bad-line', listener: (line: string) => void): this;
  on(event: 'closed', listener: () => void): this;
}

export class MockTransport extends EventEmitter {
  isMock: boolean;
  dir: string;
  tickMs: number;
  buf: string;
  timer: NodeJS.Timeout | null;
  _hsTimer: NodeJS.Timeout | null;
  _ackTimers: Set<NodeJS.Timeout>;
  open: boolean;
  _overrides: Map<string, SliceOverride>;
  _forceSpike: boolean;
  _lines: string[];
  _idx: number;

  constructor(opts: { dir?: string; tickMs?: number } = {}) {
    super();
    this.isMock = true;
    this.dir = opts.dir || path.join(__dirname, '..', '..', 'fixtures');
    this.tickMs = opts.tickMs || cfg.tickMs;
    this.buf = '';
    this.timer = null;
    this._hsTimer = null;
    this._ackTimers = new Set();
    this.open = false;
    this._overrides = new Map(); // slice -> { cpuCapRatio?, memHighBytes?, killed? }
    this._forceSpike = false;
    this._lines = [];
    this._idx = 0;
  }

  connect(): void {
    this._clearTimers();
    this.buf = '';
    this.open = true;
    const hs = fs.readFileSync(path.join(this.dir, 'handshake.json'), 'utf8').trim() + '\n';
    this._lines = fs.readFileSync(path.join(this.dir, 'telemetry.ndjson'), 'utf8').split('\n').filter(Boolean);
    this._idx = 0;
    this._hsTimer = setTimeout(() => {
      this._hsTimer = null;
      if (this.open) this._push(hs);
    }, 100);
    this.timer = setInterval(() => this._emitNext(), this.tickMs);
  }

  _emitNext(): void {
    if (!this.open || !this._lines.length) return;
    const raw = this._lines[this._idx++ % this._lines.length];
    if (raw === undefined) return;
    if (!this._overrides.size && !this._forceSpike) {
      this._push(raw + '\n');
      return;
    }
    // JSON boundary: fixture lines are TelemetryBatch objects.
    const batch = JSON.parse(raw) as TelemetryBatch;
    const intervalNs = batch.interval_ms * 1e6;
    const nextProcs = [];
    for (const p of batch.processes) {
      const ov = this._overrides.get(p.slice);
      if (ov && ov.killed) continue;
      // Mock simulation: CPU throttle caps cpu_ns per cgroup cpu.max and scales I/O proportionally to reflect slowed work.
      if (ov && ov.cpuCapRatio != null) {
        const capNs = Math.round(ov.cpuCapRatio * intervalNs);
        if (p.cpu_ns > capNs && p.cpu_ns > 0) {
          const scale = capNs / p.cpu_ns;
          p.cpu_ns = capNs;
          for (const d of p.disk) {
            d.read_bytes = Math.round(d.read_bytes * scale);
            d.write_bytes = Math.round(d.write_bytes * scale);
            d.read_ops = Math.round(d.read_ops * scale);
            d.write_ops = Math.round(d.write_ops * scale);
          }
          for (const n of p.net) {
            n.tx_bytes = Math.round(n.tx_bytes * scale);
            n.rx_bytes = Math.round(n.rx_bytes * scale);
          }
        }
      }
      if (ov && ov.memHighBytes != null && p.rss_bytes > ov.memHighBytes) {
        p.rss_bytes = ov.memHighBytes;
      }
      if (this._forceSpike && p.comm === 'postgres' && !p.net.some(n => n.service === 'CrossAZTransfer')) {
        p.net.push({ daddr: '172.28.3.10', dport: 5432, proto: 'tcp', service: 'CrossAZTransfer', tx_bytes: 3200000, rx_bytes: 120000 });
      }
      nextProcs.push(p);
    }
    batch.processes = nextProcs;
    this._push(JSON.stringify(batch) + '\n');
  }

  // Deliver text in two chunks, split mid-line on purpose, to exercise the framer.
  _push(s: string): void { const m = s.length >> 1; this._data(s.slice(0, m)); this._data(s.slice(m)); }

  // The real NDJSON framer: buffer chunks, split on \n, parse each line.
  _data(s: string): void {
    this.buf += s;
    let n: number;
    while ((n = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, n);
      this.buf = this.buf.slice(n + 1);
      if (!line.trim()) continue;
      try {
        // JSON boundary: every NDJSON line is a daemon message.
        this.emit('message', JSON.parse(line) as DaemonMessage);
      } catch { this.emit('bad-line', line); }
    }
  }

  // Mock daemon: protected-slice guard, apply live mock override, then ack matching request id.
  send(req: JsonRpcRequest): void {
    if (!this.open) return;
    const t0 = Date.now();
    const tid = setTimeout(() => {
      this._ackTimers.delete(tid);
      if (!this.open) return;
      const p = req.params || {};
      const cg = (p.target && p.target.cgroup) || '';
      const slice = cg.replace(/^\/sys\/fs\/cgroup\//, '');
      const base = cg.split('/').pop() || '';
      let res: JsonRpcResponse;
      if (cfg.protectedSlices.includes(base)) {
        res = { jsonrpc: '2.0', id: req.id, error: { code: -32001, message: 'target_protected', data: { slice: base } } };
      } else {
        const cur: SliceOverride = this._overrides.get(slice) || {};
        if (p.action === 'ThrottleCpu' && p.quota_us && p.period_us) cur.cpuCapRatio = p.quota_us / p.period_us;
        else if (p.action === 'ThrottleMemory' && p.high_bytes) cur.memHighBytes = p.high_bytes;
        else if (p.action === 'KillCgroup') cur.killed = true;
        if (slice) this._overrides.set(slice, cur);

        const map: Record<string, [string, string]> = {
          ThrottleCpu: ['cpu.max', `${p.quota_us} ${p.period_us}`],
          ThrottleMemory: ['memory.high', String(p.high_bytes)],
          KillCgroup: ['cgroup.kill', '1']
        };
        const [file, applied] = map[p.action || ''] || ['unknown', ''];
        res = { jsonrpc: '2.0', id: req.id, result: { status: 'applied', file, applied, latency_ms: Date.now() - t0 } };
      }
      this._data(JSON.stringify(res) + '\n');
    }, 40 + Math.random() * 30);
    this._ackTimers.add(tid);
  }

  // Mock-only demo helpers (ignored by real transports).
  setDemoSpike(on: boolean): void { this._forceSpike = !!on; this._emitNext(); }
  resetDemo(): void { this._overrides.clear(); this._forceSpike = false; this._emitNext(); }
  getDemoState(): DemoState {
    const overrides: Record<string, SliceOverride> = {};
    for (const [k, v] of this._overrides.entries()) overrides[k] = { ...v };
    return { spike: this._forceSpike, overrides };
  }

  _clearTimers(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this._hsTimer) clearTimeout(this._hsTimer);
    this._hsTimer = null;
    for (const tid of this._ackTimers) clearTimeout(tid);
    this._ackTimers.clear();
  }

  disconnect(): void {
    this._clearTimers();
    if (!this.open) return;
    this.open = false;
    this.emit('closed');
  }
}
