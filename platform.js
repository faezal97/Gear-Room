/* Equiption: the platform layer.
   The app asks window.platform.use('db' | 'downloads' | 'desktop') for its services.
   Here they are backed by Supabase (shared data and sign-in) and the browser itself
   (downloads, printing, installing). */
(() => {
  const cfg = window.GEAR_CONFIG || {};
  const configured = !!(cfg.supabaseUrl && cfg.supabaseAnonKey && window.supabase);
  // Emailed links come back with their details after the "#". Read them before supabase-js clears them.
  const link = new URLSearchParams(location.hash.slice(1));
  let recovery = link.get('type') === 'recovery' && link.has('access_token');
  const linkFailed = link.has('error_code') || link.has('error');
  if (linkFailed) history.replaceState(null, '', location.pathname + location.search);
  const sb = configured ? window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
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

  /* ---------- sign-in: email + password, create account, forgot password ---------- */
  let dlg = null;
  function authDialog() {
    if (dlg) return dlg;
    dlg = document.createElement('dialog');
    dlg.id = 'dlg-auth';
    dlg.innerHTML = `<form id="f-auth">
      <h3 id="a-title">Sign in to Equiption</h3>
      <p class="sub" id="a-lede">You only need to sign in once on each device.</p>
      <label>Email<input id="a-email" type="email" autocomplete="username" required placeholder="you@company.com"></label>
      <label id="a-pass-l">Password<input id="a-pass" type="password" autocomplete="current-password" required minlength="8"></label>
      <label id="a-pass2-l" hidden>Type the password again<input id="a-pass2" type="password" autocomplete="new-password" minlength="8"></label>
      <p class="msg" id="a-msg" role="status"></p>
      <button type="button" class="linkbtn" id="a-forgot">Forgot password?</button>
      <div class="dfoot"><button type="button" id="a-switch">Create account</button><button class="pri" id="a-go">Sign in</button></div>
    </form>`;
    document.body.append(dlg);
    dlg.addEventListener('cancel', e => e.preventDefault());
    const $ = s => dlg.querySelector(s);
    let mode = 'signin';
    const TEXT = {
      signin: ['Sign in to Equiption', 'You only need to sign in once on each device.', 'Sign in', 'Create account'],
      signup: ['Create your Equiption account', 'Use your work email and choose a password (at least 8 characters). You\'ll get one email to confirm it\'s you.', 'Create account', 'I already have an account'],
      forgot: ['Reset your password', 'Enter your email and we\'ll send you a link to choose a new password.', 'Send reset link', 'Back to sign in']
    };
    const setMode = m => {
      mode = m; const up = m === 'signup', forgot = m === 'forgot';
      $('#a-msg').textContent = '';
      [$('#a-title').textContent, $('#a-lede').textContent, $('#a-go').textContent, $('#a-switch').textContent] = TEXT[m];
      // Disabled as well as hidden, so the browser doesn't check a field nobody can see.
      $('#a-pass-l').hidden = $('#a-pass').disabled = forgot;
      $('#a-pass2-l').hidden = $('#a-pass2').disabled = !up; $('#a-pass2').required = up;
      $('#a-forgot').hidden = m !== 'signin';
      $('#a-pass').autocomplete = up ? 'new-password' : 'current-password';
      $('#a-email').focus();
    };
    $('#a-forgot').onclick = () => setMode('forgot');
    if (linkFailed) $('#a-msg').textContent = 'That email link has expired or was already used. To reset your password, tap "Forgot password?" for a new link.';
    $('#a-switch').onclick = () => setMode(mode === 'signin' ? 'signup' : 'signin');
    $('#f-auth').addEventListener('submit', async e => {
      e.preventDefault(); const go = $('#a-go'); go.disabled = true; $('#a-msg').textContent = '';
      const email = $('#a-email').value.trim(), password = $('#a-pass').value;
      try {
        if (mode === 'forgot') {
          const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname });
          if (error) throw error;
          // Same words whether or not the account exists, so nobody can use this to look up emails.
          $('#a-msg').textContent = `If ${email} has an account, a reset link is on its way. Open the newest email and tap the link. Check spam too.`;
        } else if (mode === 'signup') {
          if (password !== $('#a-pass2').value) { $('#a-msg').textContent = 'The two passwords are different.'; return; }
          const { data, error } = await sb.auth.signUp({ email, password, options: { emailRedirectTo: location.origin + location.pathname } });
          if (error) throw error;
          if (data.user && !data.session && (data.user.identities || []).length === 0) {
            setMode('signin'); $('#a-email').value = email;
            $('#a-msg').textContent = 'There is already an account with this email. Sign in instead.'; return;
          }
          if (!data.session) {
            setMode('signin'); $('#a-email').value = email;
            $('#a-msg').textContent = `Almost done: we sent an email to ${email}. Click the link in it, then come back here and sign in.`;
          }
        } else {
          const { error } = await sb.auth.signInWithPassword({ email, password });
          if (error) throw error;
        }
      } catch (err) {
        const m = err.message || '';
        $('#a-msg').textContent = isOffline(err) ? OFFLINE_MSG
          : /not authorized/i.test(m) ? 'Equiption can\'t send email to this address yet. Ask the person who runs Equiption for help.'
          : mode === 'forgot' && /rate limit/i.test(m) ? 'Too many emails were sent recently. Try again in an hour, or ask the person who runs Equiption to reset it.'
          : /rate|too many|security purposes/i.test(m) ? 'Too many tries. Wait a minute and try again.'
          : /not confirmed/i.test(m) ? 'Confirm your email first: click the link we sent you, then sign in.'
          : /already registered|already exists/i.test(m) ? 'There is already an account with this email. Sign in instead.'
          : /signups? not allowed|disabled/i.test(m) ? 'New accounts are turned off. Ask the person who runs Equiption to create yours.'
          : /password/i.test(m) && mode === 'signup' ? 'Choose a longer or stronger password: ' + m
          : /invalid|credentials/i.test(m) ? 'That email and password don\'t match. Check them and try again.'
          : 'Could not ' + (mode === 'signup' ? 'create the account: ' : mode === 'forgot' ? 'send the link: ' : 'sign in: ') + m;
      } finally { go.disabled = false; }
    });
    setTimeout(() => $('#a-email').focus(), 0);
    return dlg;
  }

  let member = null;
  const domReady = new Promise(r => document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', r, { once: true }) : r());
  async function checkMember(user) {
    // Row-level security only ever returns the signed-in person's own row.
    const { data, error } = await sb.from('members').select('email,role').limit(1).maybeSingle();
    if (error) throw fail(error);
    return data;
  }
  function blocked(email) {
    const d = authDialog();
    d.querySelector('#f-auth').innerHTML = `<h3>Not on the team list yet</h3>
      <p>You're signed in as <b>${email.replace(/</g, '&lt;')}</b>, but this email hasn't been added to Equiption.</p>
      <p class="sub">Ask the person who runs Equiption to add it, then reopen the app.</p>
      <div class="dfoot"><button type="button" class="pri" id="a-out">Sign out</button></div>`;
    d.querySelector('#a-out').onclick = signOut;
    if (!d.open) d.showModal();
  }
  function cantConnect(retry) {
    const d = authDialog();
    d.querySelector('#f-auth').innerHTML = `<h3>Can't reach the server</h3>
      <p>Equiption couldn't connect. Check your internet connection, or switch to Wi-Fi, then try again.</p>
      <p class="sub">If it only fails on mobile data, a VPN, ad blocker or your network may be blocking it.</p>
      <p class="msg" role="status"></p>
      <div class="dfoot"><button type="button" class="pri" id="a-retry">Try again</button></div>`;
    const b = d.querySelector('#a-retry');
    b.onclick = () => { b.disabled = true; b.textContent = 'Trying…'; retry(); };
    if (!d.open) d.showModal();
  }
  window.addEventListener('online', () => document.getElementById('a-retry')?.click());
  // Shown after someone opens the emailed reset link. The link signs them in; this sets the new password.
  function newPassword(session, next) {
    const d = authDialog(); if (d.querySelector('#rp1')) return;
    d.querySelector('#f-auth').outerHTML = `<form id="f-reset"><h3>Choose a new password</h3>
      <p class="sub" id="rp-who"></p>
      <input type="email" autocomplete="username" hidden>
      <label>New password<input id="rp1" type="password" autocomplete="new-password" minlength="8" required></label>
      <label>Type it again<input id="rp2" type="password" autocomplete="new-password" minlength="8" required></label>
      <p class="msg" role="status"></p>
      <div class="dfoot"><button class="pri">Save password</button></div></form>`;
    const f = d.querySelector('#f-reset'), msg = f.querySelector('.msg'), go = f.querySelector('.pri');
    f.querySelector('#rp-who').textContent = 'For ' + (session.user.email || '') + '. Use at least 8 characters.';
    f.querySelector('[type=email]').value = session.user.email || '';
    f.addEventListener('submit', async e => {
      e.preventDefault(); msg.textContent = '';
      const a = f.querySelector('#rp1').value;
      if (a !== f.querySelector('#rp2').value) { msg.textContent = 'The two passwords are different.'; return; }
      go.disabled = true;
      const { error } = await sb.auth.updateUser({ password: a }).catch(error => ({ error }));
      go.disabled = false;
      if (error) {
        msg.textContent = isOffline(error) ? OFFLINE_MSG
          : /different from the old/i.test(error.message) ? 'That is already your password. Choose a different one.'
          : /session|expired|jwt/i.test(error.message) ? 'This reset link is no longer valid. Reload the page and ask for a new one.'
          : 'Could not save it: ' + error.message;
        return;
      }
      recovery = false; d.close(); d.remove(); dlg = null; note('Password changed'); next();
    });
    if (!d.open) d.showModal();
    f.querySelector('#rp1').focus();
  }
  async function signOut() { await sb.auth.signOut(); location.reload(); }

  const ready = new Promise(resolve => {
    if (!sb) return resolve(null);
    let done = false, chain = Promise.resolve();
    const handle = session => { chain = chain.then(() => check(session)); };
    const check = async session => {
      await domReady;
      if (done) return;
      if (!session) { const d = authDialog(); if (!d.open) d.showModal(); return; }
      if (recovery) return newPassword(session, () => handle(session));
      try { member = await checkMember(session.user); }
      catch (e) { if (e.code === 'offline') return cantConnect(() => handle(session)); member = null; }
      if (!member) return blocked(session.user.email || '');
      done = true; if (dlg?.open) dlg.close();
      addAccount(session.user.email); resolve(db);
    };
    sb.auth.onAuthStateChange((ev, session) => { setTimeout(() => handle(session), 0); });
    sb.auth.getSession().then(({ data }) => handle(data.session));
  });

  /* ---------- account: photo, username, password, sign out ---------- */
  const ICON = {
    photo: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="6" width="18" height="14" rx="3"/><circle cx="12" cy="13" r="3.5"/><path d="M8 6l1.5-2h5L16 6"/></svg>',
    user: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/></svg>',
    key: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M17 6l3 3M15 8l2 2"/></svg>',
    log: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4V3h6v1M9 10h6M9 14h6M9 18h3"/></svg>',
    out: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3M10 17l-5-5 5-5M5 12h11"/></svg>'
  };
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const me = { email: '', username: '', photo: '', team: [], missing: false };
  const shownName = () => me.username || me.email.split('@')[0];
  const initials = () => (shownName().match(/[\p{L}\p{N}]+/gu) || ['?']).slice(0, 2).map(w => w[0].toUpperCase()).join('');
  const avatar = (cls = '') => `<span class="av ${cls}">${me.photo ? `<img src="${esc(me.photo)}" alt="">` : esc(initials())}</span>`;
  function note(t) {
    const el = document.getElementById('toast'); if (!el) return;
    el.textContent = t; el.hidden = false; clearTimeout(note.t); note.t = setTimeout(() => el.hidden = true, 3500);
  }
  async function loadProfile() {
    const { data, error } = await sb.from('profiles').select('username,photo').eq('email', me.email).maybeSingle();
    if (error) { me.missing = !isOffline(error) && /profiles|schema cache|does not exist/i.test(error.message); return; }
    me.username = data?.username || ''; me.photo = data?.photo || '';
    const t = await sb.from('profiles').select('username');
    me.team = (t.data || []).map(r => r.username).filter(Boolean);
  }
  async function saveProfile(patch) {
    if (me.missing) throw new Error('Profiles are not set up yet. Ask the person who runs Equiption to run the profiles part of setup.sql.');
    const row = { email: me.email, username: me.username || null, photo: me.photo || null, ...patch };
    const { error } = await sb.from('profiles').upsert(row);
    if (error) throw new Error(/schema cache|does not exist/i.test(error.message) ? 'Profiles are not set up yet. Ask the person who runs Equiption to run the profiles part of setup.sql.' : say(error));
    Object.assign(me, { username: row.username || '', photo: row.photo || '' });
    paintAccount();
  }
  function paintAccount() {
    const b = document.getElementById('acct-btn'); if (!b) return;
    b.innerHTML = `${avatar()}<span class="nm">${esc(shownName())}</span><span class="chev" aria-hidden="true">▾</span>`;
    b.setAttribute('aria-label', 'Account: ' + shownName());
    const card = document.querySelector('#acct-menu .acct-card');
    if (card) card.innerHTML = `${avatar('lg')}<span style="min-width:0"><b>${esc(shownName())}</b><span class="sub">${esc(me.email)}</span></span>`;
  }
  function addAccount(email) {
    const corner = document.getElementById('corner'); if (!corner || document.getElementById('acct-btn')) return;
    me.email = (email || '').toLowerCase();
    const wrap = document.createElement('div'); wrap.className = 'acct';
    wrap.innerHTML = `<button type="button" class="acct-btn" id="acct-btn" aria-haspopup="menu" aria-expanded="false" aria-controls="acct-menu"></button>
      <div class="acct-menu" id="acct-menu" role="menu" hidden>
        <div class="acct-card"></div>
        <button type="button" role="menuitem" data-a="log">${ICON.log}My check-outs</button>
        <button type="button" role="menuitem" data-a="photo">${ICON.photo}Change photo</button>
        <button type="button" role="menuitem" data-a="name">${ICON.user}Change username</button>
        <button type="button" role="menuitem" data-a="pass">${ICON.key}Change password</button>
        <button type="button" role="menuitem" data-a="out" class="danger">${ICON.out}Sign out</button>
      </div>`;
    corner.append(wrap);
    const btn = wrap.querySelector('#acct-btn'), menu = wrap.querySelector('#acct-menu');
    const items = () => [...menu.querySelectorAll('[role=menuitem]')];
    const open = v => { menu.hidden = !v; btn.setAttribute('aria-expanded', String(v)); if (v) items()[0].focus(); };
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
      if (a === 'log') window.showMyLog?.(); else if (a === 'photo') changePhoto(); else if (a === 'name') changeName(); else if (a === 'pass') changePassword(); else signOut();
    });
    paintAccount();
    loadProfile().then(paintAccount).catch(() => {});
  }
  function dialogFor(html) {
    const d = document.createElement('dialog'); d.innerHTML = html;
    document.body.append(d); d.addEventListener('close', () => d.remove());
    d.querySelectorAll('.x').forEach(x => x.onclick = () => d.close());
    d.showModal(); return d;
  }
  function changeName() {
    const d = dialogFor(`<form><h3>Change your username</h3>
      <p class="sub">This is the name your team sees. Your sign-in email stays ${esc(me.email)}.</p>
      <label>Username<input id="un" maxlength="40" required autocomplete="nickname" value="${esc(me.username || shownName())}"></label>
      <p class="msg" role="status"></p>
      <div class="dfoot"><button type="button" class="x">Cancel</button><button class="pri">Save</button></div></form>`);
    const inp = d.querySelector('#un'); inp.select();
    d.querySelector('form').addEventListener('submit', async e => {
      e.preventDefault(); const v = inp.value.trim(); if (!v) return;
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
  function changePassword() {
    const d = document.createElement('dialog');
    d.innerHTML = `<form><h3>Change your password</h3>
      <label>New password<input id="np1" type="password" autocomplete="new-password" minlength="8" required></label>
      <label>Type it again<input id="np2" type="password" autocomplete="new-password" minlength="8" required></label>
      <p class="msg" role="status"></p>
      <div class="dfoot"><button type="button" class="x">Cancel</button><button class="pri">Save password</button></div></form>`;
    document.body.append(d); d.addEventListener('close', () => d.remove());
    d.querySelector('.x').onclick = () => d.close();
    const f = d.querySelector('form'), msg = d.querySelector('.msg');
    f.addEventListener('submit', async e => {
      e.preventDefault();
      const a = d.querySelector('#np1').value, b = d.querySelector('#np2').value;
      if (a !== b) { msg.textContent = 'The two passwords are different.'; return; }
      const { error } = await sb.auth.updateUser({ password: a });
      if (error) { msg.textContent = isOffline(error) ? OFFLINE_MSG : 'Could not change it: ' + error.message; return; }
      d.close(); const t = document.getElementById('toast');
      if (t) { t.textContent = 'Password changed'; t.hidden = false; setTimeout(() => t.hidden = true, 3000); }
    });
    d.showModal();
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
    me: () => ({ name: me.email ? shownName() : '', email: me.email, team: [...new Set([...me.team, me.email ? shownName() : ''].filter(Boolean))] }),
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
