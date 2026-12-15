/* Equiption: the platform layer.
   The app asks window.platform.use('db' | 'downloads' | 'desktop') for its services.
   Here they are backed by Supabase (shared data and sign-in) and the browser itself
   (downloads, printing, installing). */
(() => {
  const cfg = window.GEAR_CONFIG || {};
  const configured = !!(cfg.supabaseUrl && cfg.supabaseAnonKey && window.supabase);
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
  const fail = e => {
    const err = new Error(e?.message || 'error');
    err.code = e?.code === '42501' || /row-level security|permission/i.test(e?.message || '') ? 'forbidden' : (e?.code || 'error');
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

  /* ---------- sign-in: email + 6-digit code (also accepts the emailed link) ---------- */
  let dlg = null;
  function authDialog() {
    if (dlg) return dlg;
    dlg = document.createElement('dialog');
    dlg.id = 'dlg-auth';
    dlg.innerHTML = `<form id="f-auth">
      <h3 id="a-title">Sign in to Equiption</h3>
      <p class="sub" id="a-lede">You only need to sign in once on each device.</p>
      <label>Email<input id="a-email" type="email" autocomplete="username" required placeholder="you@company.com"></label>
      <label>Password<input id="a-pass" type="password" autocomplete="current-password" required minlength="8"></label>
      <label id="a-pass2-l" hidden>Type the password again<input id="a-pass2" type="password" autocomplete="new-password" minlength="8"></label>
      <p class="msg" id="a-msg" role="status"></p>
      <p class="sub" id="a-forgot">Forgot your password? Ask the person who runs Equiption to reset it.</p>
      <div class="dfoot"><button type="button" id="a-switch">Create account</button><button class="pri" id="a-go">Sign in</button></div>
    </form>`;
    document.body.append(dlg);
    dlg.addEventListener('cancel', e => e.preventDefault());
    const $ = s => dlg.querySelector(s);
    let mode = 'signin';
    const setMode = m => {
      mode = m; const up = m === 'signup';
      $('#a-msg').textContent = '';
      $('#a-title').textContent = up ? 'Create your Equiption account' : 'Sign in to Equiption';
      $('#a-lede').textContent = up ? 'Use your work email and choose a password (at least 8 characters). You\'ll get one email to confirm it\'s you.'
        : 'You only need to sign in once on each device.';
      $('#a-pass2-l').hidden = !up; $('#a-pass2').required = up; $('#a-forgot').hidden = up;
      $('#a-pass').autocomplete = up ? 'new-password' : 'current-password';
      $('#a-go').textContent = up ? 'Create account' : 'Sign in';
      $('#a-switch').textContent = up ? 'I already have an account' : 'Create account';
      $('#a-email').focus();
    };
    $('#a-switch').onclick = () => setMode(mode === 'signin' ? 'signup' : 'signin');
    $('#f-auth').addEventListener('submit', async e => {
      e.preventDefault(); const go = $('#a-go'); go.disabled = true; $('#a-msg').textContent = '';
      const email = $('#a-email').value.trim(), password = $('#a-pass').value;
      try {
        if (mode === 'signup') {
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
        $('#a-msg').textContent = /rate|too many/i.test(m) ? 'Too many tries. Wait a minute and try again.'
          : /not confirmed/i.test(m) ? 'Confirm your email first: click the link we sent you, then sign in.'
          : /already registered|already exists/i.test(m) ? 'There is already an account with this email. Sign in instead.'
          : /signups? not allowed|disabled/i.test(m) ? 'New accounts are turned off. Ask the person who runs Equiption to create yours.'
          : /password/i.test(m) && mode === 'signup' ? 'Choose a longer or stronger password: ' + m
          : /invalid|credentials/i.test(m) ? 'That email and password don\'t match. Check them and try again.'
          : 'Could not ' + (mode === 'signup' ? 'create the account: ' : 'sign in: ') + m;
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
  async function signOut() { await sb.auth.signOut(); location.reload(); }

  const ready = new Promise(resolve => {
    if (!sb) return resolve(null);
    let done = false, chain = Promise.resolve();
    const handle = session => { chain = chain.then(() => check(session)); };
    const check = async session => {
      await domReady;
      if (done) return;
      if (!session) { const d = authDialog(); if (!d.open) d.showModal(); return; }
      try { member = await checkMember(session.user); } catch { member = null; }
      if (!member) return blocked(session.user.email || '');
      done = true; if (dlg?.open) dlg.close();
      addSignOut(session.user.email); resolve(db);
    };
    sb.auth.onAuthStateChange((ev, session) => { setTimeout(() => handle(session), 0); });
    sb.auth.getSession().then(({ data }) => handle(data.session));
  });

  function addSignOut(email) {
    const end = document.querySelector('.navend'); if (!end || document.getElementById('signout')) return;
    const b = document.createElement('button');
    b.id = 'signout'; b.type = 'button'; b.textContent = 'Sign out'; b.title = 'Signed in as ' + email;
    b.onclick = signOut;
    const p = document.createElement('button');
    p.id = 'chpass'; p.type = 'button'; p.textContent = 'Password'; p.title = 'Change your password';
    p.onclick = changePassword; end.append(p, b);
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
      if (error) { msg.textContent = 'Could not change it: ' + error.message; return; }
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
