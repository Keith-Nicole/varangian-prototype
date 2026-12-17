// Activity Bar Sidebar Webview — FinOps Control Center (contract v1.0, surgical DOM updates).
(function () {
  // DOM boundary: static ids below come from the template; a missing node is a
  // wiring bug that should fail loudly (the pre-migration code did the same).
  const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
  const vscode = acquireVsCodeApi();
  const UI = window.VarangianUI;
  const app = $('app');

  let S: ViewUpdate | null = null;
  let demoOpen = false;
  const expanded = new Set<string | undefined>();
  const cardMap = new Map<string, HTMLDivElement>();

  app.innerHTML = `
    <div class="sb-head">
      <div class="brand">
        <span class="brand-mark">${UI.icon('shield', 'ic-lg')}</span>
        <div style="min-width:0">
          <div class="brand-name truncate">Varangian</div>
          <div class="brand-sub truncate" id="sb-host">Connecting…</div>
        </div>
      </div>
      <div class="toolbar">
        <span class="pill" id="sb-status" role="status" aria-atomic="true"><span class="dot dot-live" id="sb-dot"></span><span id="sb-status-txt">Waiting</span></span>
        <button class="pill warn-count" id="sb-warn" hidden title="Engine warnings" aria-label="Engine warnings">${UI.icon('alert', 'ic-sm')}<span id="sb-warn-n" class="num">0</span></button>
        <button class="icon-btn" id="sb-open" title="Open FinOps Studio" aria-label="Open FinOps Studio">${UI.icon('external')}</button>
        <button class="icon-btn" id="sb-conn" title="Disconnect" aria-label="Toggle connection">${UI.icon('disconnect')}</button>
        <div class="demo-wrap" id="sb-demo-wrap" hidden>
          <button class="icon-btn" id="sb-demo-btn" title="Mock demo controls" aria-label="Mock demo controls" aria-expanded="false">${UI.icon('sliders')}</button>
          <div class="popover" id="sb-demo-pop" hidden>
            <div class="popover-head">Mock demo</div>
            <button id="sb-demo-spike">${UI.icon('flame')} <span id="sb-spike-lbl">Inject Cross-AZ Spike</span></button>
            <button id="sb-demo-reset">${UI.icon('reset')} Reset remediations</button>
          </div>
        </div>
      </div>
    </div>

    <div class="banner" id="sb-offline" style="--tone:var(--crit)" hidden>
      <div class="banner-left">
        ${UI.icon('alert')}
        <span class="banner-title" id="sb-offline-title">Daemon offline</span>
      </div>
      <button class="primary" id="sb-reconnect">Connect</button>
    </div>

    <div class="card sb-hero">
      <div class="card-title" title="Workload burn, direct attribution">
        <span>Workload burn</span>
        <span class="hint">hourly · projected</span>
      </div>
      <div class="sb-hero-row">
        <span class="sb-hero-val num" id="sb-hr">$0.0000/hr</span>
        <span class="sb-hero-mo num" id="sb-mo">$0.00/mo</span>
      </div>
      <div class="slice-bar" id="sb-hero-stack">${UI.stackHtml({ compute: 0, memory: 0, storage: 0, network: 0 }, 0, true)}</div>
      <div class="sb-meta">
        <span class="num" id="sb-co2">0.0 gCO₂/hr</span>
        <span class="num" id="sb-water">0.00 L/hr</span>
        <span class="num" id="sb-idle">Idle $0.00/hr</span>
      </div>
      <div class="sb-meta">
        <span class="num muted" id="sb-sys">System overhead $0.0000/hr</span>
        <span class="num muted" id="sb-health" hidden></span>
      </div>
    </div>

    <button class="banner" id="sb-anom" style="--tone:var(--warn);width:100%;text-align:left" hidden>
      <div class="banner-left">
        ${UI.icon('alert')}
        <div style="min-width:0">
          <div class="banner-title truncate" id="sb-anom-title">Warning</div>
          <div class="muted truncate" style="font-size:11px" id="sb-anom-sub"></div>
        </div>
      </div>
    </button>

    <div class="card-title">
      <span>Services &amp; cgroups</span>
      <span class="num muted" id="sb-count">0 slices</span>
    </div>
    <div class="sb-list" id="sb-list"></div>
    <div class="muted" id="sb-empty" style="padding:12px 4px;font-size:11px">Waiting for telemetry…</div>

    <div class="overhead-bar">
      <span class="num" id="sb-overhead">Patch 0.00 ms · 0 B</span>
      <span id="sb-mode">Live</span>
    </div>
  `;

  const el = {
    host: $('sb-host'), conn: $('sb-conn'), offline: $('sb-offline'), offlineTitle: $('sb-offline-title'),
    dot: $('sb-dot'), statusTxt: $('sb-status-txt'), warn: $('sb-warn'), warnN: $('sb-warn-n'),
    hr: $('sb-hr'), mo: $('sb-mo'), heroStack: $('sb-hero-stack'),
    co2: $('sb-co2'), water: $('sb-water'), idle: $('sb-idle'), sys: $('sb-sys'), health: $('sb-health'),
    anom: $('sb-anom'), anomTitle: $('sb-anom-title'), anomSub: $('sb-anom-sub'),
    count: $('sb-count'), list: $('sb-list'), empty: $('sb-empty'),
    demoWrap: $('sb-demo-wrap'), demoBtn: $('sb-demo-btn'), demoPop: $('sb-demo-pop'),
    demoSpike: $('sb-demo-spike'), spikeLbl: $('sb-spike-lbl'),
    overhead: $('sb-overhead'), mode: $('sb-mode')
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

  function cardKey(g: Slice): string { return g.cgroup_path || g.cgroup_id || g.slice_name; }

  function makeCard(g: Slice): HTMLDivElement {
    const key = cardKey(g);
    const div = document.createElement('div');
    div.className = 'slice-card';
    div.dataset.cgroupPath = key;
    div.innerHTML = `
      <div class="slice-top">
        <button class="slice-toggle" data-toggle="${UI.esc(key)}" aria-expanded="false" title="${UI.esc(key)}">
          <span class="slice-name truncate" data-role="name" title="${UI.esc(g.slice_name || key)}">${UI.esc(UI.displaySliceName(g.slice_name || key))}</span>
          <span class="slice-rate num" data-role="hr"></span>
          <span class="chev">${UI.icon('chevron', 'ic-sm')}</span>
        </button>
        <span data-role="action" class="slice-action-wrap"></span>
      </div>
      <div class="slice-meta">
        <span class="slice-mo num" data-role="mo"></span>
        <span class="slice-chips" data-role="badges" hidden></span>
      </div>
      <div class="slice-bar"><div class="svc-bar" data-role="bar"><span data-bar-fill style="width:0%"></span></div></div>
      <div class="slice-pids" data-role="pids" hidden></div>
    `;
    return div;
  }

  function patchCard(card: HTMLDivElement, g: Slice, snapshot: CostSnapshot, total: number): void {
    const key = cardKey(g);
    const isOpen = expanded.has(key);
    const system = g.scope === 'system';
    const sliceWarnings = (snapshot.warnings || []).filter(w => w.slice && (w.slice === g.cgroup_path || w.slice.endsWith('/' + g.slice_name)));
    const cls = 'slice-card' + (system ? ' scope-system' : '') + (sliceWarnings.length ? ' has-anom' : '') + (isOpen ? ' open' : '');
    if (card.className !== cls) card.className = cls;

    const toggle = card.querySelector('[data-toggle]');
    if (toggle) toggle.setAttribute('aria-expanded', String(isOpen));
    UI.setText(card.querySelector('[data-role="hr"]'), UI.usdHr(g.direct_usd_hr) + '/hr');
    UI.setText(card.querySelector('[data-role="mo"]'), UI.usdMo(g.projected_monthly_usd) + '/mo');
    UI.setWidth(card.querySelector('[data-bar-fill]'), total > 0 ? (g.direct_usd_hr / total) * 100 : 0);
    const cat = catOf(g.categories);
    const split = UI.CAT_KEYS.map(k => `${UI.CAT_LABEL[k]} ${UI.usdHr(cat[k])}/hr`).join(' · ');
    const barWrap = card.querySelector('[data-role="bar"]');
    if (barWrap) barWrap.setAttribute('title', `${g.slice_name} — ${split}`);

    const badges = card.querySelector('[data-role="badges"]');
    const tags: string[] = [UI.scopeChip(g.scope)];
    if (sliceWarnings.length) tags.push(`<span class="anom-code slice-code" tabindex="0" role="note" title="${UI.esc(sliceWarnings[0].message)}" aria-label="${UI.esc(sliceWarnings[0].message)}">${UI.esc(sliceWarnings[0].code)}</span>`);
    if (g.active_policy && g.active_policy.label) tags.push(`<span class="chip slice-chip" tabindex="0" role="note" title="${UI.esc(g.active_policy.label)}" aria-label="${UI.esc(g.active_policy.label)}"><span class="chip-dot"></span><span class="chip-label">${UI.esc(g.active_policy.label)}</span></span>`);
    if (!g.remediable && g.scope === 'system') {
      const tip = 'Denylisted system slice (target_protected)';
      tags.push(`<span class="chip slice-chip protected-chip" tabindex="0" role="note" title="${tip}" aria-label="${tip}">${UI.icon('lock', 'ic-sm')}<span class="chip-label">Protected</span></span>`);
    } else if (!g.remediable) {
      const tip = 'Not remediable (outside workload slice)';
      tags.push(`<span class="chip slice-chip readonly-chip" tabindex="0" role="note" title="${tip}" aria-label="${tip}">${UI.icon('eye', 'ic-sm')}<span class="chip-label">Read-only</span></span>`);
    }
    const badgeHtml = tags.join('');
    UI.setHidden(badges, !badgeHtml);
    if (badgeHtml) UI.setHtml(badges, badgeHtml);

    const action = card.querySelector('[data-role="action"]');
    if (action) {
      if (g.remediable) {
        UI.setHtml(action, `<button class="slice-action" data-remediate="${UI.esc(g.cgroup_path)}" aria-label="Remediate ${UI.esc(g.slice_name)}" title="Remediate ${UI.esc(g.slice_name)}">${UI.icon('zap', 'ic-sm')}</button>`);
      } else if (g.scope === 'system') {
        const tip = 'Denylisted system slice (target_protected)';
        UI.setHtml(action, `<span class="chip protected-chip" title="${tip}" aria-label="${tip}">${UI.icon('lock', 'ic-sm')}<span class="chip-label">Protected</span></span>`);
      } else {
        const tip = 'Not remediable (outside workload slice)';
        UI.setHtml(action, `<span class="chip readonly-chip" title="${tip}" aria-label="${tip}">${UI.icon('eye', 'ic-sm')}<span class="chip-label">Read-only</span></span>`);
      }
    }

    const pidsEl = card.querySelector('[data-role="pids"]');
    UI.setHidden(pidsEl, !isOpen);
    if (isOpen) {
      const cats = UI.CAT_KEYS.map(k =>
        `<div class="cat-row"><span>${UI.CAT_LABEL[k]}</span><span class="num">${UI.usdHr(cat[k])}</span></div>`
      ).join('');
      const procs = (snapshot.processes || []).filter(p => p.cgroup_path === g.cgroup_path || p.cgroup_id === g.cgroup_id);
      const pids = procs.map(p => {
        const rate = p.direct_usd_hr;
        return `<div class="pid-row" data-process-key="${UI.esc(p.process_key)}"><span class="truncate"><b>${UI.esc(p.comm)}</b>${p.exited ? ' <span class="chip exited-badge">Exited</span>' : ''} <span class="num" title="${UI.esc(p.process_key)}">#${UI.esc(p.tgid)}</span></span><span class="num">${p.cpu_pct.toFixed(0)}% · ${UI.fb(p.rss_bytes)} · ${UI.usdHr(rate)}</span></div>`;
      }).join('');
      UI.setHtml(pidsEl, `<div class="cat-grid">${cats}</div><div class="pid-list">${pids || '<div class="muted">No live processes this tick.</div>'}</div>`);
    }
  }

  function patch(): void {
    if (!S) return;
    const t0 = UI.nowMs();
    const hb = S.host_banner;
    const snap = S.cost_snapshot;
    const totals: Partial<Totals> = (snap && snap.totals) || {};
    const work: Partial<CostTotals> = totals.workloads_only || {};
    const env: Partial<EnvironmentalTotals> = totals.environmental || {};
    const recon: Partial<HostReconciliation> = totals.host_reconciliation || {};
    const conn: Connection = (snap && snap.connection) || {
      state: S.connected ? 'connected' : 'disconnected',
      retry_in_ms: null, dropped_frames: 0, malformed_lines: 0, seq_gaps: 0
    };
    const warnings: Warning[] = (snap && snap.warnings) || [];
    const warnOnly = warnings.filter(w => w.severity !== 'info');
    const warnCount = warnings.length;

    UI.setText(el.host, hb ? `${hb.instance_type} · ${hb.availability_zone}` : (S.connected ? 'Handshaking…' : 'Disconnected'));
    UI.setHidden(el.offline, conn.state === 'connected');
    UI.setText(el.offlineTitle, conn.state === 'reconnecting' ? 'Reconnecting to daemon…' : 'Daemon offline');
    el.conn.innerHTML = UI.icon(S.connected ? 'disconnect' : 'plug');
    el.conn.setAttribute('title', S.connected ? 'Disconnect' : 'Connect');
    el.conn.setAttribute('aria-label', S.connected ? 'Disconnect' : 'Connect');

    const dotCls = 'dot ' + (conn.state === 'disconnected' ? 'dot-off' : (warnOnly.length || conn.state === 'reconnecting' ? 'dot-warn' : 'dot-live'));
    if (el.dot.className !== dotCls) el.dot.className = dotCls;
    UI.setText(el.statusTxt, conn.state === 'reconnecting'
      ? `Reconnecting${conn.retry_in_ms ? ' ' + Math.ceil(conn.retry_in_ms / 1000) + 's' : ''}`
      : conn.state === 'disconnected' ? 'Offline' : (S.data_source === 'replay' ? 'Replay' : 'Connected'));
    const statusPill = $('sb-status');
    if (statusPill) statusPill.setAttribute('title', S.data_source === 'replay' ? 'Looping recorded capture, not live data' : '');

    UI.setHidden(el.warn, !warnCount);
    if (warnCount) UI.setText(el.warnN, String(warnCount));

    UI.setHidden(el.demoWrap, !S.is_mock);
    if (S.is_mock) {
      const demoSpike = !!(S.view_state && S.view_state.demo_spike);
      UI.setHidden(el.demoPop, !demoOpen);
      el.demoBtn.setAttribute('aria-expanded', String(demoOpen));
      el.demoSpike.className = demoSpike ? 'active-toggle' : '';
      UI.setText(el.spikeLbl, demoSpike ? 'Stop Cross-AZ Spike' : 'Inject Cross-AZ Spike');
    }

    const health: string[] = [];
    if (conn.dropped_frames) health.push(`${conn.dropped_frames} dropped`);
    if (conn.malformed_lines) health.push(`${conn.malformed_lines} malformed`);
    if (conn.seq_gaps) health.push(`${conn.seq_gaps} seq gaps`);
    UI.setHidden(el.health, !health.length);
    UI.setText(el.health, health.join(' · '));

    if (snap) {
      const slices = snap.slices || [];
      UI.setHidden(el.empty, slices.length > 0);
      UI.setText(el.hr, UI.usdHr(work.direct_usd_hr) + '/hr');
      UI.setText(el.mo, UI.usdMo(work.projected_monthly_usd) + '/mo');
      UI.patchStack(el.heroStack, catOf(work), work.direct_usd_hr || 0);
      UI.setText(el.co2, Number(env.gco2eq_hr || 0).toFixed(1) + ' gCO₂/hr');
      UI.setText(el.water, Number(env.water_liters_hr || 0).toFixed(2) + ' L/hr');
      UI.setText(el.idle, 'Idle ' + UI.usdHr(recon.idle_host_usd_hr) + '/hr');
      UI.setText(el.sys, 'System overhead ' + UI.usdHr((totals.system_overhead || {}).direct_usd_hr) + '/hr');
      UI.setText(el.count, UI.plural(slices.length, 'slice'));

      const first = warnOnly[0];
      UI.setHidden(el.anom, !first);
      if (first) {
        UI.setHtml(el.anomTitle, `${warnings.length} Warning${warnings.length > 1 ? 's' : ''}: <span class="anom-code">${UI.esc(first.code)}</span>`);
        UI.setText(el.anomSub, first.message || '');
      }

      const seen = new Set<string>();
      for (const g of slices) {
        const key = cardKey(g);
        seen.add(key);
        let card = cardMap.get(key);
        if (!card) { card = makeCard(g); cardMap.set(key, card); }
        patchCard(card, g, snap, work.direct_usd_hr || 0);
        el.list.appendChild(card);
      }
      for (const [k, card] of cardMap.entries()) {
        if (!seen.has(k)) { card.remove(); cardMap.delete(k); }
      }
    }

        const dt = UI.nowMs() - t0;
    const recordedDate = (S.data_source === 'replay' && snap && snap.timestamp_ms) ? new Date(snap.timestamp_ms).toISOString().slice(0, 10) : null;
    UI.setText(el.overhead, `Patch ${dt.toFixed(2)} ms · ${UI.fmtBytes(S.ipcBytes || 0)}`);
    UI.setText(el.mode, S.data_source === 'replay' ? `Replay · recorded ${recordedDate || ''}`.trim() : (S.is_mock ? 'Mock' : 'SSH'));
  }

  document.addEventListener('click', (e: MouseEvent) => {
    const t = e.target as Element | null;
    if (!t || !t.closest) return;
    if (t.closest('#sb-open') || t.closest('#sb-anom') || t.closest('#sb-warn')) {
      vscode.postMessage({ type: 'openConsole', tab: 'overview' });
    } else if (t.closest('#sb-conn')) {
      vscode.postMessage({ type: S && S.connected ? 'disconnect' : 'connect' });
    } else if (t.closest('#sb-reconnect')) {
      vscode.postMessage({ type: 'connect' });
    } else if (t.closest('#sb-demo-btn')) {
      demoOpen = !demoOpen;
      UI.setHidden(el.demoPop, !demoOpen);
      el.demoBtn.setAttribute('aria-expanded', String(demoOpen));
    } else if (t.closest('#sb-demo-spike')) {
      vscode.postMessage({ type: 'demoSpike', on: !(S && S.view_state && S.view_state.demo_spike) });
      demoOpen = false;
      UI.setHidden(el.demoPop, true);
    } else if (t.closest('#sb-demo-reset')) {
      vscode.postMessage({ type: 'demoReset' });
      demoOpen = false;
      UI.setHidden(el.demoPop, true);
    } else {
      const rem = t.closest('[data-remediate]') as HTMLElement | null;
      const tog = t.closest('[data-toggle]') as HTMLElement | null;
      if (rem) vscode.postMessage({ type: 'remediate', slice: rem.dataset.remediate });
      else if (tog) {
        const key = tog.dataset.toggle;
        if (expanded.has(key)) expanded.delete(key); else expanded.add(key);
        patch();
      }
    }
  });

  window.addEventListener('message', (e: MessageEvent<ViewUpdate | undefined>) => {
    const msg = e.data;
    if (!msg || !UI.checkSchema(msg)) return;
    S = msg;
    patch();
  });
  vscode.postMessage({ type: 'ready' });
})();
