// Bottom Panel Webview — Live Cost Pulse Strip (contract v1.0, surgical DOM + Canvas).
(function () {
  // DOM boundary: static ids below come from the template; a missing node is a
  // wiring bug that should fail loudly (the pre-migration code did the same).
  const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
  const vscode = acquireVsCodeApi();
  const UI = window.VarangianUI;
  const app = $('app');

  let S: ViewUpdate | null = null;
  let paused = false;
  let hoverIdx = -1;
  const rowMap = new Map<string, HTMLDivElement>();

  app.innerHTML = `
    <div class="banner" id="pn-offline" style="--tone:var(--crit)" hidden>
      <div class="banner-left">${UI.icon('alert')}<span class="banner-title" id="pn-offline-title">Daemon disconnected — cost pulse paused</span></div>
      <button class="primary" id="pn-reconnect">Connect</button>
    </div>

    <div class="panel-grid">
      <div class="card">
        <div class="card-title">
          <span style="display:inline-flex;align-items:center;gap:6px;min-width:0">
            ${UI.icon('activity', 'ic-sm')}
            <span>Workload burn</span>
            <span class="num" style="font-weight:500;color:var(--fg)" id="pn-rate">$0.0000/hr</span>
            <span class="num muted" id="pn-mo">$0.00/mo</span>
          </span>
          <span class="toolbar">
            <button class="icon-btn" id="pn-pause" title="Pause live chart" aria-label="Pause live chart">${UI.icon('pause', 'ic-sm')}</button>
            <button class="icon-btn" id="pn-open" title="Open FinOps Studio" aria-label="Open FinOps Studio">${UI.icon('external', 'ic-sm')}</button>
          </span>
        </div>
        <div class="chart-box">
          <canvas class="chart-canvas" id="pn-canvas" aria-label="Real-time stacked hourly cost timeline"></canvas>
          <div class="tooltip" id="pn-tip" hidden></div>
        </div>
        <div class="legend" style="margin-top:6px;justify-content:space-between">
          <span class="legend">${UI.legendHtml()}</span>
          <span class="num muted" id="pn-overhead">Patch 0.00 ms · 0 B</span>
        </div>
      </div>

      <div class="card" style="display:flex;flex-direction:column;justify-content:space-between">
        <div>
          <div class="card-title">
            <span>Top cost movers</span>
            <span class="pill" id="pn-anom-pill" role="status" aria-atomic="true">Nominal</span>
          </div>
          <div class="banner" id="pn-anom" style="--tone:var(--warn);padding:6px 9px" hidden>
            <div class="banner-left">
              ${UI.icon('alert', 'ic-sm')}
              <span class="truncate" id="pn-anom-txt"></span>
            </div>
          </div>
          <div id="pn-movers"></div>
          <div class="muted" id="pn-empty" style="font-size:11px;padding:8px 0">Waiting for telemetry…</div>
        </div>
        <div class="kpi-sub" style="margin-top:6px;padding-top:6px;border-top:1px solid var(--border-subtle);justify-content:space-between;flex-wrap:wrap">
          <span class="num muted" id="pn-host">—</span>
          <span class="num muted" id="pn-sys">System $0.0000/hr</span>
          <span class="num muted" id="pn-health" hidden></span>
          <span><span class="num" id="pn-co2">0.0 gCO₂/hr</span> <span class="dot-sep">·</span> <span class="num" id="pn-water">0.00 L/hr</span></span>
        </div>
      </div>
    </div>
  `;

  const el = {
    offline: $('pn-offline'), offlineTitle: $('pn-offline-title'), rate: $('pn-rate'), mo: $('pn-mo'),
    pause: $('pn-pause'), canvas: $<HTMLCanvasElement>('pn-canvas'), tip: $('pn-tip'),
    overhead: $('pn-overhead'), anomPill: $('pn-anom-pill'),
    anom: $('pn-anom'), anomTxt: $('pn-anom-txt'),
    movers: $('pn-movers'), empty: $('pn-empty'),
    host: $('pn-host'), sys: $('pn-sys'), health: $('pn-health'), co2: $('pn-co2'), water: $('pn-water')
  };

  function makeMover(g: Slice): HTMLDivElement {
    const key = g.cgroup_path || g.cgroup_id;
    const row = document.createElement('div');
    row.className = 'mover-row' + (g.scope === 'system' ? ' scope-system' : '');
    row.dataset.cgroupPath = key;
    row.innerHTML = `
      <span class="truncate" style="font-weight:500" title="${UI.esc(g.slice_name || key)}">${UI.esc(UI.displaySliceName(g.slice_name || key))}</span>
      <div class="svc-bar" data-role="bar"><span data-bar-fill style="width:0%"></span></div>
      <span class="num row-value" data-role="hr"></span>
      <span data-role="action" class="mover-action"></span>
    `;
    return row;
  }

  function redraw(): void {
    if (!S) return;
    const history = (S.view_state && S.view_state.history) || [];
    UI.drawTimeline(el.canvas, history, { hoverIdx, height: 124 });
  }

  function patch(): void {
    if (!S) return;
    const t0 = UI.nowMs();
    const hb = S.host_banner;
    const snap = S.cost_snapshot;
    const totals: Partial<Totals> = (snap && snap.totals) || {};
    const isReplay = S.data_source === 'replay';
    const work: Partial<CostTotals> = totals.workloads_only || {};
    const env: Partial<EnvironmentalTotals> = totals.environmental || {};
    const conn: Connection = (snap && snap.connection) || {
      state: S.connected ? 'connected' : 'disconnected',
      retry_in_ms: null, dropped_frames: 0, malformed_lines: 0, seq_gaps: 0
    };
    const warnings: Warning[] = (snap && snap.warnings) || [];

    UI.setHidden(el.offline, conn.state === 'connected');
    UI.setText(el.offlineTitle, conn.state === 'reconnecting' ? 'Daemon reconnecting — cost pulse paused' : 'Daemon disconnected — cost pulse paused');
    UI.setText(el.host, hb ? `${hb.instance_type} · ${hb.availability_zone}` : '—');

    if (snap) {
      UI.setText(el.rate, UI.usdHr(work.direct_usd_hr) + '/hr');
      UI.setText(el.mo, UI.usdMo(work.projected_monthly_usd) + '/mo');
      UI.setText(el.co2, Number(env.gco2eq_hr || 0).toFixed(1) + ' gCO₂/hr');
      UI.setText(el.water, Number(env.water_liters_hr || 0).toFixed(2) + ' L/hr');
      UI.setText(el.sys, 'System ' + UI.usdHr((totals.system_overhead || {}).direct_usd_hr) + '/hr');
    }

    const health: string[] = [];
    if (conn.dropped_frames) health.push(`${conn.dropped_frames} dropped`);
    if (conn.malformed_lines) health.push(`${conn.malformed_lines} malformed`);
    if (conn.seq_gaps) health.push(`${conn.seq_gaps} gaps`);
    UI.setHidden(el.health, !health.length);
    UI.setText(el.health, health.join(' · '));

    const warns = warnings.filter(w => w.severity !== 'info');
    UI.setHidden(el.anom, !warns.length);
    if (warns.length) {
      el.anomPill.className = 'pill chip-warn';
      UI.setText(el.anomPill, UI.plural(warns.length, 'warning'));
      UI.setHtml(el.anomTxt, `<span class="anom-code">${UI.esc(warns[0].code)}</span>: ${UI.esc(warns[0].message)}`);
    } else {
      el.anomPill.className = 'pill';
      UI.setText(el.anomPill, conn.state === 'connected' ? (isReplay ? 'Replay' : 'Nominal') : conn.state);
    }

    const slices = ((snap && snap.slices) || []).slice(0, 5);
    UI.setHidden(el.empty, slices.length > 0);
    const maxUsd = Math.max(1e-9, ...slices.map(x => x.direct_usd_hr));
    const seen = new Set<string>();
    for (const g of slices) {
      const key = g.cgroup_path || g.cgroup_id;
      seen.add(key);
      let row = rowMap.get(key);
      if (!row) { row = makeMover(g); rowMap.set(key, row); }
      UI.setWidth(row.querySelector('[data-bar-fill]'), (g.direct_usd_hr / maxUsd) * 100);
      UI.setText(row.querySelector('[data-role="hr"]'), UI.usdHr(g.direct_usd_hr) + '/hr');
      const cat: Partial<CategoryTotals> = g.categories || {};
      const split = UI.CAT_KEYS.map(k => `${UI.CAT_LABEL[k]} ${UI.usdHr(cat[`${k}_usd_hr`])}/hr`).join(' · ');
      row.setAttribute('title', `${g.slice_name} — ${split}`);
      row.className = 'mover-row' + (g.scope === 'system' ? ' scope-system' : '');
      const action = row.querySelector('[data-role="action"]');
      if (action) {
        if (g.remediable) {
          UI.setHtml(action, `<button class="rem rem-xs" data-remediate="${UI.esc(key)}" aria-label="Remediate ${UI.esc(g.slice_name)}" title="Remediate ${UI.esc(g.slice_name)}">${UI.icon('zap', 'ic-sm')}</button>`);
        } else if (g.scope === 'system') {
          const tip = 'Denylisted system slice (target_protected)';
          UI.setHtml(action, `<span class="chip protected-chip" title="${tip}" aria-label="${tip}">${UI.icon('lock', 'ic-sm')} <span class="chip-label">Protected</span></span>`);
        } else {
          const tip = 'Not remediable (outside workload slice)';
          UI.setHtml(action, `<span class="chip readonly-chip" title="${tip}" aria-label="${tip}">${UI.icon('eye', 'ic-sm')} <span class="chip-label">Read-only</span></span>`);
        }
      }
      el.movers.appendChild(row);
    }
    for (const [k, row] of rowMap.entries()) {
      if (!seen.has(k)) { row.remove(); rowMap.delete(k); }
    }

    redraw();
    const dt = UI.nowMs() - t0;
    UI.setText(el.overhead, `Patch ${dt.toFixed(2)} ms · ${UI.fmtBytes(S.ipcBytes || 0)}`);
  }

  UI.bindChartHover(el.canvas, el.tip, () => ((S && S.view_state && S.view_state.history) || []), idx => {
    hoverIdx = idx;
    redraw();
  });

  document.addEventListener('click', (e: MouseEvent) => {
    const t = e.target as Element | null;
    if (!t || !t.closest) return;
    if (t.closest('#pn-open')) vscode.postMessage({ type: 'openConsole', tab: 'overview' });
    else if (t.closest('#pn-reconnect')) vscode.postMessage({ type: 'connect' });
    else if (t.closest('#pn-pause')) {
      paused = !paused;
      el.pause.innerHTML = UI.icon(paused ? 'play' : 'pause', 'ic-sm');
      el.pause.setAttribute('title', paused ? 'Resume live chart' : 'Pause live chart');
      el.pause.setAttribute('aria-label', paused ? 'Resume live chart' : 'Pause live chart');
      if (!paused && S) patch();
    } else {
      const rem = t.closest('[data-remediate]') as HTMLElement | null;
      if (rem) vscode.postMessage({ type: 'remediate', slice: rem.dataset.remediate });
    }
  });

  window.addEventListener('message', (e: MessageEvent<ViewUpdate | undefined>) => {
    const msg = e.data;
    if (!msg || !UI.checkSchema(msg)) return;
    S = msg;
    if (!paused) patch();
  });
  vscode.postMessage({ type: 'ready' });
})();
