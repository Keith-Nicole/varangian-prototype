// Mock transport. Same interface a real ssh2 wrapper will expose:
//   connect(), send(jsonRpcRequest), disconnect(), events: 'message' | 'bad-line' | 'closed'
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const cfg = require('./config');

class MockTransport extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.dir = opts.dir || path.join(__dirname, '..', 'fixtures');
    this.tickMs = opts.tickMs || cfg.tickMs;
    this.buf = '';
    this.timer = null;
    this.open = false;
  }

  connect() {
    this.open = true;
    const hs = fs.readFileSync(path.join(this.dir, 'handshake.json'), 'utf8').trim() + '\n';
    const lines = fs.readFileSync(path.join(this.dir, 'telemetry.ndjson'), 'utf8').split('\n').filter(Boolean);
    setTimeout(() => this._push(hs), 100);                  // opening handshake, sent once
    let i = 0;
    this.timer = setInterval(() => this._push(lines[i++ % lines.length] + '\n'), this.tickMs);
  }

  // Deliver text in two chunks, split mid-line on purpose, to exercise the framer.
  _push(s) { const m = s.length >> 1; this._data(s.slice(0, m)); this._data(s.slice(m)); }

  // The real NDJSON framer: buffer chunks, split on \n, parse each line.
  _data(s) {
    this.buf += s;
    let n;
    while ((n = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, n);
      this.buf = this.buf.slice(n + 1);
      if (!line.trim()) continue;
      try { this.emit('message', JSON.parse(line)); } catch { this.emit('bad-line', line); }
    }
  }

  // Mock daemon: allowlist check, then an ack for the matching request id.
  send(req) {
    if (!this.open) return;
    const t0 = Date.now();
    setTimeout(() => {
      const p = req.params || {};
      const cg = (p.target && p.target.cgroup) || '';
      const base = cg.split('/').pop();
      let res;
      if (cfg.protectedSlices.includes(base)) {
        res = { jsonrpc: '2.0', id: req.id, error: { code: -32001, message: 'target_protected', data: { slice: base } } };
      } else {
        const map = {
          ThrottleCpu: ['cpu.max', `${p.quota_us} ${p.period_us}`],
          ThrottleMemory: ['memory.high', String(p.high_bytes)],
          KillCgroup: ['cgroup.kill', '1']
        };
        const [file, applied] = map[p.action] || ['unknown', ''];
        res = { jsonrpc: '2.0', id: req.id, result: { status: 'applied', file, applied, latency_ms: Date.now() - t0 } };
      }
      this._data(JSON.stringify(res) + '\n');
    }, 40 + Math.random() * 30);
  }

  disconnect() {
    clearInterval(this.timer);
    this.open = false;
    this.emit('closed');
  }
}

module.exports = { MockTransport };
