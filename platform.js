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
  async function signOut() {
    // Stop this device's reminders first, so they don't keep coming for someone who left.
    try { const sub = await pushSub(); if (sub) { await sb.rpc('remove_push', { p_endpoint: sub.endpoint }); await sub.unsubscribe(); } } catch { /* sign out anyway */ }
    await sb.auth.signOut(); location.reload();
  }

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
    bell: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4zM10 21h4"/></svg>',
    box: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="5" rx="1.5"/><path d="M5 9v11h14V9M12 12v5M9.5 14.5L12 17l2.5-2.5"/></svg>',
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
        <button type="button" role="menuitem" data-a="bell">${ICON.bell}Overdue reminders</button>
        <button type="button" role="menuitem" data-a="backup">${ICON.box}Backups</button>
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
      if (a === 'log') window.showMyLog?.(); else if (a === 'bell') reminders(); else if (a === 'backup') backups(); else if (a === 'photo') changePhoto(); else if (a === 'name') changeName(); else signOut();
    });
    paintAccount();
    loadTeam().catch(() => {});
    // Browsers change a device's push address now and then: keep the saved one current.
    pushSub().then(sub => sub && savePush(sub)).catch(() => {});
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
  /* ---------- extras that need supabase/photos-backups-reminders.sql ---------- */
  const EXTRA_MSG = 'This needs a one-time setup step in Supabase first. It\'s in the README under "Photos, backups and reminders".';
  const MISSING = ['PGRST205', 'PGRST202', '42P01', '42883'];
  async function ask(request) {
    const { data, error } = await request;
    if (!error) return data;
    if (MISSING.includes(error.code) || /schema cache|does not exist/i.test(error.message || '')) throw Object.assign(new Error(EXTRA_MSG), { code: 'setup' });
    const f = fail(error); if (f.code === 'forbidden') f.message = 'You have view-only access.'; throw f;
  }

  /* item photos: small ones are kept on the device, so each is downloaded only once */
  const small = new Map(), key = (id, v) => id + '/' + v;
  const shelf = () => window.caches ? caches.open('equiption-photos').catch(() => null) : Promise.resolve(null);
  const keep = async (id, v, src) => { small.set(key(id, v), src); (await shelf())?.put('photo/' + key(id, v), new Response(src)).catch(() => {}); };
  const photos = {
    get: (id, v) => small.get(key(id, v)),
    async load(list) {
      const c = await shelf(), want = [];
      await Promise.all(list.map(async ([id, v]) => {
        if (small.has(key(id, v))) return;
        const hit = await c?.match('photo/' + key(id, v)); if (hit) small.set(key(id, v), await hit.text()); else want.push([id, v]);
      }));
      for (let i = 0; i < want.length; i += 50) {
        const part = new Map(want.slice(i, i + 50));
        for (const r of await ask(sb.from('photos').select('item_id,thumb').in('item_id', [...part.keys()]))) await keep(r.item_id, part.get(r.item_id), r.thumb);
      }
    },
    async full(id) { return (await ask(sb.from('photos').select('image').eq('item_id', id)))[0]?.image; },
    async put(id, v, thumb, image) { await ask(sb.from('photos').upsert({ item_id: id, v, thumb, image, updated_at: new Date().toISOString() })); await keep(id, v, thumb); },
    async remove(id) { await ask(sb.from('photos').delete().eq('item_id', id)); }
  };

  /* backups */
  const when = t => new Date(t).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  const many = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  async function everyRow(table, cols, order, step) {
    const out = [];
    for (;;) {
      let q = sb.from(table).select(cols); for (const o of order) q = q.order(o);
      const rows = await ask(q.range(out.length, out.length + step - 1)); out.push(...rows);
      if (rows.length < step) return out;
    }
  }
  function backups() {
    const d = dialogFor(`<form class="bk"><h3>Backups</h3>
      <p class="sub" id="bk-top" style="margin:0">Checking…</p>
      <div id="bk-body" class="bk-body" hidden>
        <label>Backup<select id="bk-pick"></select></label>
        <p id="bk-what" style="margin:0"></p>
        <div class="row"><button type="button" class="pri" id="bk-back">Bring back deleted</button><button type="button" id="bk-all">Restore everything</button></div>
      </div>
      <div class="bk-file"><b>Your own copy</b><p class="sub" style="margin:0">Download a file with everything, photos included, and keep it outside Supabase. Once a month is a good habit.</p>
        <div class="row"><button type="button" id="bk-dl">Download a copy</button><label class="filebtn"><input type="file" id="bk-file" accept=".json,application/json"><span>Restore from a file</span></label></div></div>
      <p class="msg" role="status"></p>
      <div class="dfoot"><button type="button" class="x">Close</button></div></form>`);
    const $ = s => d.querySelector(s), msg = t => { $('.msg').textContent = t; };
    let list = [], sure = false;
    const cur = () => list.find(b => String(b.id) === $('#bk-pick').value);
    const paint = () => {
      const b = cur(); sure = false; $('#bk-all').textContent = 'Restore everything'; if (!b) return;
      const same = !b.deleted && !b.changed && !b.added;
      $('#bk-what').textContent = same ? 'Nothing has changed since this backup.'
        : 'Since then: ' + [b.deleted && many(b.deleted, 'record') + ' deleted', b.changed && b.changed + ' changed', b.added && b.added + ' added'].filter(Boolean).join(', ') + '.';
      $('#bk-back').disabled = !b.deleted; $('#bk-all').disabled = same;
    };
    const load = async () => {
      try {
        list = await ask(sb.rpc('list_backups')); const last = list.find(b => b.kind === 'nightly');
        $('#bk-top').textContent = last ? `A copy is saved every night and kept for 30 days. Last one: ${when(last.taken_at)}.` : 'No backup yet. The first one is saved tonight.';
        $('#bk-pick').innerHTML = list.map(b => `<option value="${esc(b.id)}">${esc(when(b.taken_at))}${b.kind === 'nightly' ? '' : ' (before a restore)'} · ${esc(many(b.records, 'record'))}</option>`).join('');
        $('#bk-body').hidden = !list.length; paint();
      } catch (e) { $('#bk-top').textContent = e.code === 'setup' ? 'Nightly backups are not set up yet. ' + e.message : e.message; }
    };
    const busy = async (btn, fn) => { btn.disabled = true; msg('Working…'); try { await fn(); } catch (e) { msg(e.message); } finally { btn.disabled = false; } };
    const refresh = async () => { await Promise.all(COLLECTIONS.map(loadAll)); await load(); };
    const restore = all => busy($(all ? '#bk-all' : '#bk-back'), async () => {
      const r = await ask(sb.rpc('restore_backup', { p_id: cur().id, p_all: all }));
      if (r.status !== 'ok') { await load(); return msg('That backup is no longer available. Pick another.'); }
      await refresh();
      msg(all ? 'Everything is back to how it was. To undo this, restore the newest "before a restore" copy.' : `Brought back ${many(r.back, 'record')}.`);
    }).then(paint);
    $('#bk-pick').onchange = () => { msg(''); paint(); };
    $('#bk-back').onclick = () => restore(false);
    $('#bk-all').onclick = () => {
      if (!sure) { sure = true; const b = cur(); $('#bk-all').textContent = 'Yes, restore everything';
        return msg(`This puts all gear, check-outs and lists back to ${when(b.taken_at)} for the whole team. Changes made since then are undone.`); }
      restore(true);
    };
    $('#bk-dl').onclick = e => busy(e.currentTarget, async () => {
      const docs = await everyRow('docs', 'collection,id,data', ['collection', 'id'], 1000); let ph = [], no = '';
      try { ph = await everyRow('photos', 'item_id,v,thumb,image', ['item_id'], 20); } catch (err) { if (err.code !== 'setup') throw err; no = ' Photos are not set up yet, so none are in it.'; }
      const day = new Date(), name = `equiption-backup-${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}.json`;
      try { await downloads.save({ filename: name, data: new Blob([JSON.stringify({ app: 'Equiption', version: 1, savedAt: day.toISOString(), docs, photos: ph })], { type: 'application/json' }) }); }
      catch (err) { if (err.code === 'declined') return msg('Download cancelled.'); throw err; }
      msg(`Saved ${name} with ${many(docs.length, 'record')} and ${many(ph.length, 'photo')}.${no}`);
    });
    $('#bk-file').addEventListener('change', async e => {
      const f = e.target.files[0]; e.target.value = ''; if (!f) return; msg('Reading the file…');
      try {
        let b; try { b = JSON.parse(await f.text()); } catch { b = null; }
        const okRow = r => r && COLLECTIONS.includes(r.collection) && typeof r.id === 'string' && isObj(r.data);
        if (b?.app !== 'Equiption' || !Array.isArray(b.docs) || !b.docs.every(okRow)) return msg('That file is not an Equiption backup.');
        const have = new Set((await everyRow('docs', 'collection,id', ['collection', 'id'], 1000)).map(r => r.collection + '/' + r.id));
        const rows = b.docs.filter(r => !have.has(r.collection + '/' + r.id)).map(({ collection, id, data }) => ({ collection, id, data }));
        for (let i = 0; i < rows.length; i += 200) await ask(sb.from('docs').upsert(rows.slice(i, i + 200), { onConflict: 'collection,id', ignoreDuplicates: true }));
        const ph = (Array.isArray(b.photos) ? b.photos : []).filter(r => r?.item_id && r.thumb && r.image);
        for (let i = 0; i < ph.length; i += 10) await ask(sb.from('photos').upsert(ph.slice(i, i + 10).map(({ item_id, v, thumb, image }) => ({ item_id, v, thumb, image })), { onConflict: 'item_id', ignoreDuplicates: true }));
        await refresh();
        msg(rows.length ? `Brought back ${many(rows.length, 'missing record')}. Existing records were left alone.` : 'Everything in that file is already here.');
      } catch (err) { msg(err.message); }
    });
    load();
  }

  /* overdue reminders: notifications on this device */
  const canPush = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const worker = () => Promise.race([navigator.serviceWorker.ready, new Promise((_, no) => setTimeout(() => no(new Error('The app is still loading. Reload it and try again.')), 8000))]);
  async function pushSub() { if (!canPush() || !(await navigator.serviceWorker.getRegistration())) return null; return (await worker()).pushManager.getSubscription(); }
  const savePush = sub => { const k = sub.toJSON().keys; return ask(sb.rpc('save_push', { p_endpoint: sub.endpoint, p_p256dh: k.p256dh, p_auth: k.auth })); };
  async function sender() {
    const { data, error } = await sb.functions.invoke(cfg.reminderFunction || 'remind', { method: 'POST', body: {} });
    if (error) {
      if (error.name === 'FunctionsFetchError' && !navigator.onLine) throw new Error(OFFLINE_MSG);
      throw new Error([404, 401].includes(error.context?.status) || error.name === 'FunctionsFetchError' ? EXTRA_MSG : 'The reminder sender had a problem. Try again in a minute.');
    }
    return data.key;
  }
  function reminders() {
    const d = dialogFor(`<form><h3>Overdue reminders</h3>
      <p style="margin:0">Get a notification on this device when something in your name is overdue, then once a day until it's back. That includes drives you sent out.</p>
      <p id="rm-state" class="sub" style="margin:0">Checking…</p>
      <p class="msg" role="status"></p>
      <div class="dfoot"><button type="button" class="x">Close</button><button type="button" id="rm-test" hidden>Send a test</button><button type="button" id="rm-go" hidden></button></div></form>`);
    const $ = s => d.querySelector(s), go = $('#rm-go'), test = $('#rm-test'), msg = t => { $('.msg').textContent = t; };
    let on = false;
    const paint = async () => {
      if (!canPush()) {
        $('#rm-state').textContent = ios && !standalone ? 'On iPhone and iPad, add Equiption to your Home Screen first (Share, then Add to Home Screen). Then open it from there and turn this on.' : "This browser can't show notifications. Try Chrome, Edge or Safari.";
        return;
      }
      on = Notification.permission === 'granted' && !!(await pushSub().catch(() => null));
      $('#rm-state').textContent = on ? 'Reminders are on for this device.' : Notification.permission === 'denied' ? 'Notifications are blocked for Equiption. Allow them in your browser or phone settings, then come back.' : 'Reminders are off on this device.';
      go.hidden = false; go.className = on ? '' : 'pri'; go.textContent = on ? 'Turn off' : 'Turn on'; test.hidden = !on;
    };
    const run = async (btn, fn) => { btn.disabled = true; msg(''); try { await fn(); } catch (e) { msg(e.message); } finally { btn.disabled = false; await paint(); } };
    const sendTest = async () => { await ask(sb.rpc('test_push', { p_endpoint: (await pushSub()).endpoint })); await sender(); };
    go.onclick = () => run(go, async () => {
      if (on) { const sub = await pushSub(); await ask(sb.rpc('remove_push', { p_endpoint: sub.endpoint })); await sub.unsubscribe(); return; }
      // Asking must come first: phones only allow it straight after a tap.
      if (await Notification.requestPermission() !== 'granted') return msg('Notifications were not allowed, so reminders stay off.');
      msg('Turning on…');
      const k = Uint8Array.from(atob((await sender()).replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
      const pm = (await worker()).pushManager; await (await pm.getSubscription())?.unsubscribe();
      const sub = await pm.subscribe({ userVisibleOnly: true, applicationServerKey: k });
      try { await savePush(sub); } catch (e) { await sub.unsubscribe(); throw e; }
      await sendTest(); msg('Done. A test notification is on its way.');
    });
    test.onclick = () => run(test, async () => { await sendTest(); msg('Sent. It should arrive in a few seconds.'); });
    paint();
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
    configured, photos, newId: rid,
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
