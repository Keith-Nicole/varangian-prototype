// Bottom Panel Webview — Live Cost Pulse Strip (compact horizontal layout, surgical DOM + Canvas).
(function () {
  const vscode = acquireVsCodeApi();
  const UI = window.VarangianUI;
  const app = document.getElementById('app');

  let S = null;
  let paused = false;
  let hoverIdx = -1;
  const rowMap = new Map();

  app.innerHTML = `
    <div class="banner" id="pn-offline" style="--tone:var(--c-err)" hidden>
      <div class="banner-left">${UI.icon('alert')}<span class="banner-title">Daemon disconnected — cost pulse paused</span></div>
      <button class="primary" id="pn-reconnect">Connect</button>
    </div>

    <div class="panel-grid">
      <div class="card">
        <div class="card-title">
          <span style="display:inline-flex;align-items:center;gap:6px">
            ${UI.icon('activity', 'ic-sm')}
            <span>Live Cost Pulse</span>
            <span class="num" style="color:var(--c-cost);font-size:12px" id="pn-rate">$0.0000/hr</span>
            <span class="num muted" id="pn-mo">($0.00/mo)</span>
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
        <div class="legend" style="margin-top:4px;justify-content:space-between">
          <span class="legend">${UI.legendHtml()}</span>
          <span class="num muted" id="pn-overhead">Patch 0.00 ms · 0 B</span>
        </div>
      </div>

      <div class="card" style="display:flex;flex-direction:column;justify-content:space-between">
        <div>
          <div class="card-title">
            <span>Top Cost Movers &amp; Alerts</span>
            <span class="pill" id="pn-anom-pill" role="status" aria-atomic="true">Nominal</span>
          </div>
          <div class="banner" id="pn-anom" style="--tone:var(--c-tx);padding:6px 9px;margin-bottom:6px" hidden>
            <div class="banner-left">
              ${UI.icon('alert', 'ic-sm')}
              <span class="truncate" id="pn-anom-txt"></span>
            </div>
            <button class="rem rem-xs" id="pn-anom-rem">${UI.icon('zap', 'ic-sm')} Fix</button>
          </div>
          <div id="pn-movers"></div>
          <div class="muted" id="pn-empty" style="font-size:11.5px;padding:8px 0">Waiting for telemetry…</div>
        </div>
        <div class="kpi-sub" style="margin-top:6px;padding-top:6px;border-top:1px solid var(--border);justify-content:space-between">
          <span class="num muted" id="pn-host">—</span>
          <span><span class="num" style="color:var(--c-carbon)" id="pn-co2">0.0 gCO₂/hr</span> · <span class="num" style="color:var(--c-water)" id="pn-water">0.00 L/hr</span></span>
        </div>
      </div>
    </div>
  `;

  const $ = id => document.getElementById(id);
  const el = {
    offline: $('pn-offline'), rate: $('pn-rate'), mo: $('pn-mo'),
    pause: $('pn-pause'), canvas: $('pn-canvas'), tip: $('pn-tip'),
    overhead: $('pn-overhead'), anomPill: $('pn-anom-pill'),
    anom: $('pn-anom'), anomTxt: $('pn-anom-txt'), anomRem: $('pn-anom-rem'),
    movers: $('pn-movers'), empty: $('pn-empty'),
    host: $('pn-host'), co2: $('pn-co2'), water: $('pn-water')
  };

  let topAnomSlice = '';

  function makeMover(slice) {
    const row = document.createElement('div');
    row.className = 'mover-row';
    row.dataset.slice = slice;
    row.innerHTML = `
      <span class="truncate" style="font-weight:600" title="${UI.esc(slice)}">${UI.esc(UI.shortSlice(slice))}</span>
      <div data-role="stack">${UI.stackHtml({ compute: 0, memory: 0, storage: 0, network: 0 }, 0)}</div>
      <span class="num" style="color:var(--c-cost);font-weight:700" data-role="hr"></span>
      <button class="rem rem-xs" data-remediate="${UI.esc(slice)}" aria-label="Remediate ${UI.esc(slice)}" title="Remediate ${UI.esc(slice)}">${UI.icon('zap', 'ic-sm')}</button>
    `;
    return row;
  }

  function redraw() {
    if (!S) return;
    UI.drawTimeline(el.canvas, S.history || [], { hoverIdx, height: 124 });
  }

  function patch() {
    if (!S) return;
    const t0 = UI.nowMs();
    UI.setHidden(el.offline, S.connected);
    const prof = S.profile;
    UI.setText(el.host, prof ? `${prof.type} · ${prof.az}` : '—');

    if (S.totals) {
      UI.setText(el.rate, UI.usdHr(S.totals.usdHr) + '/hr');
      UI.setText(el.mo, `(${UI.usdMo(S.totals.usdMo)}/mo)`);
      UI.setText(el.co2, S.totals.gco2Hr.toFixed(1) + ' gCO₂/hr');
      UI.setText(el.water, S.totals.waterHr.toFixed(2) + ' L/hr');
    }

    const anoms = S.anomalies || [];
    UI.setHidden(el.anom, !anoms.length);
    if (anoms.length) {
      topAnomSlice = anoms[0].slice;
      el.anomPill.className = 'pill pill-tone';
      el.anomPill.style.setProperty('--tone', 'var(--c-tx)');
      UI.setText(el.anomPill, `${anoms.length} Alert${anoms.length > 1 ? 's' : ''}`);
      UI.setText(el.anomTxt, `${UI.shortSlice(anoms[0].slice)}: ${anoms[0].title}`);
    } else {
      topAnomSlice = '';
      el.anomPill.className = 'pill pill-tone';
      el.anomPill.style.setProperty('--tone', 'var(--c-disk)');
      UI.setText(el.anomPill, S.connected ? 'Nominal' : 'Offline');
    }

    const slices = (S.topSlices || []).slice(0, 5);
    UI.setHidden(el.empty, slices.length > 0);
    const seen = new Set();
    for (const g of slices) {
      seen.add(g.slice);
      let row = rowMap.get(g.slice);
      if (!row) { row = makeMover(g.slice); rowMap.set(g.slice, row); }
      UI.patchStack(row.querySelector('[data-role="stack"]'), g.cat, g.usdHr);
      UI.setText(row.querySelector('[data-role="hr"]'), UI.usdHr(g.usdHr));
      el.movers.appendChild(row);
    }
    for (const [k, row] of rowMap.entries()) {
      if (!seen.has(k)) { row.remove(); rowMap.delete(k); }
    }

    redraw();
    const dt = UI.nowMs() - t0;
    UI.setText(el.overhead, `Patch ${dt.toFixed(2)} ms · ${UI.fmtBytes(S.ipcBytes || 0)}`);
  }

  UI.bindChartHover(el.canvas, el.tip, () => (S && S.history) || [], idx => {
    hoverIdx = idx;
    redraw();
  });

  document.addEventListener('click', e => {
    const t = e.target;
    if (!t || !t.closest) return;
    if (t.closest('#pn-open')) vscode.postMessage({ type: 'openConsole', tab: 'overview' });
    else if (t.closest('#pn-reconnect')) vscode.postMessage({ type: 'connect' });
    else if (t.closest('#pn-pause')) {
      paused = !paused;
      el.pause.innerHTML = UI.icon(paused ? 'play' : 'pause', 'ic-sm');
      el.pause.setAttribute('title', paused ? 'Resume live chart' : 'Pause live chart');
      el.pause.setAttribute('aria-label', paused ? 'Resume live chart' : 'Pause live chart');
      if (!paused && S) patch();
    } else if (t.closest('#pn-anom-rem') && topAnomSlice) {
      vscode.postMessage({ type: 'remediate', slice: topAnomSlice });
    } else {
      const rem = t.closest('[data-remediate]');
      if (rem) vscode.postMessage({ type: 'remediate', slice: rem.dataset.remediate });
    }
  });

  window.addEventListener('message', e => {
    S = e.data;
    if (!paused) patch();
  });
  vscode.postMessage({ type: 'ready' });
})();
