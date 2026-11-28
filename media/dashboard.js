// Full Dashboard Webview — Project Varangian FinOps Studio (surgical DOM updates + Canvas).
(function () {
  const vscode = acquireVsCodeApi();
  const UI = window.VarangianUI;
  const app = document.getElementById('app');

  const TABS = [
    ['overview', 'Cost Overview'],
    ['processes', 'Live Processes'],
    ['carbon', 'Carbon & Water'],
    ['remediation', 'Remediation & Audit']
  ];

  let S = null;
  let activeTab = 'overview';
  let paused = false;
  let demoOpen = false;
  let hoverIdx = -1;
  let searchQuery = '';
  let sortKey = 'usd';
  let sortDir = -1;
  const sliceRowMap = new Map();

  app.innerHTML = `
    <header class="topbar">
      <div class="brand">
        <span class="brand-mark">${UI.icon('shield', 'ic-lg')}</span>
        <div>
          <div class="brand-name">Project Varangian <span class="muted" style="font-weight:500">· FinOps Studio</span></div>
          <div class="brand-sub" id="db-host">Connecting to host telemetry…</div>
        </div>
      </div>
      <div class="toolbar">
        <span class="pill" id="db-status" role="status" aria-atomic="true">
          <span class="dot dot-live" id="db-dot"></span>
          <span id="db-status-txt">Waiting</span>
        </span>
        <button id="db-pause" title="Pause live stream" aria-label="Pause live stream">${UI.icon('pause', 'ic-sm')} <span id="db-pause-lbl">Pause</span></button>
        <div class="demo-wrap" id="db-demo-wrap" hidden>
          <button id="db-demo-btn" aria-expanded="false">${UI.icon('sliders', 'ic-sm')} Mock Demo</button>
          <div class="popover" id="db-demo-pop" hidden>
            <div class="popover-head">Mock Scenario Controls</div>
            <button id="db-demo-spike">${UI.icon('flame', 'ic-sm')} <span id="db-spike-lbl">Inject Cross-AZ Spike</span></button>
            <button id="db-demo-reset">${UI.icon('reset', 'ic-sm')} Reset Remediations</button>
            <button id="db-demo-conn">${UI.icon('disconnect', 'ic-sm')} <span id="db-conn-lbl">Simulate Disconnect</span></button>
          </div>
        </div>
      </div>
    </header>

    <div class="banner" id="db-offline" style="--tone:var(--c-err)" hidden>
      <div class="banner-left">${UI.icon('alert')}<span class="banner-title">Daemon disconnected.</span><span>Showing last captured snapshot; live telemetry is paused.</span></div>
      <button class="primary" id="db-reconnect">Reconnect</button>
    </div>

    <nav class="tabs" id="db-tabs" role="tablist" aria-label="FinOps Studio sections">
      ${TABS.map(([k, label]) =>
        `<button class="tab" role="tab" id="tab-${k}" data-tab="${k}" aria-selected="${k === activeTab}" tabindex="${k === activeTab ? 0 : -1}">${label}${k === 'overview' ? ' <span class="tab-badge" id="badge-anom" hidden>0</span>' : ''}</button>`
      ).join('')}
    </nav>

    <main>
      <!-- TAB 1: COST OVERVIEW (Hero FinOps Narrative) -->
      <section id="sec-overview" role="tabpanel" aria-labelledby="tab-overview">
        <div id="ov-anomalies"></div>

        <div class="grid-kpis">
          <div class="card card-accent" style="--tone:var(--c-cost)">
            <div class="card-title"><span>Attributed Cloud Spend</span><span>Projected ×730h</span></div>
            <div class="kpi-val num" style="color:var(--c-cost)" id="kpi-hr">$0.0000/hr</div>
            <div class="kpi-sub">
              <span class="num" id="kpi-day">$0.00/day</span>
              <span>·</span>
              <span class="num" style="color:var(--fg);font-weight:600" id="kpi-mo">$0.00/mo</span>
            </div>
          </div>

          <div class="card card-accent" style="--tone:var(--c-cpu)">
            <div class="card-title"><span>Host Rate vs. Idle Capacity</span><span class="num" id="kpi-host-rate">$0.00/hr EC2</span></div>
            <div class="kpi-val num" id="kpi-full-bill">$0.0000/hr</div>
            <div class="host-grid">
              <div class="mini-stat"><div class="k">Used Host</div><div class="v num" style="color:var(--c-cpu)" id="kpi-used-host">$0.00</div></div>
              <div class="mini-stat"><div class="k">Idle Host</div><div class="v num" style="color:var(--c-idle)" id="kpi-idle-host">$0.00</div></div>
              <div class="mini-stat"><div class="k">EBS + Net</div><div class="v num" style="color:var(--c-tx)" id="kpi-ext-host">$0.00</div></div>
            </div>
          </div>

          <div class="card card-accent" style="--tone:var(--c-tx)">
            <div class="card-title"><span>Primary Cost Driver</span><span class="num" id="kpi-top-share">0%</span></div>
            <div class="kpi-val truncate" style="font-size:16px" id="kpi-top-slice">—</div>
            <div class="kpi-sub">
              <span class="num" style="color:var(--c-cost)" id="kpi-top-val">$0.0000/hr</span>
              <span>·</span>
              <span id="kpi-top-cat">—</span>
            </div>
          </div>

          <div class="card card-accent" style="--tone:var(--c-carbon)">
            <div class="card-title"><span>GreenOps Footprint</span><button class="sort-btn" data-jump="carbon" style="font-size:10.5px;color:var(--c-carbon)">Details →</button></div>
            <div class="kpi-val num" style="color:var(--c-carbon)" id="kpi-co2">0.0 gCO₂/hr</div>
            <div class="kpi-sub">
              <span class="num" style="color:var(--c-water)" id="kpi-water">0.00 L/hr water</span>
              <span>·</span>
              <span class="num" id="kpi-pids">0 PIDs</span>
            </div>
          </div>
        </div>

        <div class="card" style="margin-bottom:12px">
          <div class="card-title">
            <span>Cost Burn Timeline (60-tick rolling window · hover to inspect)</span>
            <span class="legend">${UI.legendHtml()} <span class="leg-item"><span class="swatch" style="background:var(--c-err);transform:rotate(45deg)"></span><span>Anomaly</span></span></span>
          </div>
          <div class="chart-box">
            <canvas class="chart-canvas" id="db-canvas" aria-label="Stacked hourly cost over time"></canvas>
            <div class="tooltip" id="db-tip" hidden></div>
          </div>
        </div>

        <div class="grid-2">
          <div class="card">
            <div class="card-title"><span>Cost Attribution (Category &amp; AWS Services)</span></div>
            <div class="donut-wrap">
              <div id="ov-donut"></div>
              <div class="bar-list" id="ov-cats"></div>
            </div>
            <div class="card-title" style="margin-top:10px;padding-top:8px;border-top:1px solid var(--border)"><span>AWS Service Breakdown</span></div>
            <div class="bar-list" id="ov-svcs"></div>
          </div>

          <div class="card">
            <div class="card-title"><span>Top Cost Services (Cgroup Slices)</span><span class="muted">Sorted by $/hr</span></div>
            <div class="table-wrap" style="border:0;background:transparent">
              <table>
                <thead><tr><th>Slice</th><th>Hourly / Monthly</th><th>Split</th><th>Action</th></tr></thead>
                <tbody id="ov-slices"></tbody>
              </table>
            </div>
          </div>
        </div>

        <p class="foot-note">
          <b>Allocation model:</b> 9:1 compute/memory split (90% EC2 rate → vCPU, 10% → memory). Storage apportions provisioned gp3 cost by IOPS share. Network bills outbound TX on <code>PublicInternetEgress</code> and <code>CrossAZTransfer</code>. <b>Host vs. Idle</b> shows unutilized EC2 capacity separately from external egress/EBS charges.
        </p>
      </section>

      <!-- TAB 2: LIVE PROCESSES -->
      <section id="sec-processes" role="tabpanel" aria-labelledby="tab-processes" hidden>
        <div class="filter-bar">
          <div class="search-wrap">
            ${UI.icon('search', 'ic-sm')}
            <input class="search-input" id="pr-search" type="search" placeholder="Filter by slice, process, PID, or AWS service…" aria-label="Filter processes">
          </div>
          <span class="pill num" id="pr-count">0 PIDs</span>
          <span class="pill num muted" id="pr-ts">--:--:--</span>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Slice</th>
                <th><button class="sort-btn" data-sort="pid">PID</button></th>
                <th>Process</th>
                <th><button class="sort-btn" data-sort="usd">Cost / hr</button></th>
                <th><button class="sort-btn" data-sort="cpu">CPU % / Δ ns</button></th>
                <th><button class="sort-btn" data-sort="rss">RSS Memory</button></th>
                <th>Disk R / W (ops)</th>
                <th>Net TX / RX</th>
                <th>AWS Services</th>
              </tr>
            </thead>
            <tbody id="pr-body"></tbody>
          </table>
        </div>
      </section>

      <!-- TAB 3: CARBON & WATER -->
      <section id="sec-carbon" role="tabpanel" aria-labelledby="tab-carbon" hidden>
        <div class="grid-kpis">
          <div class="card card-accent" style="--tone:var(--c-carbon)">
            <div class="card-title"><span>Carbon Rate</span></div>
            <div class="kpi-val num" style="color:var(--c-carbon)" id="cb-co2">0.0 gCO₂eq/hr</div>
            <div class="kpi-sub num" id="cb-co2-mo">0.0 kgCO₂eq/mo</div>
          </div>
          <div class="card card-accent" style="--tone:var(--c-water)">
            <div class="card-title"><span>Water Rate</span></div>
            <div class="kpi-val num" style="color:var(--c-water)" id="cb-water">0.00 L/hr</div>
            <div class="kpi-sub num" id="cb-water-mo">0.0 L/mo</div>
          </div>
          <div class="card card-accent" style="--tone:var(--c-cost)">
            <div class="card-title"><span>Grid Carbon Intensity</span></div>
            <div class="kpi-val num" id="cb-grid">—</div>
            <div class="kpi-sub">src/config.js (mock placeholder)</div>
          </div>
          <div class="card card-accent" style="--tone:var(--c-mem)">
            <div class="card-title"><span>PUE · WUE · Power Envelope</span></div>
            <div class="kpi-val num" style="font-size:16px" id="cb-pue">—</div>
            <div class="kpi-sub num" id="cb-watts">—</div>
          </div>
        </div>
        <div class="card">
          <div class="card-title"><span>Per-Service Carbon &amp; Water Attribution</span></div>
          <div class="table-wrap" style="border:0;background:transparent">
            <table>
              <thead><tr><th>Slice</th><th>Carbon / hr</th><th>Water / hr</th><th>Relative Share</th></tr></thead>
              <tbody id="cb-body"></tbody>
            </table>
          </div>
        </div>
        <p class="foot-note"><b>Energy model:</b> <code>E = [(Pmin · share + (Pmax − Pmin) · util) · PUE] · Δt</code>. Carbon = <code>E · gridIntensity</code>; Water = <code>E · WUE</code>.</p>
      </section>

      <!-- TAB 4: REMEDIATION & AUDIT -->
      <section id="sec-remediation" role="tabpanel" aria-labelledby="tab-remediation" hidden>
        <div class="grid-2">
          <div class="card">
            <div class="card-title">
              <span>Active Cgroup Slices</span>
              <button id="rm-reset" hidden>${UI.icon('reset', 'ic-sm')} Reset Mock</button>
            </div>
            <div class="table-wrap" style="border:0;background:transparent">
              <table>
                <thead><tr><th>Slice</th><th>Burn</th><th>Policy</th><th>Action</th></tr></thead>
                <tbody id="rm-slices"></tbody>
              </table>
            </div>
            <p class="foot-note">Try remediating <code>ssh.service</code> to verify allowlist rejection (<code>-32001 target_protected</code>).</p>
          </div>
          <div class="card">
            <div class="card-title"><span>JSON-RPC Remediation &amp; Stream Audit Log</span><span class="muted">Last 30 events</span></div>
            <div class="table-wrap" style="border:0;background:transparent">
              <table>
                <thead><tr><th>Time</th><th>Event</th><th>Detail</th></tr></thead>
                <tbody id="rm-log"></tbody>
              </table>
            </div>
          </div>
        </div>
      </section>
    </main>

    <footer class="overhead-bar">
      <span>Project Varangian · Zero-build visibility-gated frontend</span>
      <span class="num" id="db-overhead">Patch 0.00 ms · 0 B IPC</span>
    </footer>
  `;

  const $ = id => document.getElementById(id);
  const el = {
    host: $('db-host'), dot: $('db-dot'), statusTxt: $('db-status-txt'),
    pause: $('db-pause'), pauseLbl: $('db-pause-lbl'),
    offline: $('db-offline'), badgeAnom: $('badge-anom'),
    demoWrap: $('db-demo-wrap'), demoBtn: $('db-demo-btn'), demoPop: $('db-demo-pop'),
    demoSpike: $('db-demo-spike'), spikeLbl: $('db-spike-lbl'), connLbl: $('db-conn-lbl'),
    canvas: $('db-canvas'), tip: $('db-tip'), overhead: $('db-overhead'),
    ovAnoms: $('ov-anomalies'), ovDonut: $('ov-donut'), ovCats: $('ov-cats'),
    ovSvcs: $('ov-svcs'), ovSlices: $('ov-slices'),
    prSearch: $('pr-search'), prCount: $('pr-count'), prTs: $('pr-ts'), prBody: $('pr-body'),
    cbCo2: $('cb-co2'), cbCo2Mo: $('cb-co2-mo'), cbWater: $('cb-water'), cbWaterMo: $('cb-water-mo'),
    cbGrid: $('cb-grid'), cbPue: $('cb-pue'), cbWatts: $('cb-watts'), cbBody: $('cb-body'),
    rmReset: $('rm-reset'), rmSlices: $('rm-slices'), rmLog: $('rm-log')
  };

  function setTab(next) {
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

  function makeSliceRow(slice) {
    const tr = document.createElement('tr');
    tr.dataset.slice = slice;
    tr.innerHTML = `
      <td><div style="font-weight:600" title="${UI.esc(slice)}">${UI.esc(UI.shortSlice(slice))}</div><div data-role="tag" style="margin-top:2px"></div></td>
      <td class="num"><div style="color:var(--c-cost);font-weight:700" data-role="hr"></div><div class="muted" style="font-size:11px" data-role="mo"></div></td>
      <td><div data-role="stack">${UI.stackHtml({ compute: 0, memory: 0, storage: 0, network: 0 }, 0)}</div></td>
      <td><button class="rem rem-xs" data-remediate="${UI.esc(slice)}" aria-label="Remediate ${UI.esc(slice)}">${UI.icon('zap', 'ic-sm')} Remediate</button></td>
    `;
    return tr;
  }

  function patchOverview(sum) {
    const t = sum.totals, h = sum.host, anoms = sum.anomalies || [];

    // Anomaly alerts
    const anomHtml = anoms.map(a => `
      <div class="banner" style="--tone:var(--c-tx)">
        <div class="banner-left">
          ${UI.icon('alert')}
          <div>
            <span class="banner-title">${UI.esc(a.title)}</span>
            <span class="pill num" style="margin:0 6px">${UI.esc(a.code)}</span>
            <span><b>${UI.esc(UI.shortSlice(a.slice))}</b> — ${UI.esc(a.detail)}</span>
          </div>
        </div>
        <button class="rem rem-xs" data-remediate="${UI.esc(a.slice)}">${UI.icon('zap', 'ic-sm')} Remediate</button>
      </div>
    `).join('');
    UI.setHtml(el.ovAnoms, anomHtml);

    // Hero KPIs
    UI.setText($('kpi-hr'), UI.usdHr(t.usdHr) + '/hr');
    UI.setText($('kpi-day'), UI.usdDay(t.usdDay) + '/day');
    UI.setText($('kpi-mo'), UI.usdMo(t.usdMo) + '/mo');

    UI.setText($('kpi-host-rate'), UI.usdHr(h.rateHr) + '/hr EC2');
    UI.setText($('kpi-full-bill'), UI.usdHr(h.fullBillHr) + '/hr');
    UI.setText($('kpi-used-host'), UI.usdHr(h.attributedHostHr));
    UI.setText($('kpi-idle-host'), UI.usdHr(h.idleHostHr));
    UI.setText($('kpi-ext-host'), UI.usdHr(h.externalHr));

    const top = sum.slices[0];
    if (top) {
      const domCat = UI.CAT_KEYS.slice().sort((a, b) => top.cat[b] - top.cat[a])[0];
      UI.setText($('kpi-top-slice'), UI.shortSlice(top.slice));
      UI.setText($('kpi-top-share'), UI.pct(top.usdHr, t.usdHr) + ' of burn');
      UI.setText($('kpi-top-val'), UI.usdHr(top.usdHr) + '/hr');
      UI.setText($('kpi-top-cat'), `Driven by ${UI.CAT_LABEL[domCat]}`);
    } else {
      UI.setText($('kpi-top-slice'), '—');
      UI.setText($('kpi-top-share'), '0%');
    }

    UI.setText($('kpi-co2'), t.gco2Hr.toFixed(1) + ' gCO₂/hr');
    UI.setText($('kpi-water'), t.waterHr.toFixed(2) + ' L/hr water');
    UI.setText($('kpi-pids'), `${(S.procs || []).length} PIDs`);

    // Streaming timeline
    UI.drawTimeline(el.canvas, S.history || [], { hoverIdx, height: 168 });

    // Donut + category bars
    const catItems = UI.CAT_KEYS.map(k => ({ key: k, label: UI.CAT_LABEL[k], value: t.cat[k], color: UI.CAT_COL[k] }));
    UI.setHtml(el.ovDonut, UI.donutSvg(catItems, t.usdHr, UI.usdHr(t.usdHr), '/hr'));
    UI.setHtml(el.ovCats, catItems.map(it => {
      const w = t.usdHr > 0 ? (it.value / t.usdHr) * 100 : 0;
      return `<div class="bar-row">
        <div class="bar-meta"><span><span class="swatch" style="background:var(${it.color});margin-right:6px"></span>${it.label}</span><span class="num">${UI.usdHr(it.value)} <span class="muted">(${w.toFixed(0)}%)</span></span></div>
        <div class="bar-track"><div class="bar-fill" style="width:${w.toFixed(1)}%;background:var(${it.color})"></div></div>
      </div>`;
    }).join(''));

    // AWS Services breakdown
    const maxSvc = Math.max(1e-9, ...(sum.services || []).map(x => x.usdHr));
    UI.setHtml(el.ovSvcs, (sum.services || []).map(sv => {
      const col = UI.SVC_COL[sv.name] || '--c-cpu';
      const w = sv.usdHr > 0 ? (sv.usdHr / maxSvc) * 100 : 0;
      return `<div class="bar-row">
        <div class="bar-meta"><span>${UI.svcTagHtml(sv.name)}</span><span class="num">${sv.usdHr > 0 ? `${UI.usdHr(sv.usdHr)}/hr · ${UI.usdMo(sv.usdMo)}/mo` : '$0.0000 (internal)'}</span></div>
        <div class="bar-track"><div class="bar-fill" style="width:${w.toFixed(1)}%;background:var(${col})"></div></div>
      </div>`;
    }).join(''));

    // Keyed top cost slices table
    const seen = new Set();
    const ovs = S.overrides || {};
    for (const g of sum.slices) {
      seen.add(g.slice);
      let tr = sliceRowMap.get(g.slice);
      if (!tr) { tr = makeSliceRow(g.slice); sliceRowMap.set(g.slice, tr); }
      UI.setText(tr.querySelector('[data-role="hr"]'), UI.usdHr(g.usdHr) + '/hr');
      UI.setText(tr.querySelector('[data-role="mo"]'), UI.usdMo(g.usdMo) + '/mo');
      UI.patchStack(tr.querySelector('[data-role="stack"]'), g.cat, g.usdHr);
      const tagCell = tr.querySelector('[data-role="tag"]');
      const tags = [];
      if (g.anomalies.length) tags.push(`<span class="pill pill-tone" style="--tone:var(--c-tx)">${UI.esc(g.anomalies[0].title)}</span>`);
      const ovTxt = UI.overrideLabel(ovs[g.slice]);
      if (ovTxt) tags.push(`<span class="pill pill-tone" style="--tone:var(--c-cpu)">${UI.esc(ovTxt)}</span>`);
      UI.setHtml(tagCell, tags.join(' '));
      el.ovSlices.appendChild(tr);
    }
    for (const [k, tr] of sliceRowMap.entries()) {
      if (!seen.has(k)) { tr.remove(); sliceRowMap.delete(k); }
    }
  }

  function patchProcesses() {
    const procs = S.procs || [];
    const recByPid = new Map((S.recs || []).map(r => [r.pid, r]));
    const intervalNs = (S.intervalMs || 2000) * 1e6;
    const q = searchQuery.trim().toLowerCase();

    const rows = procs.map(p => {
      const r = recByPid.get(p.pid);
      const d = p.disk.reduce((a, x) => ({ r: a.r + x.read_bytes, w: a.w + x.write_bytes, ro: a.ro + x.read_ops, wo: a.wo + x.write_ops }), { r: 0, w: 0, ro: 0, wo: 0 });
      const n = p.net.reduce((a, x) => ({ tx: a.tx + x.tx_bytes, rx: a.rx + x.rx_bytes }), { tx: 0, rx: 0 });
      const svcs = [...new Set([...p.disk.map(x => x.service), ...p.net.map(x => x.service)])];
      return {
        p, d, n, svcs,
        usd: r ? r.usdPerHr : 0,
        cpuPct: (p.cpu_ns / intervalNs) * 100
      };
    }).filter(x => {
      if (!q) return true;
      return x.p.slice.toLowerCase().includes(q) || x.p.comm.toLowerCase().includes(q) ||
        String(x.p.pid).includes(q) || x.svcs.some(s => s.toLowerCase().includes(q));
    });

    rows.sort((a, b) => {
      const av = sortKey === 'pid' ? a.p.pid : sortKey === 'cpu' ? a.cpuPct : sortKey === 'rss' ? a.p.rss_bytes : a.usd;
      const bv = sortKey === 'pid' ? b.p.pid : sortKey === 'cpu' ? b.cpuPct : sortKey === 'rss' ? b.p.rss_bytes : b.usd;
      return (av - bv) * sortDir;
    });

    UI.setText(el.prCount, `${rows.length} / ${procs.length} PIDs`);
    UI.setText(el.prTs, UI.clock(S.ts));

    el.prBody.innerHTML = rows.map(x => `<tr>
      <td><b>${UI.esc(UI.shortSlice(x.p.slice))}</b></td>
      <td class="num" style="color:var(--c-cpu)">${x.p.pid}</td>
      <td><b>${UI.esc(x.p.comm)}</b></td>
      <td class="num" style="color:var(--c-cost);font-weight:700">${UI.usdHr(x.usd)}</td>
      <td class="num" style="color:var(--c-cpu)">${x.cpuPct.toFixed(1)}% <span class="muted">(${x.p.cpu_ns.toLocaleString()})</span></td>
      <td class="num" style="color:var(--c-mem)">${UI.fb(x.p.rss_bytes)}</td>
      <td class="num" style="color:var(--c-disk)">${UI.fb(x.d.r)} / ${UI.fb(x.d.w)} <span class="muted">(${x.d.ro}/${x.d.wo})</span></td>
      <td class="num"><span style="color:var(--c-tx)">${UI.fb(x.n.tx)}</span> / <span style="color:var(--c-rx)">${UI.fb(x.n.rx)}</span></td>
      <td>${x.svcs.map(UI.svcTagHtml).join('')}</td>
    </tr>`).join('') || '<tr><td colspan="9" class="muted">No matching processes.</td></tr>';
  }

  function patchCarbon(sum) {
    const t = sum.totals, e = S.energy || {};
    UI.setText(el.cbCo2, t.gco2Hr.toFixed(1) + ' gCO₂eq/hr');
    UI.setText(el.cbCo2Mo, ((t.gco2Hr * 730) / 1000).toFixed(2) + ' kgCO₂eq/mo');
    UI.setText(el.cbWater, t.waterHr.toFixed(2) + ' L/hr');
    UI.setText(el.cbWaterMo, (t.waterHr * 730).toFixed(1) + ' L/mo');
    UI.setText(el.cbGrid, `${e.gco2Kwh || 0} gCO₂eq/kWh`);
    UI.setText(el.cbPue, `PUE ${e.pue || 0} · WUE ${e.wue || 0}`);
    UI.setText(el.cbWatts, `Pmin ${e.pMinW || 0} W · Pmax ${e.pMaxW || 0} W`);

    const slices = sum.slices.slice().sort((a, b) => b.gco2 - a.gco2);
    const maxC = Math.max(1e-9, ...slices.map(x => x.gco2));
    el.cbBody.innerHTML = slices.map(g => `<tr>
      <td><b>${UI.esc(UI.shortSlice(g.slice))}</b></td>
      <td class="num" style="color:var(--c-carbon);font-weight:700">${g.gco2.toFixed(2)} gCO₂eq/hr</td>
      <td class="num" style="color:var(--c-water)">${g.water.toFixed(3)} L/hr</td>
      <td style="min-width:140px"><div class="bar-track"><div class="bar-fill" style="width:${(g.gco2 / maxC * 100).toFixed(1)}%;background:var(--c-carbon)"></div></div></td>
    </tr>`).join('');
  }

  function patchRemediation(sum) {
    const ovs = S.overrides || {};
    const prot = new Set(S.protectedSlices || []);
    const hasOv = Object.keys(ovs).length > 0 || S.demoSpike;
    UI.setHidden(el.rmReset, !(S.isMock && hasOv));

    const slices = (sum && sum.slices) || [];
    el.rmSlices.innerHTML = slices.map(g => {
      const base = g.slice.split('/').pop();
      const isProt = prot.has(base);
      const ovTxt = UI.overrideLabel(ovs[g.slice]);
      const policy = isProt ? '<span class="pill pill-tone" style="--tone:var(--c-err)">Protected</span>'
        : ovTxt ? `<span class="pill pill-tone" style="--tone:var(--c-cpu)">${UI.esc(ovTxt)}</span>`
        : '<span class="pill muted">Unrestricted</span>';
      return `<tr>
        <td><b>${UI.esc(UI.shortSlice(g.slice))}</b></td>
        <td class="num"><span style="color:var(--c-cost);font-weight:700">${UI.usdHr(g.usdHr)}/hr</span> <span class="muted">(${UI.usdMo(g.usdMo)}/mo)</span></td>
        <td>${policy}</td>
        <td><button class="rem rem-xs" data-remediate="${UI.esc(g.slice)}">${UI.icon('zap', 'ic-sm')} Remediate…</button></td>
      </tr>`;
    }).join('') || '<tr><td colspan="4" class="muted">No active slices.</td></tr>';

    el.rmLog.innerHTML = (S.log || []).map(l =>
      `<tr><td class="num muted">${UI.esc(l.t)}</td><td class="k-${UI.esc(l.kind)}">${UI.esc(l.kind)}</td><td>${UI.esc(l.text)}</td></tr>`
    ).join('') || '<tr><td colspan="3" class="muted">No events recorded yet.</td></tr>';
  }

  function patch() {
    if (!S) return;
    const t0 = UI.nowMs();
    const prof = S.profile;
    const sum = S.summary;

    UI.setText(el.host, prof ? `${prof.type} · ${prof.region} (${prof.az}) · ${S.rate ? UI.usdHr(S.rate.usdHr) + '/hr' : ''}` : 'Awaiting host handshake…');
    UI.setHidden(el.offline, S.connected);

    const anoms = (sum && sum.anomalies) || [];
    const dotCls = 'dot ' + (!S.connected ? 'dot-off' : (anoms.length ? 'dot-warn' : 'dot-live'));
    if (el.dot.className !== dotCls) el.dot.className = dotCls;
    UI.setText(el.statusTxt, !S.connected ? 'Disconnected' : paused ? 'Paused' : anoms.length ? `${anoms.length} Alert${anoms.length > 1 ? 's' : ''}` : 'Live');

    UI.setHidden(el.badgeAnom, !anoms.length);
    if (anoms.length) UI.setText(el.badgeAnom, String(anoms.length));

    UI.setHidden(el.demoWrap, !S.isMock);
    if (S.isMock) {
      UI.setHidden(el.demoPop, !demoOpen);
      el.demoBtn.setAttribute('aria-expanded', String(demoOpen));
      el.demoSpike.className = S.demoSpike ? 'active-toggle' : '';
      UI.setText(el.spikeLbl, S.demoSpike ? 'Stop Cross-AZ Spike' : 'Inject Cross-AZ Spike');
      UI.setText(el.connLbl, S.connected ? 'Simulate Disconnect' : 'Reconnect Daemon');
    }

    if (sum) {
      if (activeTab === 'overview') patchOverview(sum);
      else if (activeTab === 'processes') patchProcesses();
      else if (activeTab === 'carbon') patchCarbon(sum);
      else if (activeTab === 'remediation') patchRemediation(sum);
    } else if (activeTab === 'remediation') {
      patchRemediation(null);
    }

    const dt = UI.nowMs() - t0;
    UI.setText(el.overhead, `Patch ${dt.toFixed(2)} ms · ${UI.fmtBytes(S.ipcBytes || 0)} IPC`);
  }

  UI.bindChartHover(el.canvas, el.tip, () => (S && S.history) || [], idx => {
    hoverIdx = idx;
    if (S && activeTab === 'overview') UI.drawTimeline(el.canvas, S.history || [], { hoverIdx, height: 168 });
  });

  if (el.prSearch) {
    el.prSearch.addEventListener('input', e => {
      searchQuery = e.target.value || '';
      if (S && activeTab === 'processes') patchProcesses();
    });
  }

  document.addEventListener('keydown', e => {
    const tabBtn = e.target && e.target.closest && e.target.closest('[role="tab"]');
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

  document.addEventListener('click', e => {
    const t = e.target;
    if (!t || !t.closest) return;
    const tabEl = t.closest('[data-tab]');
    const jumpEl = t.closest('[data-jump]');
    const remEl = t.closest('[data-remediate]');
    const sortEl = t.closest('[data-sort]');

    if (tabEl) setTab(tabEl.dataset.tab);
    else if (jumpEl) setTab(jumpEl.dataset.jump);
    else if (remEl) vscode.postMessage({ type: 'remediate', slice: remEl.dataset.remediate });
    else if (sortEl) {
      const k = sortEl.dataset.sort;
      if (sortKey === k) sortDir *= -1; else { sortKey = k; sortDir = -1; }
      if (S && activeTab === 'processes') patchProcesses();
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
      vscode.postMessage({ type: 'demoSpike', on: !(S && S.demoSpike) });
      demoOpen = false; UI.setHidden(el.demoPop, true);
    } else if (t.closest('#db-demo-reset') || t.closest('#rm-reset')) {
      vscode.postMessage({ type: 'demoReset' });
      demoOpen = false; UI.setHidden(el.demoPop, true);
    } else if (t.closest('#db-demo-conn')) {
      vscode.postMessage({ type: S && S.connected ? 'disconnect' : 'connect' });
      demoOpen = false; UI.setHidden(el.demoPop, true);
    }
  });

  window.addEventListener('message', e => {
    const msg = e.data;
    if (!msg) return;
    if (msg.type === 'switchTab' && msg.tab) { setTab(msg.tab); return; }
    S = msg;
    if (!paused) patch();
  });
  vscode.postMessage({ type: 'ready' });
})();
