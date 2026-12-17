// Full Dashboard Webview — Project Varangian FinOps Studio (contract v1.0, surgical DOM + Canvas).
(function () {
  // DOM boundary: static ids below come from the template; a missing node is a
  // wiring bug that should fail loudly (the pre-migration code did the same).
  const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
  const vscode = acquireVsCodeApi();
  const UI = window.VarangianUI;
  const app = $('app');

  const TABS: [DashboardTab, string][] = [
    ['overview', 'Cost Overview'],
    ['processes', 'Live Processes'],
    ['carbon', 'Carbon & Water'],
    ['remediation', 'Remediation & Audit']
  ];

  let S: ViewUpdate | null = null;
  let activeTab: DashboardTab = 'overview';
  let paused = false;
  let demoOpen = false;
  let hoverIdx = -1;
  let searchQuery = '';
  let sortKey = 'usd';
  let sortDir = -1;
  let costMode = 'direct';
  let selectedProcessKey: string | null = null;
  const sliceRowMap = new Map<string, HTMLTableRowElement>();

  const AMORTIZED_TIP = 'Amortized spreads the full provisioned host rate across workload rows. On a quiet host a 1% CPU process can therefore show close to the full host rate.';

  app.innerHTML = `
    <header class="topbar">
      <div class="brand">
        <span class="brand-mark">${UI.icon('shield', 'ic-lg')}</span>
        <div style="min-width:0">
          <div class="brand-name">Varangian <span class="brand-dim">FinOps Studio</span></div>
          <div class="brand-sub" id="db-host">Connecting to host telemetry…</div>
          <div class="pricing-line" id="db-pricing">Pricing provenance pending…</div>
        </div>
      </div>
      <div class="toolbar">
        <span class="pill" id="db-status" role="status" aria-atomic="true">
          <span class="dot dot-live" id="db-dot"></span>
          <span id="db-status-txt">Waiting</span>
        </span>
        <span class="num muted health" id="db-health" hidden></span>
        <button class="pill warn-count" id="db-warn" hidden title="Engine warnings" aria-label="Engine warnings">${UI.icon('alert', 'ic-sm')}<span id="db-warn-n" class="num">0</span></button>
        <button id="db-export" class="ghost" title="Export FOCUS 1.2 CSV from the engine">${UI.icon('external', 'ic-sm')} Export FOCUS 1.2 CSV</button>
        <button id="db-pause" title="Pause live stream" aria-label="Pause live stream">${UI.icon('pause', 'ic-sm')} <span id="db-pause-lbl">Pause</span></button>
        <div class="demo-wrap" id="db-demo-wrap" hidden>
          <button id="db-demo-btn" aria-expanded="false">${UI.icon('sliders', 'ic-sm')} Mock demo</button>
          <div class="popover" id="db-demo-pop" hidden>
            <div class="popover-head">Mock scenario</div>
            <button id="db-demo-spike">${UI.icon('flame', 'ic-sm')} <span id="db-spike-lbl">Inject Cross-AZ Spike</span></button>
            <button id="db-demo-reset">${UI.icon('reset', 'ic-sm')} Reset remediations</button>
            <button id="db-demo-conn">${UI.icon('disconnect', 'ic-sm')} <span id="db-conn-lbl">Simulate Disconnect</span></button>
          </div>
        </div>
      </div>
    </header>

    <p class="egress-note" id="db-egress-note">AWS account-wide 100 GB/month free egress is not subtracted per host; marginal egress rates are list equivalents.</p>

    <div class="banner" id="db-offline" style="--tone:var(--crit)" hidden>
      <div class="banner-left">${UI.icon('alert')}<span class="banner-title" id="db-offline-title">Daemon disconnected.</span><span class="muted">Showing the last captured snapshot.</span></div>
      <button class="primary" id="db-reconnect">Reconnect</button>
    </div>

    <nav class="tabs" id="db-tabs" role="tablist" aria-label="FinOps Studio sections">
      ${TABS.map(([k, label]) =>
        `<button class="tab" role="tab" id="tab-${k}" data-tab="${k}" aria-selected="${k === activeTab}" tabindex="${k === activeTab ? 0 : -1}">${label}${
          k === 'overview' ? ' <span class="tab-badge" id="badge-anom" hidden>0</span>'
          : k === 'processes' ? ' <span class="tab-badge" id="badge-procs" hidden>0</span>'
          : k === 'remediation' ? ' <span class="tab-badge" id="badge-remed" hidden>0</span>'
          : ''
        }</button>`
      ).join('')}
    </nav>

    <main>
      <!-- TAB 1: COST OVERVIEW -->
      <section id="sec-overview" role="tabpanel" aria-labelledby="tab-overview">
        <div id="ov-anomalies"></div>

        <div class="grid-kpis">
          <div class="card">
            <div class="card-title"><span>Workload burn (direct)</span><span class="hint">Projected ×730h</span></div>
            <div class="kpi-val num" id="kpi-hr">$0.0000/hr</div>
            <div class="kpi-sub">
              <span class="num" id="kpi-day">$0.00/day</span>
              <span class="dot-sep">·</span>
              <span class="num" id="kpi-mo">$0.00/mo</span>
            </div>
            <div class="kpi-sub"><span class="num muted" id="ov-system">System overhead $0.0000/hr</span></div>
          </div>

          <div class="card">
            <div class="card-title"><span>Host reconciliation</span><span class="hint num" id="kpi-host-rate">$0.00/hr EC2</span></div>
            <div class="kpi-val num" id="kpi-full-bill">$0.0000/hr</div>
            <div class="host-grid">
              <div class="mini-stat"><div class="k">Provisioned</div><div class="v num" id="kpi-prov">$0.00</div></div>
              <div class="mini-stat"><div class="k">Idle host</div><div class="v num" id="kpi-idle-host">$0.00</div></div>
              <div class="mini-stat"><div class="k">NAT uptime</div><div class="v num" id="kpi-nat">$0.00</div></div>
              <div class="mini-stat"><div class="k">Public IPv4</div><div class="v num" id="kpi-ipv4">$0.00</div></div>
            </div>
            <div class="recon-list" id="ov-recon"></div>
            <div class="kpi-sub"><span class="num muted" id="kpi-used-host">$0.00 used</span><span class="dot-sep">·</span><span class="num muted" id="kpi-ext-host">$0.00 NAT/IPv4</span></div>
          </div>

          <div class="card">
            <div class="card-title"><span>Primary workload driver</span><span class="hint num" id="kpi-top-share">0%</span></div>
            <div class="kpi-val truncate" style="font-size:20px" id="kpi-top-slice">—</div>
            <div class="kpi-sub">
              <span class="num" id="kpi-top-val">$0.0000/hr</span>
              <span class="dot-sep">·</span>
              <span id="kpi-top-cat">—</span>
            </div>
          </div>

          <div class="card">
            <div class="card-title"><span>GreenOps footprint</span><button class="sort-btn" data-jump="carbon">Details</button></div>
            <div class="kpi-val num" id="kpi-co2">0.0 gCO₂/hr</div>
            <div class="kpi-sub">
              <span class="num" id="kpi-water">0.00 L/hr water</span>
              <span class="dot-sep">·</span>
              <span class="num" id="kpi-pids">0 processes</span>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-title">
            <span>Cost burn timeline <span class="hint">60-tick window · hover to inspect</span></span>
            <span class="legend">${UI.legendHtml()} <span class="leg-item"><span class="swatch-anom"></span><span>Warning</span></span></span>
          </div>
          <div class="chart-box">
            <canvas class="chart-canvas" id="db-canvas" aria-label="Stacked hourly cost over time"></canvas>
            <div class="tooltip" id="db-tip" hidden></div>
          </div>
        </div>

        <div class="grid-2">
          <div class="card">
            <div class="card-title"><span>Workload cost attribution</span><span class="hint">category &amp; AWS services</span></div>
            <div class="donut-wrap">
              <div id="ov-donut"></div>
              <div class="bar-list" id="ov-cats"></div>
            </div>
            <div class="card-title" style="margin-top:var(--gap);padding-top:var(--gap);border-top:1px solid var(--border-subtle)"><span>AWS service breakdown</span></div>
            <div class="bar-list" id="ov-svcs"></div>
          </div>

          <div class="card">
            <div class="card-title">
              <span>Top cost slices</span>
              <span class="toolbar">
                <span class="toggle-group" role="group" aria-label="Cost basis">
                  <button class="toggle-btn active" id="ov-mode-direct" data-cost-mode="direct" aria-pressed="true">Direct</button>
                  <button class="toggle-btn" id="ov-mode-amortized" data-cost-mode="amortized" aria-pressed="false" title="${AMORTIZED_TIP}">Amortized</button>
                </span>
              </span>
            </div>
            <div class="table-wrap">
              <table>
                <thead><tr><th class="col-slice">Slice</th><th class="num" id="ov-cost-head">Direct /hr</th><th>Share of burn</th><th class="cell-action">Action</th></tr></thead>
                <tbody id="ov-slices"></tbody>
              </table>
            </div>
          </div>
        </div>

        <details class="rates-card" id="ov-rates-card">
          <summary><span id="ov-rates-label">Rates used</span><span class="hint">pricing_meta.unit_rates</span></summary>
          <div class="table-wrap">
            <table>
              <thead><tr><th>Rate key</th><th class="num">Unit rate</th></tr></thead>
              <tbody id="ov-rates"></tbody>
            </table>
          </div>
        </details>

        <p class="foot-note">
          <b>Allocation model:</b> 9:1 compute/memory split (90% EC2 rate → vCPU, 10% → memory). Storage apportions provisioned gp3 cost by IOPS share. Network bills outbound TX on <code>PublicInternetEgress</code> and <code>CrossAZTransfer</code>. <b>Workload burn</b> excludes system overhead; <b>Host reconciliation</b> shows provisioned, NAT, public IPv4 and idle capacity. Protected system slices are denylisted from remediation.
        </p>
      </section>

      <!-- TAB 2: LIVE PROCESSES -->
      <section id="sec-processes" role="tabpanel" aria-labelledby="tab-processes" hidden>
        <div class="filter-bar">
          <div class="search-wrap">
            ${UI.icon('search', 'ic-sm')}
            <input class="search-input" id="pr-search" type="search" placeholder="Filter by slice, process, tgid, process_key, or AWS service…" aria-label="Filter processes">
          </div>
          <span class="pill num" id="pr-count">0 processes</span>
          <span class="pill num muted" id="pr-ts">--:--:--</span>
          <span class="toggle-group" role="group" aria-label="Cost basis">
            <button class="toggle-btn active" id="pr-mode-direct" data-cost-mode="direct" aria-pressed="true">Direct</button>
            <button class="toggle-btn" id="pr-mode-amortized" data-cost-mode="amortized" aria-pressed="false" title="${AMORTIZED_TIP}">Amortized</button>
          </span>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Slice</th>
                <th class="num"><button class="sort-btn" data-sort="pid">PID</button></th>
                <th>Process</th>
                <th class="num" id="pr-cost-head"><button class="sort-btn" data-sort="usd">Direct /hr</button></th>
                <th class="num"><button class="sort-btn" data-sort="cpu">CPU % / Δ ns</button></th>
                <th class="num"><button class="sort-btn" data-sort="rss">RSS memory</button></th>
                <th class="num">Disk R / W (ops)</th>
                <th class="num">Net TX / RX</th>
                <th>AWS service</th>
              </tr>
            </thead>
            <tbody id="pr-body"></tbody>
          </table>
        </div>
        <p class="foot-note">Rows are keyed by <code>process_key</code> (<code>tgid:start_time_ticks</code>) so PID reuse never merges unrelated processes. <code>cgroup_id</code> stays a string end-to-end.</p>
      </section>

      <!-- TAB 3: CARBON & WATER -->
      <section id="sec-carbon" role="tabpanel" aria-labelledby="tab-carbon" hidden>
        <div class="grid-kpis">
          <div class="card">
            <div class="card-title"><span class="kpi-label">${UI.icon('cloud', 'label-ic')} Carbon rate</span></div>
            <div class="kpi-val num" id="cb-co2">0.0 gCO₂eq/hr</div>
            <div class="kpi-sub num" id="cb-co2-mo">0.0 kgCO₂eq/mo</div>
          </div>
          <div class="card">
            <div class="card-title"><span class="kpi-label">${UI.icon('beaker', 'label-ic')} Water rate</span></div>
            <div class="kpi-val num" id="cb-water">0.00 L/hr</div>
            <div class="kpi-sub num" id="cb-water-mo">0.0 L/mo</div>
          </div>
          <div class="card">
            <div class="card-title"><span class="kpi-label">${UI.icon('graph', 'label-ic')} Grid carbon intensity</span></div>
            <div class="kpi-val num" id="cb-grid">—</div>
            <div class="kpi-sub" id="cb-src">environmental.source_label</div>
          </div>
          <div class="card">
            <div class="card-title"><span class="kpi-label">${UI.icon('flame', 'label-ic')} PUE <span class="dot-sep">·</span> ${UI.icon('beaker', 'label-ic')} WUE <span class="dot-sep">·</span> ${UI.icon('zap', 'label-ic')} Power envelope</span></div>
            <div class="kpi-val num" style="font-size:20px" id="cb-pue">—</div>
            <div class="kpi-sub num" id="cb-watts">—</div>
          </div>
        </div>
        <div class="card">
          <div class="card-title"><span>Per-slice carbon &amp; water attribution</span></div>
          <div class="table-wrap">
            <table>
              <thead><tr><th class="col-slice">Slice</th><th class="num">Carbon / hr</th><th class="num">Water / hr</th><th>Relative share</th></tr></thead>
              <tbody id="cb-body"></tbody>
            </table>
          </div>
        </div>
        <p class="foot-note"><b>Energy model:</b> <code>E = [(Pmin · share + (Pmax − Pmin) · util) · PUE] · Δt</code>. Carbon = <code>E · gridIntensity</code>; Water = <code>E · WUE</code>. Environmental figures are placeholder mock values.</p>
      </section>

      <!-- TAB 4: REMEDIATION & AUDIT -->
      <section id="sec-remediation" role="tabpanel" aria-labelledby="tab-remediation" hidden>
        <div class="grid-2">
          <div class="card">
            <div class="card-title">
              <span>Active cgroup slices</span>
              <button id="rm-reset" hidden>${UI.icon('reset', 'ic-sm')} Reset mock</button>
            </div>
            <div class="table-wrap">
              <table>
                <thead><tr><th class="col-slice">Slice</th><th class="num">Direct burn</th><th>Policy</th><th class="cell-action">Action</th></tr></thead>
                <tbody id="rm-slices"></tbody>
              </table>
            </div>
            <p class="foot-note">Protected slices are <b>denylisted</b> system slices. Try remediating <code>ssh.service</code> to verify the <code>-32001 target_protected</code> rejection.</p>
          </div>
          <div class="card">
            <div class="card-title"><span>Remediation &amp; stream audit</span><span class="hint">last 30 events · 5000 ms timeout</span></div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>ID</th><th>Action</th><th>Status</th><th>Target</th><th>Kernel / value</th><th class="num">Latency</th><th>Detail</th></tr></thead>
                <tbody id="rm-log"></tbody>
              </table>
            </div>
          </div>
        </div>
      </section>
    </main>

    <footer class="overhead-bar">
      <span>Varangian · zero-build visibility-gated frontend · contract v1.0</span>
      <span class="num" id="db-overhead">Patch 0.00 ms · 0 B IPC</span>
    </footer>
  `;

  const el = {
    host: $('db-host'), pricing: $('db-pricing'), dot: $('db-dot'), statusTxt: $('db-status-txt'),
    health: $('db-health'), warn: $('db-warn'), warnN: $('db-warn-n'),
    pause: $('db-pause'), pauseLbl: $('db-pause-lbl'), exportBtn: $('db-export'),
    offline: $('db-offline'), offlineTitle: $('db-offline-title'),
    badgeAnom: $('badge-anom'), badgeProcs: $('badge-procs'), badgeRemed: $('badge-remed'),
    demoWrap: $('db-demo-wrap'), demoBtn: $('db-demo-btn'), demoPop: $('db-demo-pop'),
    demoSpike: $('db-demo-spike'), spikeLbl: $('db-spike-lbl'), connLbl: $('db-conn-lbl'),
    canvas: $<HTMLCanvasElement>('db-canvas'), tip: $('db-tip'), overhead: $('db-overhead'),
    ovAnoms: $('ov-anomalies'), ovDonut: $('ov-donut'), ovCats: $('ov-cats'),
    ovSvcs: $('ov-svcs'), ovSlices: $('ov-slices'), ovRecon: $('ov-recon'),
    ovSystem: $('ov-system'), ovCostHead: $('ov-cost-head'), ovRates: $('ov-rates'), ovRatesLabel: $('ov-rates-label'),
    prSearch: $<HTMLInputElement>('pr-search'), prCount: $('pr-count'), prTs: $('pr-ts'), prBody: $('pr-body'), prCostHead: $('pr-cost-head'),
    cbCo2: $('cb-co2'), cbCo2Mo: $('cb-co2-mo'), cbWater: $('cb-water'), cbWaterMo: $('cb-water-mo'),
    cbGrid: $('cb-grid'), cbSrc: $('cb-src'), cbPue: $('cb-pue'), cbWatts: $('cb-watts'), cbBody: $('cb-body'),
    rmReset: $('rm-reset'), rmSlices: $('rm-slices'), rmLog: $('rm-log')
  };

  function catOf(categories: Partial<CategoryTotals> | undefined): CatValues {
    const c: Partial<CategoryTotals> = categories || {};
    return {
      compute: c.compute_usd_hr || 0,
      memory: c.memory_usd_hr || 0,
      storage: c.storage_usd_hr || 0,
      network: c.network_usd_hr || 0
    };
  }

  function rateOf(g: { direct_usd_hr: number; amortized_usd_hr: number }): number {
    return costMode === 'amortized' ? g.amortized_usd_hr : g.direct_usd_hr;
  }
  function costLabel(): string { return costMode === 'amortized' ? 'Amortized (host share)' : 'Direct /hr'; }

  function isTab(v: string | null | undefined): v is DashboardTab {
    return v === 'overview' || v === 'processes' || v === 'carbon' || v === 'remediation';
  }

  function setTab(next: DashboardTab): void {
    if (!TABS.some(([k]) => k === next)) return;
    activeTab = next;
    for (const [k] of TABS) {
      const btn = $('tab-' + k);
      const sec = $('sec-' + k);
      const on = k === activeTab;
      if (btn) { btn.setAttribute('aria-selected', String(on)); btn.setAttribute('tabindex', on ? '0' : '-1'); }
      UI.setHidden(sec, !on);
    }
    patch();
  }

  function makeSliceRow(g: Slice): HTMLTableRowElement {
    const key = g.cgroup_path || g.cgroup_id;
    const tr = document.createElement('tr');
    tr.dataset.cgroupPath = key;
    tr.dataset.sliceName = g.slice_name || UI.shortSlice(key);
    const fullName = g.slice_name || key;
    const display = UI.displaySliceName(fullName);
    tr.innerHTML = `
      <td class="col-slice"><div class="row-title slice-name-cell" title="${UI.esc(fullName)}">${UI.esc(display)}</div><div class="row-tags" data-role="tag"></div></td>
      <td class="num"><div class="row-value" data-role="hr"></div><div class="muted" data-role="mo"></div></td>
      <td style="min-width:120px" class="col-share"><div class="svc-bar" data-role="bar"><span data-bar-fill style="width:0%"></span></div></td>
      <td class="cell-action" data-role="action"></td>
    `;
    return tr;
  }

  function patchOverview(snap: CostSnapshot, hb: HostBanner | null): void {
    if (!S) return;
    const t = snap.totals;
    const work: Partial<CostTotals> = t.workloads_only || {};
    const sys: Partial<CostTotals> = t.system_overhead || {};
    const recon: Partial<HostReconciliation> = t.host_reconciliation || {};
    const env: Partial<EnvironmentalTotals> = t.environmental || {};
    const slices = snap.slices || [];
    const warnings = snap.warnings || [];

    UI.setHtml(el.ovAnoms, warnings.length
      ? `<div class="notice-head muted">${UI.plural(warnings.length, 'engine warning')}</div>${UI.warningNotices(warnings, 8)}`
      : '');

    UI.setText($('kpi-hr'), UI.usdHr(work.direct_usd_hr) + '/hr');
    UI.setText($('kpi-day'), UI.usdDay((work.direct_usd_hr || 0) * 24) + '/day');
    UI.setText($('kpi-mo'), UI.usdMo(work.projected_monthly_usd) + '/mo');
    UI.setText(el.ovSystem, `System overhead ${UI.usdHr(sys.direct_usd_hr)}/hr · ${UI.usdMo(sys.projected_monthly_usd)}/mo`);

    UI.setText($('kpi-host-rate'), UI.usdHr(recon.provisioned_instance_usd_hr) + '/hr EC2');
    UI.setText($('kpi-full-bill'), UI.usdHr(recon.total_host_usd_hr) + '/hr');
    UI.setText($('kpi-prov'), UI.usdHr(recon.provisioned_instance_usd_hr));
    UI.setText($('kpi-idle-host'), UI.usdHr(recon.idle_host_usd_hr));
    UI.setText($('kpi-nat'), UI.usdHr(recon.nat_uptime_usd_hr));
    UI.setText($('kpi-ipv4'), UI.usdHr(recon.public_ipv4_usd_hr));
    UI.setText($('kpi-used-host'), UI.usdHr(work.direct_usd_hr) + ' workload');
    UI.setText($('kpi-ext-host'), UI.usdHr((recon.nat_uptime_usd_hr || 0) + (recon.public_ipv4_usd_hr || 0)) + ' NAT/IPv4');
    UI.setHtml(el.ovRecon, [
      ['Provisioned instance', recon.provisioned_instance_usd_hr],
      ['NAT gateway uptime', recon.nat_uptime_usd_hr],
      ['Public IPv4', recon.public_ipv4_usd_hr],
      ['Idle host', recon.idle_host_usd_hr],
      ['Total host', recon.total_host_usd_hr]
    ].map(([k, v]) => `<div class="recon-row"><span>${k}</span><span class="num">${UI.usdHr(v)}/hr</span></div>`).join(''));

    const top = slices.find(g => g.scope === 'workload') || slices[0];
    if (top) {
      const cat = catOf(top.categories);
      const domCat = UI.CAT_KEYS.slice().sort((a, b) => cat[b] - cat[a])[0];
      const topName = top.slice_name || top.cgroup_path || '';
      UI.setText($('kpi-top-slice'), UI.displaySliceName(topName));
      const topEl = $('kpi-top-slice');
      if (topEl) topEl.setAttribute('title', topName);
      UI.setText($('kpi-top-share'), UI.pct(top.direct_usd_hr, work.direct_usd_hr || 0) + ' of workload');
      UI.setText($('kpi-top-val'), UI.usdHr(top.direct_usd_hr) + '/hr');
      UI.setText($('kpi-top-cat'), `Driven by ${UI.CAT_LABEL[domCat]}`);
    } else {
      UI.setText($('kpi-top-slice'), '—');
      UI.setText($('kpi-top-share'), '0%');
    }

    UI.setText($('kpi-co2'), Number(env.gco2eq_hr || 0).toFixed(1) + ' gCO₂/hr');
    UI.setText($('kpi-water'), Number(env.water_liters_hr || 0).toFixed(2) + ' L/hr water');
    UI.setText($('kpi-pids'), UI.plural((snap.processes || []).length, 'process', 'processes'));

    const history = S.view_state.history || [];
    UI.drawTimeline(el.canvas, history, { hoverIdx, height: 168 });

    const cat = catOf(work);
    const catItems = UI.CAT_KEYS.map(k => ({ key: k, label: UI.CAT_LABEL[k], value: cat[k], color: UI.CAT_COL[k] }));
    const totalHr = work.direct_usd_hr || 0;
    UI.setHtml(el.ovDonut, UI.donutSvg(catItems, totalHr, UI.usdHr(work.direct_usd_hr), '/hr'));
    UI.setHtml(el.ovCats, catItems.map(it => {
      const w = totalHr > 0 ? (it.value / totalHr) * 100 : 0;
      return `<div class="bar-row">
        <div class="bar-meta"><span><span class="swatch" style="background:var(${it.color});margin-right:6px"></span>${it.label}</span><span class="num">${UI.usdHr(it.value)} <span class="muted">(${w.toFixed(0)}%)</span></span></div>
        <div class="bar-track"><div class="bar-fill" style="width:${w.toFixed(1)}%;background:var(${it.color})"></div></div>
      </div>`;
    }).join(''));

    const services = snap.service_breakdown || [];
    const maxSvc = Math.max(1e-9, ...services.map(x => x.usd_hr));
    UI.setHtml(el.ovSvcs, services.map(sv => {
      const col = UI.SVC_COL[sv.aws_service] || '--cat-1';
      const w = sv.usd_hr > 0 ? (sv.usd_hr / maxSvc) * 100 : 0;
      return `<div class="bar-row">
        <div class="bar-meta"><span>${UI.svcTagHtml(sv.aws_service)}</span><span class="num">${sv.usd_hr > 0 ? `${UI.usdHr(sv.usd_hr)}/hr · ${UI.usdMo(sv.projected_monthly_usd)}/mo` : '$0.0000 (internal)'}</span></div>
        <div class="bar-track"><div class="bar-fill" style="width:${w.toFixed(1)}%;background:var(${col})"></div></div>
      </div>`;
    }).join(''));

    const label = costLabel();
    UI.setText(el.ovCostHead, label);
    const totalCost = slices.reduce((a, g) => a + rateOf(g), 0);
    const seen = new Set<string>();
    for (const g of slices) {
      const key = g.cgroup_path || g.cgroup_id;
      seen.add(key);
      let tr = sliceRowMap.get(key);
      if (!tr) { tr = makeSliceRow(g); sliceRowMap.set(key, tr); }
      tr.className = g.scope === 'system' ? 'scope-system' : '';
      UI.setText(tr.querySelector('[data-role="hr"]'), UI.usdHr(rateOf(g)) + '/hr');
      UI.setText(tr.querySelector('[data-role="mo"]'), UI.usdMo(g.projected_monthly_usd) + '/mo');
      UI.setWidth(tr.querySelector('[data-bar-fill]'), totalCost > 0 ? (rateOf(g) / totalCost) * 100 : 0);
      const split = UI.CAT_KEYS.map(k => `${UI.CAT_LABEL[k]} ${UI.usdHr(catOf(g.categories)[k])}/hr`).join(' · ');
      const barWrap = tr.querySelector('[data-role="bar"]');
      if (barWrap) barWrap.setAttribute('title', split);
      const tagCell = tr.querySelector('[data-role="tag"]');
      const tags: string[] = [UI.scopeChip(g.scope)];
      const gw = warnings.find(w => w.severity !== 'info' && w.slice && (w.slice === g.cgroup_path || w.slice.endsWith('/' + g.slice_name)));
      if (gw) tags.push(`<span class="anom-code">${UI.esc(gw.code)}</span>`);
      if (g.active_policy && g.active_policy.label) tags.push(`<span class="chip">${UI.esc(g.active_policy.label)}</span>`);
      UI.setHtml(tagCell, tags.join(' '));
      const action = tr.querySelector('[data-role="action"]');
      if (action) {
        if (g.remediable) {
          UI.setHtml(action, `<button class="rem rem-xs" data-remediate="${UI.esc(key)}" aria-label="Remediate ${UI.esc(g.slice_name)}">${UI.icon('zap', 'ic-sm')} Remediate</button>`);
        } else if (g.scope === 'system') {
          const tip = 'Denylisted system slice (target_protected)';
          UI.setHtml(action, `<span class="chip protected-chip" title="${tip}" aria-label="${tip}">${UI.icon('lock', 'ic-sm')}<span class="chip-label">Protected</span></span>`);
        } else {
          const tip = 'Not remediable (outside workload slice)';
          UI.setHtml(action, `<span class="chip readonly-chip" title="${tip}" aria-label="${tip}">${UI.icon('eye', 'ic-sm')}<span class="chip-label">Read-only</span></span>`);
        }
      }
      el.ovSlices.appendChild(tr);
    }
    for (const [k, tr] of sliceRowMap.entries()) {
      if (!seen.has(k)) { tr.remove(); sliceRowMap.delete(k); }
    }

    const units: Partial<UnitRates> = (hb && hb.pricing_meta && hb.pricing_meta.unit_rates) || {};
    UI.setText(el.ovRatesLabel, hb && hb.is_placeholder ? 'Rates used (mock)' : 'Rates used');
    UI.setHtml(el.ovRates, Object.entries(units).map(([k, v]) =>
      `<tr><td><code>${UI.esc(k)}</code></td><td class="num">${typeof v === 'number' ? v.toFixed(4) : UI.esc(v)}</td></tr>`
    ).join('') || '<tr><td colspan="2" class="muted">No pricing metadata.</td></tr>');
  }

  function patchProcesses(snap?: CostSnapshot): void {
    const procs = (snap && snap.processes) || [];
    const q = searchQuery.trim().toLowerCase();

    const rows = procs.filter(p => {
      if (!q) return true;
      return String(p.cgroup_path || '').toLowerCase().includes(q) ||
        String(p.comm || '').toLowerCase().includes(q) ||
        String(p.tgid).includes(q) ||
        String(p.process_key || '').toLowerCase().includes(q) ||
        String(p.primary_aws_service || '').toLowerCase().includes(q) ||
        String(p.scope || '').toLowerCase().includes(q);
    }).sort((a, b) => {
      if (sortKey === 'pid') {
        const av = a.process_key, bv = b.process_key;
        return av < bv ? sortDir : av > bv ? -sortDir : 0;
      }
      let av: number, bv: number;
      if (sortKey === 'cpu') { av = a.cpu_pct; bv = b.cpu_pct; }
      else if (sortKey === 'rss') { av = a.rss_bytes; bv = b.rss_bytes; }
      else { av = rateOf(a); bv = rateOf(b); }
      return (av - bv) * sortDir;
    });

    UI.setText(el.prCount, `${rows.length} / ${UI.plural(procs.length, 'PID')}`);
    UI.setText(el.prTs, UI.clock(snap && snap.timestamp_ms));
    UI.setText(el.prCostHead, costLabel());

    el.prBody.innerHTML = rows.map(p => {
      const cat = catOf(p.categories);
      const sys = p.scope === 'system';
      return `<tr data-process-key="${UI.esc(p.process_key)}" data-cgroup-id="${UI.esc(p.cgroup_id)}" class="${sys ? 'scope-system' : ''}${selectedProcessKey === p.process_key ? ' selected' : ''}">
        <td><b>${UI.esc(p.cgroup_path ? p.cgroup_path.split('/').pop() : '—')}</b>${UI.scopeChip(p.scope)}</td>
        <td class="num" title="${UI.esc(p.process_key)}">${UI.esc(p.tgid)}</td>
        <td><b>${UI.esc(p.comm)}</b>${p.exited ? ' <span class="chip exited-badge">Exited</span>' : ''}</td>
        <td class="num row-value">${UI.usdHr(rateOf(p))}</td>
        <td class="num">${p.cpu_pct.toFixed(1)}% <span class="muted">(${Number(p.cpu_delta_ns || 0).toLocaleString()})</span></td>
        <td class="num">${UI.fb(p.rss_bytes)}</td>
        <td class="num">${UI.fb(p.disk_read_bytes)} / ${UI.fb(p.disk_write_bytes)} <span class="muted">(${p.disk_iops || 0} ops)</span></td>
        <td class="num">${UI.fb(p.net_tx_bytes)} / ${UI.fb(p.net_rx_bytes)}</td>
        <td>${p.primary_aws_service ? UI.svcTagHtml(p.primary_aws_service) : '<span class="muted">internal</span>'}</td>
      </tr>`;
    }).join('') || '<tr><td colspan="9" class="muted">No matching processes.</td></tr>';
  }

  function patchCarbon(snap: CostSnapshot): void {
    const env: Partial<EnvironmentalTotals> = (snap.totals && snap.totals.environmental) || {};
    const slices = (snap.slices || []).slice().sort((a, b) => (b.environmental?.gco2eq_hr || 0) - (a.environmental?.gco2eq_hr || 0));
    UI.setText(el.cbCo2, Number(env.gco2eq_hr || 0).toFixed(1) + ' gCO₂eq/hr');
    UI.setText(el.cbCo2Mo, ((Number(env.gco2eq_hr || 0) * 730) / 1000).toFixed(2) + ' kgCO₂eq/mo');
    UI.setText(el.cbWater, Number(env.water_liters_hr || 0).toFixed(2) + ' L/hr');
    UI.setText(el.cbWaterMo, (Number(env.water_liters_hr || 0) * 730).toFixed(1) + ' L/mo');
    UI.setText(el.cbGrid, `${Number(env.grid_intensity_gco2_kwh || 0)} gCO₂eq/kWh`);
    UI.setText(el.cbSrc, `${env.source_label || 'Mock'}${env.is_placeholder ? ' · placeholder' : ''}`);
    UI.setText(el.cbPue, `PUE ${env.pue || 0} · WUE ${env.wue_l_kwh || 0}`);
    const missing = (S && S.missing_from_engine) || [];
    const missPmin = missing.indexOf('totals.environmental.p_min_w') >= 0;
    const missPmax = missing.indexOf('totals.environmental.p_max_w') >= 0;
    const pmin = missPmin ? 'n/a' : String(env.p_min_w || 0) + ' W';
    const pmax = missPmax ? 'n/a' : String(env.p_max_w || 0) + ' W';
    UI.setText(el.cbWatts, `Pmin ${pmin} · Pmax ${pmax}`);

    const maxC = Math.max(1e-9, ...slices.map(x => x.environmental?.gco2eq_hr || 0));
    el.cbBody.innerHTML = slices.map(g => {
      const fullName = g.slice_name || g.cgroup_path || g.cgroup_id;
      const display = UI.displaySliceName(fullName);
      return `<tr class="${g.scope === 'system' ? 'scope-system' : ''}">
      <td class="col-slice"><div class="row-title slice-name-cell" title="${UI.esc(fullName)}">${UI.esc(display)}</div>${UI.scopeChip(g.scope)}</td>
      <td class="num row-value">${Number(g.environmental?.gco2eq_hr || 0).toFixed(2)} gCO₂eq/hr</td>
      <td class="num">${Number(g.environmental?.water_liters_hr || 0).toFixed(3)} L/hr</td>
      <td style="min-width:140px"><div class="bar-track"><div class="bar-fill" style="width:${((g.environmental?.gco2eq_hr || 0) / maxC * 100).toFixed(1)}%"></div></div></td>
    </tr>`;
    }).join('') || '<tr><td colspan="4" class="muted">No slices.</td></tr>';
  }

  function statusChip(status: RemediationStatus): string {
    return `<span class="chip status-chip status-${UI.esc(status)}">${UI.esc(status)}</span>`;
  }

  function patchRemediation(snap: CostSnapshot): void {
    if (!S) return;
    const vs = S.view_state || {};
    const hasOv = Object.keys(vs.overrides || {}).length > 0 || vs.demo_spike;
    UI.setHidden(el.rmReset, !(S.is_mock && hasOv));

    const slices = snap.slices || [];
    el.rmSlices.innerHTML = slices.map(g => {
      const key = g.cgroup_path || g.cgroup_id;
      const fullName = g.slice_name || key;
      const display = UI.displaySliceName(fullName);
      const readOnlyChip = `<span class="chip readonly-chip" title="Not remediable (outside workload slice)" aria-label="Not remediable (outside workload slice)">${UI.icon('eye', 'ic-sm')} <span class="chip-label">Read-only</span></span>`;
      const protectedChip = `<span class="chip protected-chip" title="Denylisted system slice (target_protected)" aria-label="Denylisted system slice (target_protected)">${UI.icon('lock', 'ic-sm')} <span class="chip-label">Protected</span></span>`;
      const policy = !g.remediable
        ? (g.scope === 'system' ? protectedChip : readOnlyChip)
        : g.active_policy && g.active_policy.label ? `<span class="chip">${UI.esc(g.active_policy.label)}</span>`
        : '<span class="chip muted">Unrestricted</span>';
      const action = g.remediable
        ? `<button class="rem rem-xs" data-remediate="${UI.esc(key)}">${UI.icon('zap', 'ic-sm')} Remediate?</button>`
        : (g.scope === 'system' ? protectedChip : readOnlyChip);
      return `<tr class="${g.scope === 'system' ? 'scope-system' : ''}">
        <td class="col-slice"><div class="row-title slice-name-cell" title="${UI.esc(fullName)}">${UI.esc(display)}</div>${UI.scopeChip(g.scope)}</td>
        <td class="num"><span class="row-value">${UI.usdHr(g.direct_usd_hr)}/hr</span> <span class="muted">(${UI.usdMo(g.projected_monthly_usd)}/mo)</span></td>
        <td>${policy}</td>
        <td class="cell-action">${action}</td>
      </tr>`;
    }).join('') || '<tr><td colspan="4" class="muted">No active slices.</td></tr>';

    const events = S.remediation_events || [];
    el.rmLog.innerHTML = events.map(ev => {
      const detail = ev.rejection_reason
        ? UI.esc(ev.rejection_reason)
        : ev.status === 'timeout' ? `No RemediationAck within ${ev.timeout_ms} ms`
        : ev.status === 'not_yet_implemented' ? 'Engine action not implemented in this prototype'
        : '';
      return `<tr>
        <td class="num">${UI.esc(ev.id)}</td>
        <td>${UI.esc(ev.action)}</td>
        <td>${statusChip(ev.status)}</td>
        <td class="num muted">${UI.esc(ev.target_cgroup_path || '—')}${ev.target_tgid != null ? ` · tgid ${UI.esc(ev.target_tgid)}` : ''}</td>
        <td class="num">${ev.kernel_file ? `<code>${UI.esc(ev.kernel_file)}</code>${ev.applied_value ? ` = ${UI.esc(ev.applied_value)}` : ''}` : '—'}</td>
        <td class="num">${ev.latency_ms == null ? '—' : ev.latency_ms.toFixed(1) + ' ms'}</td>
        <td>${detail || '<span class="muted">—</span>'}</td>
      </tr>`;
    }).join('') || '<tr><td colspan="7" class="muted">No remediation events yet.</td></tr>';
  }

  function patch(): void {
    if (!S) return;
    const t0 = UI.nowMs();
    const hb = S.host_banner;
    const snap = S.cost_snapshot;
    const conn: Connection = (snap && snap.connection) || {
      state: S.connected ? 'connected' : 'disconnected',
      retry_in_ms: null, dropped_frames: 0, malformed_lines: 0, seq_gaps: 0
    };
    const warnings: Warning[] = (snap && snap.warnings) || [];
    const warnOnly = warnings.filter(w => w.severity !== 'info');

    UI.setText(el.host, hb ? `${hb.instance_type} · ${hb.region} (${hb.availability_zone}) · ${hb.instance_life_cycle}` : 'Awaiting host handshake…');
    const pm: Partial<PricingMeta> = (hb && hb.pricing_meta) || {};
    const recordedDate = (S.data_source === 'replay' && snap && snap.timestamp_ms) ? new Date(snap.timestamp_ms).toISOString().slice(0,10) : null;
    UI.setText(el.pricing, pm.pricing_basis
      ? `${pm.pricing_basis} · snapshot ${pm.price_snapshot_date} · ${pm.price_snapshot_region}${hb && hb.is_placeholder ? ' · mock' : ''}${recordedDate ? ' · recorded ' + recordedDate : ''}`
      : 'Pricing provenance pending…');
    UI.setHidden(el.offline, conn.state === 'connected');
    UI.setText(el.offlineTitle, conn.state === 'reconnecting' ? 'Daemon reconnecting.' : 'Daemon disconnected.');

    const dotCls = 'dot ' + (conn.state === 'disconnected' ? 'dot-off' : (warnOnly.length || conn.state === 'reconnecting' ? 'dot-warn' : 'dot-live'));
    if (el.dot.className !== dotCls) el.dot.className = dotCls;
    const isReplay = S.data_source === 'replay';
    UI.setText(el.statusTxt, conn.state === 'reconnecting'
      ? `Reconnecting${conn.retry_in_ms ? ' ' + Math.ceil(conn.retry_in_ms / 1000) + 's' : ''}`
      : conn.state === 'disconnected' ? 'Disconnected' : paused ? 'Paused' : warnOnly.length ? `${UI.plural(warnOnly.length, 'Warning')}` : (isReplay ? 'Replay' : 'Live'));
    const statusPill = $('db-status');
    if (statusPill) statusPill.setAttribute('title', isReplay ? 'Looping recorded capture, not live data' : '');

    const health: string[] = [];
    if (conn.dropped_frames) health.push(`${conn.dropped_frames} dropped`);
    if (conn.malformed_lines) health.push(`${conn.malformed_lines} malformed`);
    if (conn.seq_gaps) health.push(`${conn.seq_gaps} seq gaps`);
    UI.setHidden(el.health, !health.length);
    UI.setText(el.health, health.join(' · '));
    UI.setHidden(el.warn, !warnings.length);
    if (warnings.length) UI.setText(el.warnN, String(warnings.length));

    UI.setHidden(el.badgeAnom, !warnings.length);
    if (warnings.length) {
      UI.setText(el.badgeAnom, String(warnings.length));
      el.badgeAnom.className = 'tab-badge tab-badge-warn';
    } else {
      el.badgeAnom.className = 'tab-badge';
    }
    const nProc = (snap && snap.processes ? snap.processes.length : 0);
    UI.setHidden(el.badgeProcs, !nProc);
    if (nProc) UI.setText(el.badgeProcs, String(nProc));
    const nSlice = (snap && snap.slices ? snap.slices.length : 0);
    UI.setHidden(el.badgeRemed, !nSlice);
    if (nSlice) UI.setText(el.badgeRemed, String(nSlice));

    UI.setHidden(el.demoWrap, !S.is_mock);
    if (S.is_mock) {
      const vs = S.view_state || {};
      UI.setHidden(el.demoPop, !demoOpen);
      el.demoBtn.setAttribute('aria-expanded', String(demoOpen));
      el.demoSpike.className = vs.demo_spike ? 'active-toggle' : '';
      UI.setText(el.spikeLbl, vs.demo_spike ? 'Stop Cross-AZ Spike' : 'Inject Cross-AZ Spike');
      UI.setText(el.connLbl, S.connected ? 'Simulate Disconnect' : 'Reconnect Daemon');
    }

    if (snap) {
      if (activeTab === 'overview') patchOverview(snap, hb);
      else if (activeTab === 'processes') patchProcesses(snap);
      else if (activeTab === 'carbon') patchCarbon(snap);
      else if (activeTab === 'remediation') patchRemediation(snap);
    }

    const dt = UI.nowMs() - t0;
    UI.setText(el.overhead, `Patch ${dt.toFixed(2)} ms · ${UI.fmtBytes(S.ipcBytes || 0)} IPC`);
  }

  UI.bindChartHover(el.canvas, el.tip, () => ((S && S.view_state && S.view_state.history) || []), idx => {
    hoverIdx = idx;
    if (S && activeTab === 'overview') UI.drawTimeline(el.canvas, (S.view_state && S.view_state.history) || [], { hoverIdx, height: 168 });
  });

  if (el.prSearch) {
    el.prSearch.addEventListener('input', (e: Event) => {
      searchQuery = (e.target as HTMLInputElement).value || '';
      if (S && activeTab === 'processes') patchProcesses(S.cost_snapshot);
    });
  }

  document.addEventListener('keydown', (e: KeyboardEvent) => {
    const target = e.target as Element | null;
    const tabBtn = target && (target.closest('[role="tab"]') as HTMLElement | null);
    if (!tabBtn) return;
    const idx = TABS.findIndex(([k]) => k === tabBtn.dataset.tab);
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const next = TABS[(idx + (e.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length][0];
      setTab(next);
      const nextBtn = $('tab-' + next);
      if (nextBtn && nextBtn.focus) nextBtn.focus();
    }
  });

  document.addEventListener('click', (e: MouseEvent) => {
    const t = e.target as Element | null;
    if (!t || !t.closest) return;
    const tabEl = t.closest('[data-tab]') as HTMLElement | null;
    const jumpEl = t.closest('[data-jump]') as HTMLElement | null;
    const remEl = t.closest('[data-remediate]') as HTMLElement | null;
    const sortEl = t.closest('[data-sort]') as HTMLElement | null;
    const modeEl = t.closest('[data-cost-mode]') as HTMLElement | null;
    const procEl = t.closest('[data-process-key]') as HTMLElement | null;

    const tab = tabEl && tabEl.dataset.tab;
    const jump = jumpEl && jumpEl.dataset.jump;
    if (isTab(tab)) setTab(tab);
    else if (isTab(jump)) setTab(jump);
    else if (remEl) vscode.postMessage({ type: 'remediate', slice: remEl.dataset.remediate });
    else if (modeEl) {
      costMode = modeEl.dataset.costMode === 'amortized' ? 'amortized' : 'direct';
      for (const id of ['ov-mode-direct', 'ov-mode-amortized', 'pr-mode-direct', 'pr-mode-amortized']) {
        const b = $(id);
        if (b) {
          const on = b.dataset.costMode === costMode;
          b.className = 'toggle-btn' + (on ? ' active' : '');
          b.setAttribute('aria-pressed', String(on));
        }
      }
      if (S) patch();
    } else if (sortEl) {
      const k = sortEl.dataset.sort ?? '';
      if (sortKey === k) sortDir *= -1; else { sortKey = k; sortDir = -1; }
      if (S && activeTab === 'processes') patchProcesses(S.cost_snapshot);
    } else if (procEl) {
      const pk = procEl.dataset.processKey ?? null;
      selectedProcessKey = selectedProcessKey === pk ? null : pk;
      if (S && activeTab === 'processes') patchProcesses(S.cost_snapshot);
    } else if (t.closest('#db-export')) {
      vscode.postMessage({ type: 'export_focus' });
    } else if (t.closest('#db-warn')) {
      setTab('overview');
    } else if (t.closest('#db-pause')) {
      paused = !paused;
      el.pause.innerHTML = UI.icon(paused ? 'play' : 'pause', 'ic-sm') + ` <span id="db-pause-lbl">${paused ? 'Resume' : 'Pause'}</span>`;
      if (!paused && S) patch();
    } else if (t.closest('#db-reconnect')) {
      vscode.postMessage({ type: 'connect' });
    } else if (t.closest('#db-demo-btn')) {
      demoOpen = !demoOpen;
      UI.setHidden(el.demoPop, !demoOpen);
      el.demoBtn.setAttribute('aria-expanded', String(demoOpen));
    } else if (t.closest('#db-demo-spike')) {
      vscode.postMessage({ type: 'demoSpike', on: !(S && S.view_state && S.view_state.demo_spike) });
      demoOpen = false; UI.setHidden(el.demoPop, true);
    } else if (t.closest('#db-demo-reset') || t.closest('#rm-reset')) {
      vscode.postMessage({ type: 'demoReset' });
      demoOpen = false; UI.setHidden(el.demoPop, true);
    } else if (t.closest('#db-demo-conn')) {
      vscode.postMessage({ type: S && S.connected ? 'disconnect' : 'connect' });
      demoOpen = false; UI.setHidden(el.demoPop, true);
    }
  });

  window.addEventListener('message', (e: MessageEvent<HostToWebviewMessage | undefined>) => {
    const msg = e.data;
    if (!msg) return;
    if (msg.type === 'switchTab' && msg.tab) { setTab(msg.tab); return; }
    // JSON boundary: checkSchema validates the envelope; only ViewUpdate carries a schema_version.
    const view = msg as ViewUpdate;
    if (!UI.checkSchema(view)) return;
    S = view;
    if (!paused) patch();
  });
  vscode.postMessage({ type: 'ready' });
})();
