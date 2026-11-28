// Shared zero-build UI kit for Project Varangian (Dashboard, Sidebar, Bottom Panel).
(function (root) {
  const CAT_KEYS = ['compute', 'memory', 'storage', 'network'];
  const CAT_LABEL = { compute: 'Compute', memory: 'Memory', storage: 'Storage', network: 'Network' };
  const CAT_COL = { compute: '--c-cpu', memory: '--c-mem', storage: '--c-disk', network: '--c-tx' };
  const SVC_COL = {
    AmazonEC2: '--c-cpu', AmazonEBS: '--c-disk', AmazonEFS: '--c-disk',
    AmazonRDS: '--c-mem', AmazonElastiCache: '--c-mem', AmazonS3: '--c-cost',
    AmazonDynamoDB: '--c-water', CrossAZTransfer: '--c-tx', PublicInternetEgress: '--c-err'
  };

  const ICONS = {
    shield: '<path d="M12 3l8 3v6c0 4.5-3.3 7.6-8 9-4.7-1.4-8-4.5-8-9V6z"/><path d="M8 12h2l1.5-3 2 6 1.5-3H16"/>',
    zap: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
    alert: '<path d="M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
    server: '<rect x="2" y="3" width="20" height="7" rx="2"/><rect x="2" y="14" width="20" height="7" rx="2"/><line x1="6" y1="6.5" x2="6.01" y2="6.5"/><line x1="6" y1="17.5" x2="6.01" y2="17.5"/>',
    leaf: '<path d="M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.5 19 2c1 2 2 4.2 2 8 0 5.5-4.8 10-10 10z"/><path d="M2 21c0-3 1.8-5.4 5.1-6C9.5 14.5 12 13 13 12"/>',
    droplet: '<path d="M12 2.7l5.7 5.7a8 8 0 1 1-11.3 0z"/>',
    pause: '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>',
    play: '<polygon points="6 4 20 12 6 20 6 4"/>',
    sliders: '<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>',
    chevron: '<polyline points="9 18 15 12 9 6"/>',
    search: '<circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
    external: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>',
    plug: '<path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8z"/>',
    disconnect: '<line x1="2" y1="2" x2="22" y2="22"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-1.2 2.8"/><path d="M6 8v5a4 4 0 0 0 4 4h4"/>',
    flame: '<path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.4-.5-2-1-3-1.1-2.1-.3-4.6 2-6.5.5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.2.4-2.3 1-3 .5 1.3 1.4 2.5 2.5 3z"/>',
    reset: '<polyline points="1 4 1 10 7 10"/><path d="M3.5 15a9 9 0 1 0 2.1-9.4L1 10"/>',
    activity: '<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>'
  };

  const icon = (name, cls = '') =>
    `<svg class="ic ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ''}</svg>`;

  const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const usdHr = n => '$' + Number(n || 0).toFixed(4);
  const usdDay = n => '$' + Number(n || 0).toFixed(2);
  const usdMo = n => '$' + Number(n || 0).toFixed(2);
  const pct = (part, tot) => tot > 0 ? ((part / tot) * 100).toFixed(1) + '%' : '0.0%';
  const fb = n => n >= 1073741824 ? (n / 1073741824).toFixed(2) + ' GB'
    : n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB'
    : n >= 1024 ? (n / 1024).toFixed(1) + ' KB' : Math.round(n || 0) + ' B';
  const clock = ms => ms ? new Date(ms).toISOString().slice(11, 19) : '--:--:--';
  const shortSlice = s => String(s || '').replace(/^system\.slice\//, '');
  const fmtBytes = b => b >= 1024 ? (b / 1024).toFixed(1) + ' KB' : Math.round(b || 0) + ' B';
  const nowMs = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());

  // Surgical DOM helpers: write only when values change to avoid layout thrashing.
  function setText(el, val) {
    if (!el) return;
    const s = String(val);
    if (el.textContent !== s) el.textContent = s;
  }
  function setWidth(el, pctVal) {
    if (!el) return;
    const w = Math.max(0, Math.min(100, pctVal)).toFixed(2) + '%';
    if (el.style.width !== w) el.style.width = w;
  }
  function setHidden(el, flag) {
    if (!el) return;
    const h = !!flag;
    if (el.hidden !== h) el.hidden = h;
  }
  function setHtml(el, html) {
    if (!el || el._lastHtml === html) return;
    el._lastHtml = html;
    el.innerHTML = html;
  }

  function stackHtml(cat, total, large = false) {
    const segs = CAT_KEYS.map(k => {
      const w = total > 0 ? (cat[k] / total) * 100 : 0;
      return `<div class="stack-seg" data-cat="${k}" style="width:${w.toFixed(2)}%;background:var(${CAT_COL[k]})"></div>`;
    }).join('');
    return `<div class="stack ${large ? 'stack-lg' : ''}">${segs}</div>`;
  }

  function patchStack(el, cat, total) {
    if (!el) return;
    for (const k of CAT_KEYS) {
      const seg = el.querySelector && el.querySelector(`[data-cat="${k}"]`);
      if (seg) setWidth(seg, total > 0 ? (cat[k] / total) * 100 : 0);
    }
  }

  function legendHtml() {
    return CAT_KEYS.map(k =>
      `<span class="leg-item"><span class="swatch" style="background:var(${CAT_COL[k]})"></span><span>${CAT_LABEL[k]}</span></span>`
    ).join('');
  }

  function svcTagHtml(name) {
    const c = SVC_COL[name] || '--c-cpu';
    return `<span class="svc-tag" style="--tone:var(${c})">${esc(name)}</span>`;
  }

  function overrideLabel(ov) {
    if (!ov) return '';
    if (ov.killed) return 'Killed';
    const parts = [];
    if (ov.cpuCapRatio != null) parts.push(`CPU ${Math.round(ov.cpuCapRatio * 100)}%`);
    if (ov.memHighBytes != null) parts.push(`MEM ${Math.round(ov.memHighBytes / 1048576)} MiB`);
    return parts.join(' · ');
  }

  // Lightweight inline SVG donut chart (zero external deps, crisp at all DPIs).
  function donutSvg(items, total, centerVal, centerSub) {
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

  // Resolve CSS theme colours once per paint for High-DPI <canvas>.
  function resolvePalette() {
    const fallback = {
      compute: '#3b82f6', memory: '#a855f7', storage: '#22c55e', network: '#f97316',
      err: '#ef4444', border: 'rgba(148,163,184,0.22)', muted: '#94a3b8', fg: '#e2e8f0'
    };
    if (typeof getComputedStyle === 'undefined' || !document.documentElement) return fallback;
    const cs = getComputedStyle(document.documentElement);
    const get = (v, fbVal) => (cs.getPropertyValue(v) || '').trim() || fbVal;
    return {
      compute: get('--c-cpu', fallback.compute),
      memory: get('--c-mem', fallback.memory),
      storage: get('--c-disk', fallback.storage),
      network: get('--c-tx', fallback.network),
      err: get('--c-err', fallback.err),
      border: get('--border', fallback.border),
      muted: get('--fg-muted', fallback.muted),
      fg: get('--fg', fallback.fg)
    };
  }

  // High-DPI streaming stacked bar timeline with anomaly bands, diamond markers & hover crosshair.
  function drawTimeline(canvas, history, opts = {}) {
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

      // Distinct anomaly vertical band behind anomalous ticks
      if (h.anomaly) {
        ctx.fillStyle = 'rgba(239, 68, 68, 0.12)';
        ctx.fillRect(x - 0.5, padT, step, plotH);
      }

      let y = padT + plotH;
      for (const k of CAT_KEYS) {
        const ph = (h[k] / maxVal) * plotH;
        if (ph <= 0) continue;
        y -= ph;
        ctx.fillStyle = pal[k];
        ctx.fillRect(x, y, bw, ph);
      }

      // Red diamond marker above anomalous ticks (shape + colour, not colour alone)
      if (h.anomaly) {
        const mx = x + bw / 2, my = Math.max(padT + 4, y - 6);
        ctx.fillStyle = pal.err;
        ctx.beginPath();
        ctx.moveTo(mx, my - 3.5); ctx.lineTo(mx + 3.5, my);
        ctx.lineTo(mx, my + 3.5); ctx.lineTo(mx - 3.5, my);
        ctx.closePath();
        ctx.fill();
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

  function bindChartHover(canvas, tooltipEl, getHistory, onChange) {
    if (!canvas || typeof canvas.addEventListener !== 'function') return;
    const slots = 60, padL = 52, padR = 8;
    canvas.addEventListener('mousemove', e => {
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
          `<div class="tt-row"><b>${clock(h.t)}</b><span class="num" style="color:var(--c-cost)"><b>${usdHr(tot)}/hr</b></span></div>` +
          `<div class="tt-row muted"><span>Projected</span><span class="num">${usdMo(tot * 730)}/mo</span></div>` +
          CAT_KEYS.map(k => `<div class="tt-row"><span style="color:var(${CAT_COL[k]})">${CAT_LABEL[k]}</span><span class="num">${usdHr(h[k])}</span></div>`).join('') +
          (h.anomaly ? `<div style="color:var(--c-err);font-weight:600;margin-top:3px">Anomaly active</div>` : '');
        setHidden(tooltipEl, false);
      }
    });
    canvas.addEventListener('mouseleave', () => {
      onChange(-1);
      setHidden(tooltipEl, true);
    });
  }

  root.VarangianUI = {
    CAT_KEYS, CAT_LABEL, CAT_COL, SVC_COL,
    icon, esc, usdHr, usdDay, usdMo, pct, fb, clock, shortSlice, fmtBytes, nowMs,
    setText, setWidth, setHidden, setHtml, stackHtml, patchStack, legendHtml, svcTagHtml,
    overrideLabel, donutSvg, drawTimeline, bindChartHover
  };
})(typeof window !== 'undefined' ? window : globalThis);
