// Activity Bar Sidebar Webview — FinOps Control Center (surgical DOM updates).
(function () {
  const vscode = acquireVsCodeApi();
  const UI = window.VarangianUI;
  const app = document.getElementById('app');

  let S = null;
  let demoOpen = false;
  const expanded = new Set();
  const cardMap = new Map();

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
        <span class="banner-title">Daemon offline</span>
      </div>
      <button class="primary" id="sb-reconnect">Connect</button>
    </div>

    <div class="card sb-hero">
      <div class="card-title" style="margin-bottom:6px" title="hourly · projected">
        <span>Attributed burn</span>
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
    </div>

    <button class="banner" id="sb-anom" style="--tone:var(--warn);width:100%;text-align:left" hidden>
      <div class="banner-left">
        ${UI.icon('alert')}
        <div style="min-width:0">
          <div class="banner-title truncate" id="sb-anom-title">Cost alert</div>
          <div class="muted truncate" style="font-size:11px" id="sb-anom-sub"></div>
        </div>
      </div>
    </button>

    <div class="card-title" style="margin:10px 2px 6px">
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

  const $ = id => document.getElementById(id);
  const el = {
    host: $('sb-host'), conn: $('sb-conn'), offline: $('sb-offline'),
    dot: $('sb-dot'), statusTxt: $('sb-status-txt'),
    hr: $('sb-hr'), mo: $('sb-mo'), heroStack: $('sb-hero-stack'),
    co2: $('sb-co2'), water: $('sb-water'), idle: $('sb-idle'),
    anom: $('sb-anom'), anomTitle: $('sb-anom-title'), anomSub: $('sb-anom-sub'),
    count: $('sb-count'), list: $('sb-list'), empty: $('sb-empty'),
    demoWrap: $('sb-demo-wrap'), demoBtn: $('sb-demo-btn'), demoPop: $('sb-demo-pop'),
    demoSpike: $('sb-demo-spike'), spikeLbl: $('sb-spike-lbl'),
    overhead: $('sb-overhead'), mode: $('sb-mode')
  };

  function makeCard(sliceName) {
    const div = document.createElement('div');
    div.className = 'slice-card';
    div.dataset.slice = sliceName;
    div.innerHTML = `
      <div class="slice-top">
        <button class="slice-toggle" data-toggle="${UI.esc(sliceName)}" aria-expanded="false" title="${UI.esc(sliceName)}">
          <span class="slice-name truncate" data-role="name" title="${UI.esc(sliceName)}">${UI.esc(UI.shortSlice(sliceName))}</span>
          <span class="slice-rate num" data-role="hr"></span>
          <span class="chev">${UI.icon('chevron', 'ic-sm')}</span>
        </button>
        <button class="slice-action" data-remediate="${UI.esc(sliceName)}" aria-label="Remediate ${UI.esc(sliceName)}" title="Remediate ${UI.esc(sliceName)}">
          ${UI.icon('zap', 'ic-sm')}
        </button>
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

  function patchCard(card, g, ov, isProt, total) {
    const isOpen = expanded.has(g.slice);
    const hasAnom = g.anomalies && g.anomalies.length > 0;
    const cls = 'slice-card' + (hasAnom ? ' has-anom' : '') + (isOpen ? ' open' : '');
    if (card.className !== cls) card.className = cls;

    const toggle = card.querySelector('[data-toggle]');
    if (toggle) toggle.setAttribute('aria-expanded', String(isOpen));
    UI.setText(card.querySelector('[data-role="hr"]'), UI.usdHr(g.usdHr) + '/hr');
    UI.setText(card.querySelector('[data-role="mo"]'), UI.usdMo(g.usdMo) + '/mo');
    UI.setWidth(card.querySelector('[data-bar-fill]'), total > 0 ? (g.usdHr / total) * 100 : 0);
    const split = UI.CAT_KEYS.map(k => `${UI.CAT_LABEL[k]} ${UI.usdHr(g.cat[k])}/hr`).join(' · ');
    const barWrap = card.querySelector('[data-role="bar"]');
    if (barWrap) barWrap.setAttribute('title', `${UI.shortSlice(g.slice)} — ${split}`);

    const badges = card.querySelector('[data-role="badges"]');
    const tags = [];
    if (hasAnom) tags.push(`<span class="chip chip-warn slice-chip" tabindex="0" role="note" title="${UI.esc(g.anomalies[0].title)}" aria-label="${UI.esc(g.anomalies[0].title)}"><span class="warn-dot"></span><span class="chip-label">${UI.esc(g.anomalies[0].title)}</span></span>`);
    const ovTxt = UI.overrideLabel(ov);
    if (ovTxt) tags.push(`<span class="chip slice-chip" tabindex="0" role="note" title="${UI.esc(ovTxt)}" aria-label="${UI.esc(ovTxt)}"><span class="chip-dot"></span><span class="chip-label">${UI.esc(ovTxt)}</span></span>`);
    if (isProt) tags.push(`<span class="chip slice-chip" tabindex="0" role="note" title="Protected slice" aria-label="Protected slice">${UI.icon('lock', 'ic-sm')}<span class="chip-label">Protected</span></span>`);
    const badgeHtml = tags.join('');
    UI.setHidden(badges, !badgeHtml);
    if (badgeHtml) UI.setHtml(badges, badgeHtml);

    const pidsEl = card.querySelector('[data-role="pids"]');
    UI.setHidden(pidsEl, !isOpen);
    if (isOpen) {
      const cats = UI.CAT_KEYS.map(k =>
        `<div class="cat-row"><span>${UI.CAT_LABEL[k]}</span><span class="num">${UI.usdHr(g.cat[k])}</span></div>`
      ).join('');
      const pids = (g.pids || []).map(p =>
        `<div class="pid-row"><span class="truncate"><b>${UI.esc(p.comm)}</b> <span class="num">#${p.pid}</span></span><span class="num">${p.cpuPct.toFixed(0)}% · ${p.rssMb}M · ${UI.usdHr(p.usdHr)}</span></div>`
      ).join('');
      UI.setHtml(pidsEl, `<div class="cat-grid">${cats}</div><div class="pid-list">${pids}</div>`);
    }
  }

  function patch() {
    if (!S) return;
    const t0 = UI.nowMs();
    const sum = S.summary;
    const prof = S.profile;

    UI.setText(el.host, prof ? `${prof.type} · ${prof.az}` : (S.connected ? 'Handshaking…' : 'Disconnected'));
    UI.setHidden(el.offline, S.connected);
    el.conn.innerHTML = UI.icon(S.connected ? 'disconnect' : 'plug');
    el.conn.setAttribute('title', S.connected ? 'Disconnect' : 'Connect');
    el.conn.setAttribute('aria-label', S.connected ? 'Disconnect' : 'Connect');

    const dotCls = 'dot ' + (!S.connected ? 'dot-off' : (sum && sum.anomalies.length ? 'dot-warn' : 'dot-live'));
    if (el.dot.className !== dotCls) el.dot.className = dotCls;
    UI.setText(el.statusTxt, !S.connected ? 'Offline' : sum ? `${sum.slices.length} active` : 'Waiting');

    UI.setHidden(el.demoWrap, !S.isMock);
    if (S.isMock) {
      UI.setHidden(el.demoPop, !demoOpen);
      el.demoBtn.setAttribute('aria-expanded', String(demoOpen));
      el.demoSpike.className = S.demoSpike ? 'active-toggle' : '';
      UI.setText(el.spikeLbl, S.demoSpike ? 'Stop Cross-AZ Spike' : 'Inject Cross-AZ Spike');
    }

    if (sum) {
      UI.setHidden(el.empty, sum.slices.length > 0);
      UI.setText(el.hr, UI.usdHr(sum.totals.usdHr) + '/hr');
      UI.setText(el.mo, UI.usdMo(sum.totals.usdMo) + '/mo');
      UI.patchStack(el.heroStack, sum.totals.cat, sum.totals.usdHr);
      UI.setText(el.co2, sum.totals.gco2Hr.toFixed(1) + ' gCO₂/hr');
      UI.setText(el.water, sum.totals.waterHr.toFixed(2) + ' L/hr');
      UI.setText(el.idle, 'Idle ' + UI.usdHr(sum.host.idleHostHr) + '/hr');
      UI.setText(el.count, `${sum.slices.length} slices`);

      const anoms = sum.anomalies || [];
      UI.setHidden(el.anom, !anoms.length);
      if (anoms.length) {
        UI.setText(el.anomTitle, `${anoms.length} Cost Alert${anoms.length > 1 ? 's' : ''}: ${anoms[0].title}`);
        UI.setText(el.anomSub, `${UI.shortSlice(anoms[0].slice)} · ${anoms[0].detail}`);
      }

      const seen = new Set();
      const prot = new Set(S.protectedSlices || []);
      const ovs = S.overrides || {};
      for (const g of sum.slices) {
        seen.add(g.slice);
        let card = cardMap.get(g.slice);
        if (!card) { card = makeCard(g.slice); cardMap.set(g.slice, card); }
        const base = g.slice.split('/').pop();
        patchCard(card, g, ovs[g.slice], prot.has(base), sum.totals.usdHr);
        el.list.appendChild(card);
      }
      for (const [k, card] of cardMap.entries()) {
        if (!seen.has(k)) { card.remove(); cardMap.delete(k); }
      }
    }

    const dt = UI.nowMs() - t0;
    UI.setText(el.overhead, `Patch ${dt.toFixed(2)} ms · ${UI.fmtBytes(S.ipcBytes || 0)}`);
    UI.setText(el.mode, S.isMock ? 'Mock' : 'SSH');
  }

  document.addEventListener('click', e => {
    const t = e.target;
    if (!t || !t.closest) return;
    if (t.closest('#sb-open') || t.closest('#sb-anom')) {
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
      vscode.postMessage({ type: 'demoSpike', on: !(S && S.demoSpike) });
      demoOpen = false;
      UI.setHidden(el.demoPop, true);
    } else if (t.closest('#sb-demo-reset')) {
      vscode.postMessage({ type: 'demoReset' });
      demoOpen = false;
      UI.setHidden(el.demoPop, true);
    } else {
      const rem = t.closest('[data-remediate]');
      const tog = t.closest('[data-toggle]');
      if (rem) vscode.postMessage({ type: 'remediate', slice: rem.dataset.remediate });
      else if (tog) {
        const sl = tog.dataset.toggle;
        if (expanded.has(sl)) expanded.delete(sl); else expanded.add(sl);
        patch();
      }
    }
  });

  window.addEventListener('message', e => { S = e.data; patch(); });
  vscode.postMessage({ type: 'ready' });
})();
