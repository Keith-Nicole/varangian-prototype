// Shared zero-build UI kit for Project Varangian (Dashboard, Sidebar, Bottom Panel).
(function (root: { VarangianUI: VarangianUI }) {
  const SCHEMA_VERSION = '1.0';
  let schemaWarned = false;
  const CAT_KEYS: CatKey[] = ['compute', 'memory', 'storage', 'network'];
  const CAT_LABEL: Record<CatKey, string> = { compute: 'Compute', memory: 'Memory', storage: 'Storage', network: 'Network' };
  const CAT_COL: Record<CatKey, string> = { compute: '--cat-1', memory: '--cat-2', storage: '--cat-3', network: '--cat-4' };
  const SVC_COL: Record<string, string> = {
    AmazonEC2: '--cat-1', AmazonEBS: '--cat-3', AmazonEFS: '--cat-3',
    AmazonRDS: '--cat-2', AmazonElastiCache: '--cat-2', AmazonS3: '--cat-3',
    AmazonDynamoDB: '--cat-3', CrossAZTransfer: '--cat-4', PublicInternetEgress: '--cat-4'
  };

  // Codicon glyph names (font bundled in media/codicon.ttf).
  const CODI: Record<string, string> = {
    shield: 'shield', zap: 'zap', alert: 'warning', info: 'info', server: 'server',
    leaf: 'globe', droplet: 'beaker', beaker: 'beaker', cloud: 'cloud', graph: 'graph',
    pause: 'debug-pause', play: 'play',
    sliders: 'settings-gear', chevron: 'chevron-right', search: 'search',
    external: 'link-external', plug: 'plug', disconnect: 'debug-disconnect',
    flame: 'flame', reset: 'refresh', activity: 'pulse', lock: 'lock', eye: 'eye'
  };

  const icon = (name: string, cls = '') =>
    `<span class="codicon codicon-${CODI[name] || 'circle-filled'} ic ${cls}" aria-hidden="true"></span>`;

  const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
  const esc = (s: unknown) => String(s == null ? '' : s).replace(/[&<>"]/g, c => ESC[c] ?? c);
  const usdHr = (n: unknown) => '$' + Number(n || 0).toFixed(4);
  const usdDay = (n: unknown) => '$' + Number(n || 0).toFixed(2);
  const usdMo = (n: unknown) => '$' + Number(n || 0).toFixed(2);
  const pct = (part: number, tot: number) => tot > 0 ? ((part / tot) * 100).toFixed(1) + '%' : '0.0%';
  const fb = (n: number) => n >= 1073741824 ? (n / 1073741824).toFixed(2) + ' GB'
    : n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB'
    : n >= 1024 ? (n / 1024).toFixed(1) + ' KB' : Math.round(n || 0) + ' B';
  const clock = (ms?: number) => ms ? new Date(ms).toISOString().slice(11, 19) : '--:--:--';
  const shortSlice = (s: unknown) => String(s || '').replace(/^system\.slice\//, '');
  const displaySliceName = (name: unknown): string => {
    const s = shortSlice(name);
    const m = /^docker-([0-9a-f]{64})\.scope$/.exec(s);
    if (m) return `docker-${m[1].slice(0, 12)}…`;
    return s;
  };
  const plural = (n: number, one: string, many = one + 's'): string => `${n} ${n === 1 ? one : many}`;
  const fmtBytes = (b: number) => b >= 1024 ? (b / 1024).toFixed(1) + ' KB' : Math.round(b || 0) + ' B';
  const nowMs = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());

  // Views consume only contract v1.0. Warn once if the engine ships another version.
  function checkSchema(msg: { schema_version?: string } | null | undefined): boolean {
    if (!msg || msg.schema_version === SCHEMA_VERSION) return true;
    if (!schemaWarned) {
      schemaWarned = true;
      try { console.warn(`[Varangian] contract schema_version ${msg.schema_version} (expected ${SCHEMA_VERSION})`); } catch { /* noop */ }
    }
    return false;
  }

  function scopeChip(scope: string): string {
    const s = scope === 'system' ? 'system' : 'workload';
    const label = s === 'system' ? 'system' : 'workload';
    return `<span class="chip scope-chip scope-${s}" title="Scope: ${label}" aria-label="Scope: ${label}">${label}</span>`;
  }

  function warningNotices(warnings: Warning[], max = 5): string {
    return (warnings || []).slice(0, max).map(w => {
      const sev = w.severity === 'info' ? 'info' : 'warn';
      return `<div class="notice notice-${sev}" data-warning-code="${esc(w.code)}" role="note">
        ${icon(sev === 'info' ? 'info' : 'alert', 'ic-sm')}
        <span class="notice-code">${esc(w.code || 'WARNING')}</span>
        <span class="notice-msg">${esc(w.message || '')}</span>
      </div>`;
    }).join('');
  }

  // Surgical DOM helpers: write only when values change to avoid layout thrashing.
  function setText(el: UiElement | null | undefined, val: unknown): void {
    if (!el) return;
    const s = String(val);
    if (el.textContent !== s) el.textContent = s;
  }
  function setWidth(el: UiElement | null | undefined, pctVal: number): void {
    if (!el || !el.style) return;
    const w = Math.max(0, Math.min(100, pctVal)).toFixed(2) + '%';
    if (el.style.width !== w) el.style.width = w;
  }
  function setHidden(el: UiElement | null | undefined, flag: unknown): void {
    if (!el) return;
    const h = !!flag;
    if (el.hidden !== h) el.hidden = h;
  }
  function setHtml(el: UiElement | null | undefined, html: string): void {
    if (!el || el._lastHtml === html) return;
    el._lastHtml = html;
    el.innerHTML = html;
  }

  function stackHtml(cat: CatValues, total: number, large = false): string {
    const segs = CAT_KEYS.map(k => {
      const w = total > 0 ? (cat[k] / total) * 100 : 0;
      return `<div class="stack-seg" data-cat="${k}" style="width:${w.toFixed(2)}%;background:var(${CAT_COL[k]})"></div>`;
    }).join('');
    return `<div class="stack ${large ? 'stack-lg' : ''}">${segs}</div>`;
  }

  function patchStack(el: UiElement | null | undefined, cat: CatValues, total: number): void {
    if (!el) return;
    for (const k of CAT_KEYS) {
      const seg = el.querySelector(`[data-cat="${k}"]`);
      if (seg) setWidth(seg, total > 0 ? (cat[k] / total) * 100 : 0);
    }
  }

  function legendHtml(): string {
    return CAT_KEYS.map(k =>
      `<span class="leg-item"><span class="swatch" style="background:var(${CAT_COL[k]})"></span><span>${CAT_LABEL[k]}</span></span>`
    ).join('');
  }

  function svcTagHtml(name: string): string {
    const c = SVC_COL[name] || '--cat-1';
    return `<span class="svc-tag" style="--tone:var(${c})">${esc(name)}</span>`;
  }

  function overrideLabel(ov: SliceOverride | null | undefined): string {
    if (!ov) return '';
    if (ov.killed) return 'Killed';
    const parts: string[] = [];
    if (ov.cpuCapRatio != null) parts.push(`CPU ${Math.round(ov.cpuCapRatio * 100)}%`);
    if (ov.memHighBytes != null) parts.push(`MEM ${Math.round(ov.memHighBytes / 1048576)} MiB`);
    return parts.join(' · ');
  }

  // Lightweight inline SVG donut chart (zero external deps, crisp at all DPIs).
  function donutSvg(items: { value: number; color: string }[], total: number, centerVal: string, centerSub: string): string {
    const r = 39, cx = 53, cy = 53, circ = 2 * Math.PI * r;
    let offset = 0;
    const rings = items.map(it => {
      const share = total > 0 ? it.value / total : 0;
      const len = Math.max(0, share * circ);
      const seg = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(${it.color})" stroke-width="11" stroke-dasharray="${len.toFixed(2)} ${(circ - len).toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 ${cx} ${cy})"/>`;
      offset += len;
      return seg;
    }).join('');
    return `<svg class="donut-svg" viewBox="0 0 106 106" role="img" aria-label="Cost breakdown by category">
      <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(--border)" stroke-width="11" opacity="0.45"/>
      ${rings}
      <text x="${cx}" y="${cy - 2}" text-anchor="middle" fill="var(--fg)" font-family="var(--font-mono)" font-size="11.5" font-weight="700">${esc(centerVal)}</text>
      <text x="${cx}" y="${cy + 12}" text-anchor="middle" fill="var(--fg-muted)" font-size="9.5">${esc(centerSub)}</text>
    </svg>`;
  }

  interface Palette {
    compute: string; memory: string; storage: string; network: string;
    err: string; warn: string; border: string; muted: string; fg: string;
  }
  interface PaletteCache {
    key: string;
    pal: Palette | null;
    probe: HTMLElement | null;
  }

  // Resolve CSS theme colours once per theme for High-DPI <canvas>.
  // Custom properties may hold var()/color-mix() token streams that canvas cannot
  // parse, so resolve them through a hidden probe's computed colour instead.
  let palCache: PaletteCache = { key: '', pal: null, probe: null };
  function resolvePalette(): Palette {
    const fallback: Palette = {
      compute: 'steelblue', memory: 'seagreen', storage: 'peru', network: 'purple',
      err: 'crimson', warn: 'goldenrod', border: 'silver', muted: 'gray', fg: 'white'
    };
    if (typeof document === 'undefined' || !document.documentElement || typeof getComputedStyle === 'undefined') return fallback;
    const root = getComputedStyle(document.documentElement);
    const key = (root.getPropertyValue('--vscode-editor-background') || '') + '|' +
      (document.body ? document.body.className : '');
    if (palCache.pal && palCache.key === key) return palCache.pal;

    let probe = palCache.probe;
    if (!probe || !probe.parentNode) {
      probe = document.createElement('span');
      probe.setAttribute('aria-hidden', 'true');
      probe.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;visibility:hidden;pointer-events:none';
      (document.body || document.documentElement).appendChild(probe);
    }
    const read = (v: string, fbVal: string) => {
      probe.style.color = `var(${v}, ${fbVal})`;
      const c = getComputedStyle(probe).color;
      return c && c !== 'rgba(0, 0, 0, 0)' ? c : fbVal;
    };
    const pal: Palette = {
      compute: read('--cat-1', fallback.compute),
      memory: read('--cat-2', fallback.memory),
      storage: read('--cat-3', fallback.storage),
      network: read('--cat-4', fallback.network),
      err: read('--crit', fallback.err),
      warn: read('--warn', fallback.warn),
      border: read('--border', fallback.border),
      muted: read('--fg-muted', fallback.muted),
      fg: read('--fg', fallback.fg)
    };
    palCache = { key, pal, probe };
    return pal;
  }

  // High-DPI streaming stacked bar timeline with a subtle anomaly marker & hover crosshair.
  function drawTimeline(
    canvas: HTMLCanvasElement | null | undefined,
    history: HistoryPoint[],
    opts: { slots?: number; width?: number; height?: number; hoverIdx?: number } = {}
  ): void {
    if (!canvas || typeof canvas.getContext !== 'function') return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    const cssW = (canvas.clientWidth || opts.width || 560);
    const cssH = (canvas.clientHeight || opts.height || 168);
    const pxW = Math.round(cssW * dpr), pxH = Math.round(cssH * dpr);
    if (canvas.width !== pxW || canvas.height !== pxH) { canvas.width = pxW; canvas.height = pxH; }

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, cssW, cssH);

    const pal = resolvePalette();
    const padL = 52, padR = 8, padT = 14, padB = 20;
    const plotW = Math.max(40, cssW - padL - padR);
    const plotH = Math.max(30, cssH - padT - padB);
    const slots = opts.slots || 60;
    const H = history || [];
    const maxVal = Math.max(0.05, ...H.map(h => h.compute + h.memory + h.storage + h.network)) * 1.15;

    // Gridlines + Y-axis labels
    ctx.strokeStyle = pal.border;
    ctx.fillStyle = pal.muted;
    ctx.font = '10px ui-monospace, monospace';
    ctx.lineWidth = 1;
    for (let g = 0; g <= 3; g++) {
      const frac = g / 3;
      const y = Math.round(padT + plotH * (1 - frac)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(padL, y); ctx.lineTo(padL + plotW, y);
      ctx.stroke();
      ctx.fillText('$' + (maxVal * frac).toFixed(2), 4, y + 3);
    }

    const step = plotW / slots;
    const bw = Math.max(2, step - 1.5);
    const startSlot = Math.max(0, slots - H.length);

    for (let i = 0; i < H.length; i++) {
      const h = H[i];
      const x = padL + (startSlot + i) * step;

      // Faint anomaly column behind anomalous ticks.
      if (h.anomaly) {
        ctx.save();
        ctx.globalAlpha = 0.07;
        ctx.fillStyle = pal.warn;
        ctx.fillRect(x - 0.5, padT, step, plotH);
        ctx.restore();
      }

      let y = padT + plotH;
      for (const k of CAT_KEYS) {
        const ph = (h[k] / maxVal) * plotH;
        if (ph <= 0) continue;
        y -= ph;
        ctx.fillStyle = pal[k];
        ctx.fillRect(x, y, bw, ph);
      }

      // Subtle warning dot above anomalous ticks (shape + label in the tooltip, not colour alone).
      if (h.anomaly) {
        ctx.save();
        ctx.globalAlpha = 0.7;
        ctx.fillStyle = pal.warn;
        ctx.fillRect(Math.round(x + bw / 2) - 1, padT + 1, 2, 2);
        ctx.restore();
      }

      // Active hover crosshair
      if (opts.hoverIdx === i) {
        ctx.strokeStyle = pal.fg;
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(x + bw / 2, padT); ctx.lineTo(x + bw / 2, padT + plotH);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    // X-axis time bounds
    if (H.length) {
      ctx.fillStyle = pal.muted;
      ctx.fillText(clock(H[0].t), padL, cssH - 5);
      const lastLbl = clock(H[H.length - 1].t);
      ctx.fillText(lastLbl, Math.max(padL + 60, padL + plotW - 48), cssH - 5);
    }
    ctx.restore();
  }

  function bindChartHover(
    canvas: HTMLCanvasElement | null | undefined,
    tooltipEl: UiElement | null | undefined,
    getHistory: () => HistoryPoint[],
    onChange: (idx: number) => void
  ): void {
    if (!canvas || typeof canvas.addEventListener !== 'function') return;
    const slots = 60, padL = 52, padR = 8;
    canvas.addEventListener('mousemove', (e: MouseEvent) => {
      const H = getHistory();
      if (!H.length || typeof canvas.getBoundingClientRect !== 'function') return;
      const rect = canvas.getBoundingClientRect();
      const plotW = Math.max(40, rect.width - padL - padR);
      const slot = Math.floor(((e.clientX - rect.left) - padL) / (plotW / slots));
      const idx = slot - Math.max(0, slots - H.length);
      if (idx < 0 || idx >= H.length) {
        onChange(-1);
        setHidden(tooltipEl, true);
        return;
      }
      onChange(idx);
      const h = H[idx];
      const tot = h.compute + h.memory + h.storage + h.network;
      if (tooltipEl) {
        tooltipEl.innerHTML =
          `<div class="tt-row"><b>${clock(h.t)}</b><span class="num" style="color:var(--fg)"><b>${usdHr(tot)}/hr</b></span></div>` +
          `<div class="tt-row muted"><span>Projected</span><span class="num">${usdMo(tot * 730)}/mo</span></div>` +
          CAT_KEYS.map(k => `<div class="tt-row"><span style="color:var(${CAT_COL[k]})">${CAT_LABEL[k]}</span><span class="num">${usdHr(h[k])}</span></div>`).join('') +
          (h.anomaly ? `<div style="color:var(--warn);font-weight:500;margin-top:3px">${icon('alert', 'ic-sm')} Anomaly active</div>` : '');
        setHidden(tooltipEl, false);
      }
    });
    canvas.addEventListener('mouseleave', () => {
      onChange(-1);
      setHidden(tooltipEl, true);
    });
  }

  root.VarangianUI = {
    SCHEMA_VERSION,
    CAT_KEYS, CAT_LABEL, CAT_COL, SVC_COL,
    icon, esc, usdHr, usdDay, usdMo, pct, fb, clock, shortSlice, displaySliceName, plural, fmtBytes, nowMs,
    checkSchema, scopeChip, warningNotices,
    setText, setWidth, setHidden, setHtml, stackHtml, patchStack, legendHtml, svcTagHtml,
    overrideLabel, donutSvg, drawTimeline, bindChartHover
  };
})(typeof window !== 'undefined'
  ? window
  // DOM boundary: the vm-based UI test exposes the same shape through globalThis.
  : (globalThis as unknown as { VarangianUI: VarangianUI }));
