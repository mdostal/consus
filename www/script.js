/* Consus landing page: theme toggle, working product mock, copy buttons. No dependencies, no network. */
(() => {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const root = document.documentElement;
  root.classList.add('js');

  /* Small DOM helper: element with class and text. */
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };
  /* A status line: a chip followed by plain text (and optional code). */
  const setStatus = (target, chipCls, chipText, text, code) => {
    target.textContent = '';
    target.append(el('span', 'chip ' + chipCls, chipText), document.createTextNode(' ' + text));
    if (code) target.append(document.createTextNode(' '), el('code', '', code), document.createTextNode('.'));
  };

  /* ── Theme ─────────────────────────────────────────────────────────── */
  const toggle = $('#theme-toggle');
  const dark = matchMedia('(prefers-color-scheme: dark)');
  const isDark = () => (root.dataset.theme ? root.dataset.theme === 'dark' : dark.matches);
  const syncToggle = () => toggle.setAttribute('aria-label', isDark() ? 'Switch to light theme' : 'Switch to dark theme');
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const applyTheme = (next) => {
    root.dataset.theme = next;
    try { localStorage.setItem('consus-theme', next); } catch (e) { /* private mode */ }
    syncToggle();
  };
  toggle.addEventListener('click', () => {
    const next = isDark() ? 'light' : 'dark';
    if (!document.startViewTransition || reduce.matches) { applyTheme(next); return; }
    const r = toggle.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const rad = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    const t = document.startViewTransition(() => applyTheme(next));
    t.ready.then(() => root.animate(
      { clipPath: ['circle(0px at ' + x + 'px ' + y + 'px)', 'circle(' + rad + 'px at ' + x + 'px ' + y + 'px)'] },
      { duration: 420, easing: 'cubic-bezier(.2,.7,.2,1)', pseudoElement: '::view-transition-new(root)' }
    )).catch(() => {});
  });
  dark.addEventListener('change', syncToggle);
  syncToggle();

  /* ── Tabs ──────────────────────────────────────────────────────────── */
  const tabs = $$('[role="tab"]');
  const tabBar = $('.tabs');
  const ind = el('span', 'tab-ind');
  ind.setAttribute('aria-hidden', 'true');
  tabBar.append(ind);
  const moveInd = () => {
    const on = tabs.find((t) => t.getAttribute('aria-selected') === 'true');
    if (!on) return;
    ind.style.setProperty('--x', on.offsetLeft + 10 + 'px');
    ind.style.setProperty('--w', Math.max(0, on.offsetWidth - 20));
    root.classList.add('has-ind');
  };
  const select = (tab, focus) => {
    tabs.forEach((t) => {
      const on = t === tab;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
      const panel = document.getElementById(t.getAttribute('aria-controls'));
      const was = !panel.hidden;
      panel.hidden = !on;
      panel.classList.remove('enter');
      if (on && !was) { void panel.offsetWidth; panel.classList.add('enter'); }
    });
    moveInd();
    if (focus) tab.focus();
  };
  tabs.forEach((t, i) => {
    t.addEventListener('click', () => { select(t); history.replaceState(null, '', '#' + t.id); });
    t.addEventListener('keydown', (e) => {
      const k = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
      if (k) { e.preventDefault(); select(tabs[(i + k + tabs.length) % tabs.length], true); }
      if (e.key === 'Home') { e.preventDefault(); select(tabs[0], true); }
      if (e.key === 'End') { e.preventDefault(); select(tabs[tabs.length - 1], true); }
    });
  });
  const goto = (name) => select($('#tab-' + name));
  moveInd();
  addEventListener('resize', moveInd);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(moveInd);
  /* Deep links: #tab-docs opens that view. */
  const fromHash = () => { const t = tabs.find((x) => '#' + x.id === location.hash); if (t) select(t); };
  fromHash();
  addEventListener('hashchange', fromHash);

  /* ── Decisions, client switcher and the KB loop ────────────────────── */
  const answers = {};
  const kbTitles = {
    d1: (v) => ({ A: 'Relay keeps its retry queue in a Postgres table', B: 'Relay keeps its retry queue in Redis streams', C: 'Relay keeps its retry queue in a managed cloud queue' }[v]),
    d2: (v) => 'atlas public API readiness for the v1 freeze: ' + v + ' of 5',
    d3: () => "orbit's legacy /sync endpoint decision",
  };
  const clientSel = $('#client-select');
  const items = $$('.q-item');
  const cards = $$('[data-decision-card]');
  const verdict = $('#verdict');
  let current = 'd1';

  const renderVerdict = (id) => {
    $('#' + id).hidden = true;
    verdict.hidden = false;
    verdict.textContent = '';
    const ns = 'http://www.w3.org/2000/svg';
    const tick = document.createElementNS(ns, 'svg');
    tick.setAttribute('class', 'tick'); tick.setAttribute('viewBox', '0 0 28 28'); tick.setAttribute('aria-hidden', 'true');
    const c = document.createElementNS(ns, 'circle'); c.setAttribute('cx', '14'); c.setAttribute('cy', '14'); c.setAttribute('r', '10');
    const pth = document.createElementNS(ns, 'path'); pth.setAttribute('d', 'M9 14.5l3.5 3.5L19 11');
    tick.append(c, pth);
    verdict.append(tick);
    const p1 = el('p');
    p1.append(el('strong', '', 'Recorded. '), document.createTextNode('Your answer: ' + answers[id] + '. It is in the audit log and the KB.'));
    verdict.append(p1, el('p', 'small', 'No events webhook is configured, so nothing left your machine.'));
  };

  const showCard = (id) => {
    current = id;
    items.forEach((b) => b.setAttribute('aria-current', String(b.dataset.decision === id)));
    cards.forEach((c) => { c.hidden = c.dataset.decisionCard !== id; });
    verdict.hidden = true;
    if (answers[id]) renderVerdict(id);
  };

  const refreshCounts = () => {
    const visible = items.filter((b) => !b.closest('li').hidden);
    const open = visible.filter((b) => !answers[b.dataset.decision]).length;
    const d = $('#count-decisions');
    if (d.textContent !== String(open)) { d.classList.remove('pop'); void d.offsetWidth; d.classList.add('pop'); }
    d.textContent = open;
    d.dataset.zero = String(open === 0);
    const inbox = $$('.inbox-list li').filter((li) => !li.hidden).length;
    const i = $('#count-inbox');
    i.textContent = inbox;
    i.dataset.zero = String(inbox === 0);
  };

  const applyClient = () => {
    const c = clientSel.value;
    $$('[data-client]').forEach((n) => { n.hidden = !(c === 'all' || n.dataset.client === c); });
    const visible = items.filter((b) => !b.closest('li').hidden);
    if (visible.length && !visible.some((b) => b.dataset.decision === current)) showCard(visible[0].dataset.decision);
    refreshCounts();
  };

  items.forEach((b) => b.addEventListener('click', () => showCard(b.dataset.decision)));
  clientSel.addEventListener('change', applyClient);

  $$('form.answer').forEach((form) => {
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const id = form.dataset.form;
      let value = '';
      if (id === 'd3') value = form.elements.d3.value.trim();
      else { const c = form.querySelector('input:checked'); value = c ? c.value : ''; }
      const msg = $('.form-msg', form);
      if (!value) { msg.hidden = false; return; }
      msg.hidden = true;
      answers[id] = id === 'd3' ? '"' + value.slice(0, 80) + '"' : value;
      const st = $('.q-item[data-decision="' + id + '"] [data-state]');
      st.textContent = 'Answered';
      st.classList.add('is-done');
      $('#kb-new-title').textContent = kbTitles[id](value);
      $('#kb-new').hidden = false;
      renderVerdict(id);
      refreshCounts();
    });
    $$('input', form).forEach((i) => i.addEventListener('change', () => { $('.form-msg', form).hidden = true; }));
  });

  /* Inbox rows jump to the item. */
  $$('.row[data-jump]').forEach((r) => r.addEventListener('click', () => {
    goto(r.dataset.jump);
    if (r.dataset.select) showCard(r.dataset.select);
  }));

  /* ── Docs ──────────────────────────────────────────────────────────── */
  const docItems = $$('.tree-item');
  docItems.forEach((b) => b.addEventListener('click', () => {
    docItems.forEach((x) => x.setAttribute('aria-current', String(x === b)));
    $$('[data-doc-view]').forEach((v) => { v.hidden = v.dataset.docView !== b.dataset.doc; });
  }));

  const secText = $('#section-text');
  const secForm = $('#section-form');
  const secInput = $('#section-input');
  const original = secText.textContent;
  const proposal = $('#proposal');
  const diff = $('#diff');
  const status = $('#prop-status');
  const applied = $('#report-applied');
  let pending = '';

  $('#edit-section').addEventListener('click', () => { secForm.hidden = false; secText.hidden = true; secInput.focus(); });
  $('#section-cancel').addEventListener('click', () => { secForm.hidden = true; secText.hidden = false; secInput.value = secText.textContent; });
  secForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const next = secInput.value.trim();
    secForm.hidden = true;
    secText.hidden = false;
    if (!next || next === secText.textContent) return;
    const line = (cls, txt) => el('span', cls, txt + '\n');
    diff.textContent = '';
    diff.append(line('ctxl', '--- a/docs/retry-queue-prd.md'), line('ctxl', '+++ b/docs/retry-queue-prd.md'), line('ctxl', '## Backoff'), line('del', '- ' + secText.textContent), line('add', '+ ' + next));
    pending = next;
    proposal.hidden = false;
    applied.hidden = false;
    setStatus(status, 'chip-wait', 'Waiting for harness', 'Written to', '.pHive/handoffs/p-14.json');
    status.append(document.createTextNode(' Consus does not edit the repo.'));
  });
  applied.addEventListener('click', () => {
    secText.textContent = pending || secText.textContent;
    setStatus(status, 'chip-ok', 'Applied', 'Your agent reported the result and opened a pull request. The doc now shows the new text.');
    applied.hidden = true;
  });

  /* ── Diagram ───────────────────────────────────────────────────────── */
  const nodes = $$('.node');
  const labels = { api: 'Ingest API', q: 'Retry queue', worker: 'Worker', db: 'Postgres' };
  const names = { ...labels };
  const input = $('#rename-input');
  const source = $('#source');
  const changeset = $('#changeset');
  const fire = $('#fire');
  const fireStatus = $('#fire-status');
  const changes = [];
  let selected = 'worker';

  const renderSource = () => {
    source.textContent = 'flowchart LR\n  api[' + names.api + '] --> q[' + names.q + ']\n  q --> worker[' + names.worker + ']\n  worker --> db[(' + names.db + ')]';
  };
  const pick = (id) => {
    selected = id;
    nodes.forEach((n) => { const on = n.dataset.node === id; n.classList.toggle('is-selected', on); n.setAttribute('aria-pressed', String(on)); });
    input.value = names[id];
  };
  nodes.forEach((n) => {
    n.addEventListener('click', () => pick(n.dataset.node));
    n.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(n.dataset.node); } });
  });
  $('#rename-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = input.value.trim();
    if (!v || v === names[selected]) return;
    changes.push('rename "' + names[selected] + '" to "' + v + '"');
    names[selected] = v;
    const nodeEl = $('.node[data-node="' + selected + '"]');
    $('text', nodeEl).textContent = v;
    nodeEl.classList.remove('flash'); void nodeEl.getBoundingClientRect(); nodeEl.classList.add('flash');
    renderSource();
    changeset.textContent = changes.length + ' pending: ' + changes.join('; ') + '.';
    fire.disabled = false;
    fireStatus.hidden = true;
  });
  fire.addEventListener('click', () => {
    fire.disabled = true;
    fireStatus.hidden = false;
    setStatus(fireStatus, 'chip-wait', 'Waiting for harness', 'Proposal sent as {diff, description}. Consus does not edit the repo.');
    changeset.textContent = 'Sent. No changes pending.';
    changes.length = 0;
  });
  renderSource();

  /* ── Mobile menu and section highlight ─────────────────────────────── */
  const menuBtn = $('#menu-btn');
  const nav = $('#primary-nav');
  menuBtn.addEventListener('click', () => {
    const open = nav.classList.toggle('open');
    menuBtn.setAttribute('aria-expanded', String(open));
    menuBtn.textContent = open ? 'Close' : 'Menu';
  });
  $$('a', nav).forEach((a) => a.addEventListener('click', () => {
    nav.classList.remove('open'); menuBtn.setAttribute('aria-expanded', 'false'); menuBtn.textContent = 'Menu';
  }));
  const links = $$('a[href^="#"]', nav);
  const spySections = links.map((a) => [a, document.getElementById(a.getAttribute('href').slice(1))]).filter(([, s]) => s);
  const spy = () => {
    const line = innerHeight * 0.4;
    let cur = null;
    spySections.forEach(([a, s]) => { const r = s.getBoundingClientRect(); if (r.top <= line && r.bottom > line) cur = a; });
    links.forEach((l) => (l === cur ? l.setAttribute('aria-current', 'true') : l.removeAttribute('aria-current')));
  };
  addEventListener('scroll', spy, { passive: true });
  spy();

  /* ── Reset ─────────────────────────────────────────────────────────── */
  $('#demo-reset').addEventListener('click', () => {
    Object.keys(answers).forEach((k) => delete answers[k]);
    $$('.q-item [data-state]').forEach((s) => { s.textContent = 'Open'; s.classList.remove('is-done'); });
    $$('form.answer').forEach((f) => f.reset());
    $('#kb-new').hidden = true;
    secText.textContent = original; secInput.value = original; pending = '';
    secForm.hidden = true; secText.hidden = false; proposal.hidden = true;
    Object.assign(names, labels);
    nodes.forEach((n) => { $('text', n).textContent = labels[n.dataset.node]; });
    changes.length = 0;
    changeset.textContent = 'No changes yet.';
    fire.disabled = true; fireStatus.hidden = true;
    renderSource(); pick('worker');
    clientSel.value = 'all';
    current = '';
    applyClient();
    showCard('d1');
  });

  /* ── Copy buttons ──────────────────────────────────────────────────── */
  const live = $('#copy-live');
  $$('[data-code]').forEach((box) => {
    const btn = $('.copy', box);
    if (!btn) return;
    btn.addEventListener('click', async () => {
      const text = $('code', box).innerText;
      try { await navigator.clipboard.writeText(text); }
      catch (e) {
        const ta = document.createElement('textarea');
        ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.append(ta); ta.select();
        try { document.execCommand('copy'); } catch (err) { /* ignore */ }
        ta.remove();
      }
      const label = $('span', btn);
      btn.classList.add('is-done');
      label.textContent = 'Copied';
      live.textContent = 'Copied to clipboard.';
      setTimeout(() => { btn.classList.remove('is-done'); label.textContent = 'Copy'; live.textContent = ''; }, 1800);
    });
  });

  /* ── Craft: header shadow, scroll reveals, flow pause ─────────────── */
  const header = $('.site-header');
  const onScroll = () => header.classList.toggle('scrolled', scrollY > 8);
  addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  if ('IntersectionObserver' in window && !reduced) {
    const targets = $$('.section-head, .app, .flow, .fpanel, .gloss > div, .trust-col, .qs > li, .transport > div, .foot-grid > *');
    targets.forEach((n) => {
      n.classList.add('reveal');
      const sibs = [...n.parentElement.children].filter((c) => c.classList.contains('reveal'));
      n.style.setProperty('--i', Math.min(sibs.indexOf(n), 5));
    });
    root.classList.add('js-reveal');
    const io = new IntersectionObserver((entries) => {
      entries.forEach((e) => {
        if (!e.isIntersecting) return;
        const n = e.target;
        io.unobserve(n);
        n.classList.add('in');
        const done = () => { n.classList.remove('reveal', 'in'); n.style.removeProperty('--i'); };
        n.addEventListener('transitionend', done, { once: true });
        setTimeout(done, 900);
      });
    }, { rootMargin: '0px 0px -6% 0px', threshold: 0.05 });
    targets.forEach((n) => io.observe(n));
    /* Printing, or jumping straight to the end, should never leave anything hidden. */
    addEventListener('beforeprint', () => targets.forEach((n) => n.classList.add('in')));
  }

  const flow = $('.flow');
  if (flow && 'IntersectionObserver' in window) {
    new IntersectionObserver(([e]) => flow.classList.toggle('paused', !e.isIntersecting), { threshold: 0.1 }).observe(flow);
  }

  applyClient();
})();
