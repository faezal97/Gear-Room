/* Equiption: the platform layer.
   The app asks window.platform.use('db' | 'downloads' | 'desktop') for its services.
   Here they are backed by Supabase (shared data and sign-in) and the browser itself
   (downloads, printing, installing). */
(() => {
  const cfg = window.GEAR_CONFIG || {};
  const configured = !!(cfg.supabaseUrl && cfg.supabaseAnonKey && window.supabase);
  const sb = configured ? window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }
  }) : null;

  const COLLECTIONS = ['items', 'checkouts', 'lists'];
  const rid = () => {
    const a = 'abcdefghijklmnopqrstuvwxyz0123456789', b = new Uint8Array(20);
    crypto.getRandomValues(b); return [...b].map(x => a[x % 36]).join('');
  };
  const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
  const merge = (base, patch) => {
    const out = { ...(base || {}) };
    for (const [k, v] of Object.entries(patch)) out[k] = isObj(v) && isObj(out[k]) ? merge(out[k], v) : v;
    return out;
  };
  // Browsers word "the request never got an answer" differently: Safari says "Load failed",
  // Chrome "Failed to fetch", Firefox "NetworkError…". Show one plain message for all of them.
  const NO_NET = /load failed|failed to fetch|networkerror|network request failed|fetch failed|network connection was lost|internet connection appears to be offline|err_internet|err_network|timed out|timeout/i;
  const OFFLINE_MSG = "Can't reach the server. Check your internet connection, or try Wi-Fi, then try again.";
  const isOffline = e => !navigator.onLine || NO_NET.test(e?.message || String(e || '')) || e?.name === 'AuthRetryableFetchError';
  const say = e => isOffline(e) ? OFFLINE_MSG : (e?.message || String(e || 'Something went wrong'));
  const fail = e => {
    const off = isOffline(e);
    const err = new Error(off ? OFFLINE_MSG : (e?.message || 'error'));
    err.code = off ? 'offline' : e?.code === '42501' || /row-level security|permission/i.test(e?.message || '') ? 'forbidden' : (e?.code || 'error');
    return err;
  };

  /* ---------- shared database: one "docs" table, keyed by collection + id ---------- */
  const cache = Object.fromEntries(COLLECTIONS.map(c => [c, new Map()]));
  const subs = Object.fromEntries(COLLECTIONS.map(c => [c, new Set()]));
  const loaded = {};
  const emit = c => {
    const snap = { docs: [...cache[c]].map(([id, d]) => ({ id, exists: true, data: () => d })), metadata: { fromCache: !loaded[c] } };
    for (const s of subs[c]) s.next(snap);
  };
  async function loadAll(c) {
    const m = new Map(); let from = 0;
    for (;;) {
      const { data, error } = await sb.from('docs').select('id,data').eq('collection', c).range(from, from + 999);
      if (error) throw fail(error);
      for (const r of data) m.set(r.id, r.data);
      if (data.length < 1000) break; from += 1000;
    }
    cache[c] = m; loaded[c] = true; emit(c);
  }
  let channel = null;
  function listen() {
    if (channel) return;
    channel = sb.channel('docs-changes')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'docs' }, p => {
        const row = p.eventType === 'DELETE' ? p.old : p.new, c = row?.collection;
        if (!cache[c]) return;
        if (p.eventType === 'DELETE') cache[c].delete(row.id); else cache[c].set(row.id, row.data);
        emit(c);
      })
      .subscribe(status => { if (status === 'SUBSCRIBED') COLLECTIONS.forEach(c => subs[c].size && loadAll(c).catch(() => {})); });
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && channel) COLLECTIONS.forEach(c => subs[c].size && loadAll(c).catch(() => {}));
  });

  async function write(c, id, data) {
    const prev = cache[c].get(id);
    cache[c].set(id, data); emit(c);
    const { error } = await sb.from('docs').upsert({ collection: c, id, data });
    if (error) { prev === undefined ? cache[c].delete(id) : cache[c].set(id, prev); emit(c); throw fail(error); }
  }
  const db = {
    collection(c) {
      return {
        async add(data) { const id = rid(); await write(c, id, data); return { id }; },
        onSnapshot(next, error) {
          const s = { next, error }; subs[c].add(s); listen();
          if (loaded[c]) emit(c); else loadAll(c).catch(e => error && error(e));
          return () => subs[c].delete(s);
        }
      };
    },
    doc(path) {
      const [c, id] = path.split('/');
      return {
        set: data => write(c, id, data),
        update: patch => write(c, id, merge(cache[c].get(id), patch)),
        async delete() {
          const prev = cache[c].get(id);
          cache[c].delete(id); emit(c);
          const { error } = await sb.from('docs').delete().eq('collection', c).eq('id', id);
          if (error) { if (prev !== undefined) cache[c].set(id, prev); emit(c); throw fail(error); }
        }
      };
    }
  };

  /* ---------- joining: a username and the shared team code, once per device ---------- */
  const SETUP_MSG = "Equiption isn't fully set up yet. Ask the person who runs it to finish the username sign-in steps in the README.";
  const notSetUp = e => /anonymous.*disabled|signups? not allowed|could not find the function|does not exist/i.test(e?.message || '');
  let dlg = null;
  function joinDialog() {
    if (dlg) return dlg;
    dlg = document.createElement('dialog');
    dlg.id = 'dlg-auth';
    dlg.innerHTML = `<form id="f-auth">
      <h3>Welcome to Equiption</h3>
      <p class="sub">Type a username and your team code. You only need to do this once on each device.</p>
      <label>Username<input id="a-name" maxlength="40" autocomplete="nickname" required placeholder="Your name"></label>
      <label>Team code<input id="a-code" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" required placeholder="Ask your team for it"></label>
      <p class="msg" id="a-msg" role="status"></p>
      <div class="dfoot"><button type="button" id="a-other" hidden>No, use another name</button><button class="pri" id="a-go">Continue</button></div>
    </form>`;
    document.body.append(dlg);
    dlg.addEventListener('cancel', e => e.preventDefault());
    const $ = s => dlg.querySelector(s);
    let known = '';  // a username that already exists, waiting for "Yes, that's me"
    const ask = name => {
      known = name; $('#a-other').hidden = !name;
      $('#a-go').textContent = name ? "Yes, that's me" : 'Continue';
      $('#a-msg').textContent = name ? `"${name}" already has an account. Is that you?` : '';
    };
    $('#a-name').addEventListener('input', () => known && ask(''));
    $('#a-other').onclick = () => { ask(''); $('#a-name').focus(); $('#a-name').select(); };
    $('#f-auth').addEventListener('submit', async e => {
      e.preventDefault(); const go = $('#a-go'); go.disabled = true;
      const name = $('#a-name').value, code = $('#a-code').value, existing = !!known;
      if (!known) $('#a-msg').textContent = '';
      try {
        const r = await join(name, code, existing);
        if (r.status === 'ok') { $('#a-msg').textContent = ''; await enter(); return; }
        if (r.status === 'exists') { ask(r.username); return; }
        ask('');
        $('#a-msg').textContent = { bad_code: "That team code isn't right. Check it and try again.",
          wait: 'Too many wrong codes. Try again in an hour.', bad_name: 'Type a username.' }[r.status] || SETUP_MSG;
      } catch (err) {
        $('#a-msg').textContent = isOffline(err) ? OFFLINE_MSG : notSetUp(err) ? SETUP_MSG
          : /rate|too many/i.test(err.message || '') ? 'Too many tries from this network. Wait a while and try again.'
          : 'Could not continue: ' + (err.message || err);
      } finally { go.disabled = false; }
    });
    setTimeout(() => $('#a-name')?.focus(), 0);
    return dlg;
  }
  // Each device gets its own silent login; the team code then links it to a person.
  async function join(name, code, existing, again) {
    const { data } = await sb.auth.getSession();
    if (!data.session) { const { error } = await sb.auth.signInAnonymously(); if (error) throw error; }
    const r = await sb.rpc('join_team', { p_username: name, p_code: code, p_existing: existing });
    // This device's login was deleted on the server: start a fresh one, once.
    if (r.error && !again && (r.error.code === '23503' || /jwt|foreign key/i.test(r.error.message || ''))) {
      await sb.auth.signOut({ scope: 'local' }); return join(name, code, existing, true);
    }
    if (r.error) throw r.error;
    return r.data;
  }

  let member = null;
  const domReady = new Promise(r => document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', r, { once: true }) : r());
  async function whoami() {
    const { data, error } = await sb.rpc('whoami');
    if (error) throw notSetUp(error) ? Object.assign(new Error(SETUP_MSG), { code: 'setup' }) : fail(error);
    return data;
  }
  function cantConnect(retry) {
    const d = joinDialog();
    d.querySelector('#f-auth').innerHTML = `<h3>Can't reach the server</h3>
      <p>Equiption couldn't connect. Check your internet connection, or switch to Wi-Fi, then try again.</p>
      <p class="sub">If it only fails on mobile data, a VPN, ad blocker or your network may be blocking it.</p>
      <p class="msg" role="status"></p>
      <div class="dfoot"><button type="button" class="pri" id="a-retry">Try again</button></div>`;
    const b = d.querySelector('#a-retry');
    b.onclick = () => { b.disabled = true; b.textContent = 'Trying…'; retry(); };
    if (!d.open) d.showModal();
  }
  // Back to the join form, whatever the dialog was showing.
  function showJoin(text) {
    if (dlg && !dlg.querySelector('#a-name')) { dlg.remove(); dlg = null; }
    const d = joinDialog(); if (!d.open) d.showModal();
    if (text) d.querySelector('#a-msg').textContent = text;
  }
  window.addEventListener('online', () => document.getElementById('a-retry')?.click());
  async function signOut() { await sb.auth.signOut(); location.reload(); }

  let enter = async () => {};
  const ready = new Promise(resolve => {
    if (!sb) return resolve(null);
    let done = false;
    enter = async () => {
      await domReady;
      if (done) return;
      try {
        const { data, error } = await sb.auth.getSession();
        if (error && isOffline(error)) return cantConnect(enter);
        member = data?.session ? await whoami() : null;
      } catch (e) {
        if (e.code === 'offline') return cantConnect(enter);
        return showJoin(e.code === 'setup' ? SETUP_MSG : 'Could not open Equiption: ' + e.message);
      }
      if (!member) return showJoin();
      if (done) return;
      done = true; if (dlg?.open) dlg.close();
      addAccount(member); resolve(db);
    };
    enter();
  });

  /* ---------- account: my check-outs, photo, username, sign out ---------- */
  const ICON = {
    photo: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="6" width="18" height="14" rx="3"/><circle cx="12" cy="13" r="3.5"/><path d="M8 6l1.5-2h5L16 6"/></svg>',
    user: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/></svg>',
    log: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4V3h6v1M9 10h6M9 14h6M9 18h3"/></svg>',
    out: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3M10 17l-5-5 5-5M5 12h11"/></svg>'
  };
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const me = { id: '', email: '', username: '', photo: '', role: '', people: [] };
  const shownName = () => me.username;
  const initials = () => (shownName().match(/[\p{L}\p{N}]+/gu) || ['?']).slice(0, 2).map(w => w[0].toUpperCase()).join('');
  const avatar = (cls = '') => `<span class="av ${cls}">${me.photo ? `<img src="${esc(me.photo)}" alt="">` : esc(initials())}</span>`;
  function note(t) {
    const el = document.getElementById('toast'); if (!el) return;
    el.textContent = t; el.hidden = false; clearTimeout(note.t); note.t = setTimeout(() => el.hidden = true, 3500);
  }
  async function loadTeam() {
    const { data } = await sb.from('people').select('id,username');
    if (data) me.people = data.map(r => ({ id: r.id, name: r.username }));
  }
  async function saveProfile(patch) {
    const { data, error } = await sb.from('people').update(patch).eq('id', me.id).select('id');
    if (error) throw new Error(error.code === '23505' ? 'Someone on the team already uses that username. Pick another.' : say(error));
    if (!data?.length) throw new Error('Not saved: your account is no longer on the team. Reload the app.');
    if ('username' in patch) { me.username = patch.username; const p = me.people.find(p => p.id === me.id); if (p) p.name = patch.username; }
    if ('photo' in patch) me.photo = patch.photo || '';
    paintAccount();
  }
  function paintAccount() {
    const b = document.getElementById('acct-btn'); if (!b) return;
    b.innerHTML = `${avatar()}<span class="nm">${esc(shownName())}</span><span class="chev" aria-hidden="true">▾</span>`;
    b.setAttribute('aria-label', 'Account: ' + shownName());
    const card = document.querySelector('#acct-menu .acct-card');
    if (card) card.innerHTML = `${avatar('lg')}<span style="min-width:0"><b>${esc(shownName())}</b><span class="sub">${me.role === 'viewer' ? 'View only' : 'Can edit'}</span></span>`;
  }
  // What this person has out right now, on both sides of the app.
  function paintSummary() {
    const s = window.myLogSummary?.(), el = document.querySelector('#acct-menu .acct-sum'); if (!s || !el) return;
    el.innerHTML = `<span><b>Production</b> ${esc(s.prod)}</span><span><b>Non-production</b> ${esc(s.np)}</span>`;
  }
  function addAccount(person) {
    const corner = document.getElementById('corner'); if (!corner || document.getElementById('acct-btn')) return;
    for (const k of ['id', 'email', 'username', 'photo', 'role']) me[k] = person[k] || '';
    const wrap = document.createElement('div'); wrap.className = 'acct';
    wrap.innerHTML = `<button type="button" class="acct-btn" id="acct-btn" aria-haspopup="menu" aria-expanded="false" aria-controls="acct-menu"></button>
      <div class="acct-menu" id="acct-menu" role="menu" hidden>
        <div class="acct-card"></div>
        <div class="acct-sum"></div>
        <button type="button" role="menuitem" data-a="log">${ICON.log}My check-outs</button>
        <button type="button" role="menuitem" data-a="photo">${ICON.photo}Change photo</button>
        <button type="button" role="menuitem" data-a="name">${ICON.user}Change username</button>
        <button type="button" role="menuitem" data-a="out" class="danger">${ICON.out}Sign out</button>
      </div>`;
    corner.append(wrap);
    const btn = wrap.querySelector('#acct-btn'), menu = wrap.querySelector('#acct-menu');
    const items = () => [...menu.querySelectorAll('[role=menuitem]')];
    const open = v => { if (v) paintSummary(); menu.hidden = !v; btn.setAttribute('aria-expanded', String(v)); if (v) items()[0].focus(); };
    btn.onclick = () => open(menu.hidden);
    document.addEventListener('click', e => { if (!menu.hidden && !wrap.contains(e.target)) open(false); });
    wrap.addEventListener('keydown', e => {
      if (e.key === 'Escape' && !menu.hidden) { open(false); btn.focus(); }
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !menu.hidden) {
        e.preventDefault(); const l = items(), i = l.indexOf(document.activeElement);
        l[(i + (e.key === 'ArrowDown' ? 1 : -1) + l.length) % l.length].focus();
      }
    });
    menu.addEventListener('click', e => {
      const a = e.target.closest('[data-a]')?.dataset.a; if (!a) return; open(false);
      if (a === 'log') window.showMyLog?.(); else if (a === 'photo') changePhoto(); else if (a === 'name') changeName(); else signOut();
    });
    paintAccount();
    loadTeam().catch(() => {});
  }
  function dialogFor(html) {
    const d = document.createElement('dialog'); d.innerHTML = html;
    document.body.append(d); d.addEventListener('close', () => d.remove());
    d.querySelectorAll('.x').forEach(x => x.onclick = () => d.close());
    d.showModal(); return d;
  }
  function changeName() {
    const d = dialogFor(`<form><h3>Change your username</h3>
      <p class="sub">This is the name your team sees. Use it to open your account on another device.</p>
      <label>Username<input id="un" maxlength="40" required autocomplete="nickname" value="${esc(shownName())}"></label>
      <p class="msg" role="status"></p>
      <div class="dfoot"><button type="button" class="x">Cancel</button><button class="pri">Save</button></div></form>`);
    const inp = d.querySelector('#un'); inp.select();
    d.querySelector('form').addEventListener('submit', async e => {
      e.preventDefault(); const v = inp.value.trim().replace(/\s+/g, ' '); if (!v) return;
      try { await saveProfile({ username: v }); d.close(); note('Username saved'); }
      catch (err) { d.querySelector('.msg').textContent = err.message; }
    });
  }
  function changePhoto() {
    const d = dialogFor(`<form><h3>Change your photo</h3>
      <div id="ph-pick" class="ph-prev"><span>${avatar('lg')}</span><span class="sub">Pick a picture from your phone or computer, then drag and zoom to frame it.</span></div>
      <div id="ph-crop" class="crop-wrap" hidden>
        <div class="crop" id="ph-stage" tabindex="0" aria-label="Photo framing: drag or use arrow keys to move, scroll or pinch to zoom"><img id="ph-img" alt="" draggable="false"></div>
        <label class="zoom">Zoom<input id="ph-zoom" type="range" min="1" max="4" step="0.01" value="1"></label>
        <p class="sub" style="margin:0">Drag to move. Use the slider, scroll or pinch to zoom.</p>
      </div>
      <label class="filebtn"><input id="ph-file" type="file" accept="image/*"><span id="ph-file-l">Choose picture</span></label>
      <p class="msg" role="status"></p>
      <div class="dfoot">${me.photo ? '<button type="button" class="left ghost" id="ph-rm">Remove photo</button>' : ''}<button type="button" class="x">Cancel</button><button class="pri">Save photo</button></div></form>`);
    const msg = d.querySelector('.msg'), stage = d.querySelector('#ph-stage'), img = d.querySelector('#ph-img'), zoom = d.querySelector('#ph-zoom');
    let src = null, base = 1, z = 1, x = 0, y = 0, url = null;
    const size = () => stage.clientWidth;
    const clamp = () => {
      const S = size(), w = img.naturalWidth * base * z, h = img.naturalHeight * base * z;
      x = Math.min(0, Math.max(S - w, x)); y = Math.min(0, Math.max(S - h, y));
    };
    const paint = () => { clamp(); img.style.transform = `translate(${x}px,${y}px) scale(${base * z})`; };
    const setZoom = (nz, cx = size() / 2, cy = size() / 2) => {
      nz = Math.min(4, Math.max(1, nz));
      const k = nz / z; x = cx - (cx - x) * k; y = cy - (cy - y) * k; z = nz; zoom.value = z; paint();
    };
    d.querySelector('#ph-file').addEventListener('change', e => {
      const f = e.target.files[0]; if (!f) return; msg.textContent = '';
      if (url) URL.revokeObjectURL(url);
      url = URL.createObjectURL(f);
      const probe = new Image();
      probe.onload = () => {
        src = probe; img.src = url;
        d.querySelector('#ph-pick').hidden = true; d.querySelector('#ph-crop').hidden = false;
        d.querySelector('#ph-file-l').textContent = 'Choose a different picture';
        requestAnimationFrame(() => {
          const S = size(); base = Math.max(S / probe.naturalWidth, S / probe.naturalHeight); z = 1; zoom.value = 1;
          x = (S - probe.naturalWidth * base) / 2; y = (S - probe.naturalHeight * base) / 2; paint();
        });
      };
      probe.onerror = () => { msg.textContent = 'That file is not a picture this browser can open.'; };
      probe.src = url;
    });
    zoom.addEventListener('input', () => setZoom(+zoom.value));
    stage.addEventListener('wheel', e => {
      if (!src) return; e.preventDefault();
      const r = stage.getBoundingClientRect(); setZoom(z * (e.deltaY < 0 ? 1.08 : 1 / 1.08), e.clientX - r.left, e.clientY - r.top);
    }, { passive: false });
    const pts = new Map(); let pinch = 0;
    stage.addEventListener('pointerdown', e => { if (!src) return; stage.setPointerCapture(e.pointerId); pts.set(e.pointerId, { x: e.clientX, y: e.clientY }); });
    stage.addEventListener('pointermove', e => {
      if (!pts.has(e.pointerId)) return;
      const prev = pts.get(e.pointerId), cur = { x: e.clientX, y: e.clientY }; pts.set(e.pointerId, cur);
      if (pts.size === 1) { x += cur.x - prev.x; y += cur.y - prev.y; paint(); }
      else if (pts.size === 2) {
        const [a, b] = [...pts.values()], dist = Math.hypot(a.x - b.x, a.y - b.y), r = stage.getBoundingClientRect();
        if (pinch) setZoom(z * dist / pinch, (a.x + b.x) / 2 - r.left, (a.y + b.y) / 2 - r.top);
        pinch = dist;
      }
    });
    const up = e => { pts.delete(e.pointerId); if (pts.size < 2) pinch = 0; };
    stage.addEventListener('pointerup', up); stage.addEventListener('pointercancel', up);
    stage.addEventListener('keydown', e => {
      const m = { ArrowLeft: [8, 0], ArrowRight: [-8, 0], ArrowUp: [0, 8], ArrowDown: [0, -8] }[e.key];
      if (m && src) { e.preventDefault(); x += m[0]; y += m[1]; paint(); }
    });
    const crop = () => {
      const n = 256, c = document.createElement('canvas'); c.width = c.height = n;
      const k = base * z, S = size();
      c.getContext('2d').drawImage(src, -x / k, -y / k, S / k, S / k, 0, 0, n, n);
      return c.toDataURL('image/jpeg', 0.85);
    };
    d.addEventListener('close', () => { if (url) URL.revokeObjectURL(url); });
    d.querySelector('#ph-rm')?.addEventListener('click', async () => {
      try { await saveProfile({ photo: null }); d.close(); note('Photo removed'); } catch (err) { msg.textContent = err.message; }
    });
    d.querySelector('form').addEventListener('submit', async e => {
      e.preventDefault(); if (!src) { msg.textContent = 'Choose a picture first.'; return; }
      try { await saveProfile({ photo: crop() }); d.close(); note('Photo saved'); } catch (err) { msg.textContent = err.message; }
    });
  }
  /* ---------- downloads: share sheet on phones, normal download elsewhere ---------- */
  const downloads = {
    async save({ filename, data }) {
      const blob = data instanceof Blob ? data : new Blob([data]);
      const touch = matchMedia('(pointer:coarse)').matches;
      if (touch && navigator.canShare) {
        const file = new File([blob], filename, { type: blob.type || 'application/octet-stream' });
        if (navigator.canShare({ files: [file] })) {
          try { await navigator.share({ files: [file], title: filename }); return { status: 'delivered' }; }
          catch (e) { if (e.name === 'AbortError') { const x = new Error('cancelled'); x.code = 'declined'; throw x; } }
        }
      }
      const url = URL.createObjectURL(blob), a = document.createElement('a');
      a.href = url; a.download = filename; document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      return { status: 'saved' };
    }
  };

  /* ---------- printing: the browser's own print dialog ---------- */
  const desktop = { window: { print: () => new Promise(r => { window.print(); setTimeout(r, 300); }) } };

  window.platform = {
    configured,
    me: () => ({ id: me.id, name: shownName(), email: me.email, people: me.people, team: me.people.map(p => p.name) }),
    async use(name) {
      if (name === 'db') return ready;
      if (name === 'downloads') return downloads;
      if (name === 'desktop') return desktop;
      return null;
    }
  };

  /* ---------- install button ---------- */
  let promptEvt = null;
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault(); promptEvt = e;
    const b = document.getElementById('install'); if (!b) return;
    b.textContent = 'Install app'; b.hidden = false;
    b.onclick = async () => { promptEvt.prompt(); const r = await promptEvt.userChoice; if (r.outcome === 'accepted') b.hidden = true; promptEvt = null; };
  });
  window.addEventListener('appinstalled', () => { const b = document.getElementById('install'); if (b) b.hidden = true; });
  document.addEventListener('DOMContentLoaded', () => {
    const b = document.getElementById('install');
    if (b && ios && !standalone) {
      b.textContent = 'Install app'; b.hidden = false;
      b.onclick = () => {
        const d = document.createElement('dialog');
        d.innerHTML = `<form method="dialog"><h3>Install on iPhone or iPad</h3>
          <p>1. Open this page in <b>Safari</b>.<br>2. Tap the <b>Share</b> button.<br>3. Choose <b>Add to Home Screen</b>, then <b>Add</b>.</p>
          <div class="dfoot"><button class="pri">Got it</button></div></form>`;
        document.body.append(d); d.addEventListener('close', () => d.remove()); d.showModal();
      };
    }
    if (!configured) {
      const n = document.getElementById('note');
      if (n) { n.textContent = 'Equiption is not connected to a database yet. Fill in config.js (see README).'; n.hidden = false; }
    }
  });

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
  }
})();
