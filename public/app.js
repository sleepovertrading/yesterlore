// Yesterlore front end. Plain JavaScript, no build step.
//
// Two rules shape this file, matching the server:
//   STORAGE     A recording is written to this phone before it is sent, and stays there until the server has it.
//               Typed words are kept on this phone as they are typed, until they are saved.
//   CONTINUITY  Everything can be downloaded as one backup file, and an organizer can always get back in.
(() => {
  const app = document.getElementById('app');
  const MAX_RECORD_SECONDS = 15 * 60;

  const state = {
    me: null,
    tab: 'today',
    today: null,
    stories: null,
    people: null,
    pushOn: false,     // reminders on for this device
    notice: '',
    rec: { phase: 'idle', seconds: 0, error: '' }, // idle | recording | saving | writing
    draft: null,       // unsaved text in the answer box
    editing: null,     // id of the story being edited
    waiting: 0,        // recordings on this phone that the server does not have yet
    backup: null,      // { done, total } while a backup is being gathered
    recovery: '',      // a recovery code just made, shown until the organizer says it is saved
    family: null,      // people, latest stories and books for the Family tab
    fview: { kind: 'home' }, // which Family screen: home | person | quotes | builder | book
    person: null,
    quotes: null,
    book: null,
    bookWork: null,    // progress while a story book is being written
  };

  /* ---------- small helpers ---------- */

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  async function api(path, opts = {}) {
    const init = { method: opts.method || 'GET', credentials: 'same-origin', headers: {} };
    if (opts.json !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(opts.json); }
    if (opts.raw !== undefined) { init.body = opts.raw; if (opts.type) init.headers['content-type'] = opts.type; }
    let res;
    try { res = await fetch(path, init); }
    catch (e) { const err = new Error('No connection right now.'); err.offline = true; throw err; }
    let data = {};
    try { data = await res.json(); } catch (e) {}
    if (!res.ok) { const err = new Error(data.error || 'Something went wrong. Please try again.'); err.status = res.status; throw err; }
    return data;
  }

  const niceDayYear = (day) => new Date(day + 'T12:00:00').toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' });
  const clock = (s) => Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  const hourLabel = (h) => new Date(2000, 0, 1, h).toLocaleTimeString(undefined, { hour: 'numeric' });
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  const canPush = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const tzNow = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (e) { return ''; } };

  function greeting() {
    const h = new Date().getHours();
    return h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
  }

  function flash(msg) {
    state.notice = msg;
    render();
    clearTimeout(flash.t);
    // Clear it in place: a full re-render here could wipe something the person is typing.
    flash.t = setTimeout(() => { state.notice = ''; const el = app.querySelector('.notice'); if (el) el.remove(); }, 5000);
  }

  /* ---------- kept on this phone: typed words ---------- */

  const drafts = {
    key: (promptId) => 'yl-draft-' + promptId,
    get(promptId) { try { return localStorage.getItem(this.key(promptId)); } catch (e) { return null; } },
    set(promptId, text) { try { localStorage.setItem(this.key(promptId), text); } catch (e) {} },
    clear(promptId) { try { localStorage.removeItem(this.key(promptId)); } catch (e) {} },
  };

  /* ---------- kept on this phone: recordings not yet on the server ---------- */

  const outbox = {
    mem: new Map(), // used when the browser will not give us a database (some private modes)
    dbp: null,
    open() {
      if (this.dbp) return this.dbp;
      this.dbp = new Promise((resolve) => {
        try {
          const req = indexedDB.open('yesterlore', 1);
          req.onupgradeneeded = () => req.result.createObjectStore('outbox', { keyPath: 'take' });
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => resolve(null);
          req.onblocked = () => resolve(null);
        } catch (e) { resolve(null); }
      });
      return this.dbp;
    },
    async run(mode, fn) {
      const db = await this.open();
      if (!db) return null;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction('outbox', mode);
          const req = fn(tx.objectStore('outbox'));
          tx.oncomplete = () => resolve(req ? req.result : true);
          tx.onerror = tx.onabort = () => resolve(null);
        } catch (e) { resolve(null); }
      });
    },
    async put(item) { this.mem.set(item.take, item); await this.run('readwrite', (s) => s.put(item)); },
    async del(take) { this.mem.delete(take); await this.run('readwrite', (s) => s.delete(take)); },
    async all() {
      const stored = (await this.run('readonly', (s) => s.getAll())) || [];
      const byTake = new Map(stored.map((i) => [i.take, i]));
      for (const [take, item] of this.mem) if (!byTake.has(take)) byTake.set(take, item);
      return [...byTake.values()].sort((a, b) => a.at - b.at);
    },
  };

  const newTake = () => (window.crypto && crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12)).toLowerCase();
  const busyTakes = new Set();

  async function countWaiting() {
    state.waiting = (await outbox.all()).filter((i) => !i.uploaded).length;
  }

  // Sends one recording: the audio first, then the request to write it out. Safe to call again for the
  // same take; the server stores each take once.
  async function sendTake(item, onPhase) {
    const q = `?prompt=${item.promptId}&take=${item.take}${item.forId ? '&for=' + item.forId : ''}`;
    let payload = null;
    if (!item.uploaded) {
      if (onPhase) onPhase('saving');
      payload = await api('/api/answer/audio' + q, { method: 'PUT', raw: item.blob, type: item.type });
      item.uploaded = true;
      await outbox.put(item);
    }
    if (onPhase) onPhase('writing');
    try {
      payload = await api('/api/answer/transcribe' + q, { method: 'POST', raw: await toBase64(item.blob), type: 'text/plain' });
      await outbox.del(item.take);
    } catch (err) {
      // The audio is safe on the server. Try the writing-out once more next time, then let it go.
      item.tries = (item.tries || 0) + 1;
      if (item.tries >= 2 || (err.status && err.status !== 502 && err.status !== 503 && err.status !== 429)) await outbox.del(item.take);
      else await outbox.put(item);
      err.audioSaved = true;
      err.payload = payload;
      throw err;
    }
    return payload;
  }

  let flushing = false;
  async function flushOutbox(announce) {
    if (flushing || !state.me) return;
    flushing = true;
    let sent = 0;
    try {
      for (const item of await outbox.all()) {
        if (busyTakes.has(item.take)) continue;
        const wasWaiting = !item.uploaded;
        try { await sendTake(item); if (wasWaiting) sent++; }
        catch (err) { if (err.audioSaved && wasWaiting) sent++; if (err.offline) break; }
      }
    } finally { flushing = false; }
    const before = state.waiting;
    await countWaiting();
    if (sent) { await loadToday(); state.stories = null; }
    if (sent && announce !== false) flash(sent === 1 ? 'Your waiting recording is saved.' : `${sent} waiting recordings are saved.`);
    else if (state.waiting !== before && state.tab === 'today') render();
  }

  // Words typed on an earlier day and never saved are still on this phone. Save them to the question they
  // were written for; the server files whatever was there before, so nothing is overwritten.
  async function flushDrafts() {
    const todayId = state.today && state.today.prompt ? state.today.prompt.id : 0;
    let keys = [];
    try { keys = Object.keys(localStorage).filter((k) => k.startsWith('yl-draft-')); } catch (e) { return; }
    let saved = 0;
    for (const k of keys) {
      const id = Number(k.slice(9));
      if (!id || id === todayId) continue;
      const text = (drafts.get(id) || '').trim();
      if (!text) { drafts.clear(id); continue; }
      try { await api('/api/answer?prompt=' + id, { method: 'PUT', json: { body: text } }); drafts.clear(id); saved++; }
      catch (err) { if (err.status === 404) drafts.clear(id); else if (err.offline) break; }
    }
    if (saved) { state.stories = null; flash('Words you typed on an earlier day were saved to My stories.'); }
  }

  /* ---------- start ---------- */

  async function start() {
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
    if (location.pathname === '/about') return renderAbout();
    if (location.pathname === '/owner') return renderOwner();
    if (location.pathname.startsWith('/start/')) return renderStart(location.pathname.slice(7));
    // The family link, /f/<code>: read the code, then take it out of the address bar.
    let linkCode = '';
    if (location.pathname.startsWith('/f/')) {
      try { linkCode = decodeURIComponent(location.pathname.slice(3)); } catch (e) { linkCode = ''; }
      history.replaceState(null, '', '/');
    }
    try {
      state.me = await api('/api/me');
    } catch (err) {
      if (err.status === 401) return renderSignedOut(linkCode);
      app.innerHTML = `<main class="page"><p class="loading">${esc(err.message)} <button class="link" onclick="location.reload()">Try again</button></p></main>`;
      return;
    }
    const tz = tzNow();
    if (tz && tz !== state.me.tz) { api('/api/me', { method: 'POST', json: { tz } }).catch(() => {}); state.me.tz = tz; }
    // Ask the browser not to clear this site's storage under pressure, so waiting recordings stay put.
    try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) {}
    await Promise.all([loadToday(), checkPush(), countWaiting()]);
    state.welcome = needsWelcome();
    render();
    flushOutbox();
    flushDrafts();
  }

  // Days in a row. Shown plainly, never as a scolding: a broken streak simply is not mentioned.
  const streakLine = () => {
    const st = state.today && state.today.streak;
    if (!st || state.forId) return '';
    // The dot on the app's icon means today's question is waiting; clear it once today is answered.
    if (st.today && navigator.clearAppBadge) { try { navigator.clearAppBadge(); } catch (e) {} }
    if (!st.days) return '';
    const n = st.days;
    return `<p class="streak"><strong>${n} ${n === 1 ? 'day' : 'days'} in a row</strong>${st.today ? (st.best > n ? `<span>Your longest so far is ${st.best}.</span>` : n >= 2 ? '<span>Your longest yet.</span>' : '') : `<span>Answer today to make it ${n + 1}.</span>`}</p>`;
  };
  const treeLater = () => { try { return !!localStorage.getItem('yl-tree-later-' + state.me.id); } catch (e) { return false; } };
  // Recording for someone else: while state.forId is set, Today works on that relative's questions.
  const forQ = (sep) => (state.forId ? sep + 'for=' + state.forId : '');
  async function loadTellers() {
    try { state.tellers = (await api('/api/family/tellers')).people; } catch (err) { state.tellers = []; }
    return state.tellers;
  }
  // Photos on a story: shown to the family; the teller, or whoever recorded for them, can add and take off.
  const photoBlock = (a, canChange) => {
    const photos = a.photos || [];
    if (!photos.length && !canChange) return '';
    return `<div class="photos">${photos.map((ph) => `<figure><img src="${esc(ph.url)}" alt="Photo added to this story" loading="lazy">
        ${canChange ? `<button class="link danger" data-act="photo-remove" data-id="${ph.id}" data-answer="${a.id}">Take this photo off</button>` : ''}</figure>`).join('')}
      ${canChange && photos.length < 6 ? `<label class="btn small photo-add">${photos.length ? 'Add another photo' : 'Add a photo'}<input type="file" accept="image/*" data-photo="${a.id}" hidden></label>` : ''}</div>`;
  };
  // Phone photos are huge. Scale to at most 1800 pixels on the long side and send a JPEG.
  async function shrinkPhoto(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((ok, bad) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => bad(new Error('We could not read that photo.')); i.src = url; });
      const scale = Math.min(1, 1800 / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.naturalWidth * scale)); c.height = Math.max(1, Math.round(img.naturalHeight * scale));
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      const blob = await new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.86));
      if (!blob) throw new Error('We could not read that photo.');
      return blob;
    } finally { URL.revokeObjectURL(url); }
  }
  // Put a story's new list of photos wherever that story is on screen.
  function setPhotos(answerId, photos) {
    if (state.today && state.today.answer && state.today.answer.id === answerId) state.today.answer.photos = photos;
    const s = (state.stories || []).find((x) => x.id === answerId); if (s) s.photos = photos;
    state.family = null; // family pages reload with the change
    render();
  }

  async function loadToday() {
    try { state.today = await api('/api/today' + forQ('?')); } catch (err) { state.today = { prompt: null, answer: null, error: err.message }; }
    state.draft = null;
    const p = state.today.prompt;
    if (p) {
      const kept = drafts.get(p.id);
      const saved = (state.today.answer && state.today.answer.body) || '';
      if (kept != null && kept.trim() && kept.trim() !== saved.trim()) state.draft = kept; // words typed earlier and never saved
    }
  }

  async function checkPush() {
    if (!canPush) return;
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      state.pushOn = !!sub && Notification.permission === 'granted';
      // Keep the server's copy fresh in case the phone issued a new address.
      if (state.pushOn) api('/api/push/subscribe', { method: 'POST', json: { endpoint: sub.endpoint } }).catch(() => {});
    } catch (e) {}
  }

  /* ---------- signed out ---------- */

  const brandHead = `<h1 class="brand">Yesterlore</h1><p class="lede">One question a day. Your family story, in your own words.</p>`;

  function renderSignedOut(linkCode) {
    const bad = new URLSearchParams(location.search).get('link') === 'bad';
    let remembered = '';
    try { remembered = localStorage.getItem('yl-family-code') || ''; } catch (e) {}
    const known = typeof linkCode === 'string' && linkCode ? linkCode : '';
    if (known) remembered = known;
    app.innerHTML = `<main class="page narrow">${brandHead}
      <section class="card" id="signin">
        <form id="fam">
          <h2>Sign in</h2>
          <p>Enter your family's code, then tap your name. Your family organizer can tell you the code.</p>
          <label>Family code<input name="code" required value="${esc(remembered)}" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="off" placeholder="maple-river-4827"></label>
          <button class="btn primary" type="submit">Continue</button>
          <p class="error" id="fam-error" role="alert"></p>
        </form>
      </section>
      <details class="card quiet" ${bad ? 'open' : ''}><summary>I have a private link</summary>
        <form id="paste">
          <p>${bad ? 'That link did not work. It may have been replaced. Sign in with your family code above, or paste a newer link here.' : 'If your organizer sent you a private link, tap it, or paste it here.'}</p>
          <label>Your link<input name="link" required inputmode="url" autocapitalize="off" autocorrect="off" placeholder="https://…/k/…"></label>
          <button class="btn" type="submit">Sign in with my link</button>
          <p class="error" id="paste-error" role="alert"></p>
        </form></details>
      <details class="card quiet"><summary>I am an organizer and lost my link</summary>
        <form id="recover">
          <p>Enter the recovery code you saved when you started your family.</p>
          <label>Recovery code<input name="code" required autocomplete="off" autocapitalize="characters" placeholder="XXXX-XXXX-XXXX-XXXX"></label>
          <button class="btn" type="submit">Sign me back in</button>
          <p class="error" id="recover-error" role="alert"></p>
        </form></details>
      <p class="muted foot">New families join Yesterlore by invitation.</p>
      <p class="foot">${promiseLink}</p></main>`;
    const box = document.getElementById('signin');
    let code = '';
    const enter = async (personId, password) => {
      await api('/api/signin', { method: 'POST', json: { code, personId, password } });
      try { localStorage.setItem('yl-family-code', code); } catch (e) {}
      location.href = '/';
    };
    // Step two: the names in that family. Step three, only for someone with a password: the password.
    const showNames = (out) => {
      box.innerHTML = `<h2>${esc(out.family)}</h2><p>Who are you? Tap your name.</p>
        <ul class="people who">${out.people.map((p) => `<li><button class="rowlink" data-who="${p.id}" data-lock="${p.lock}" data-name="${esc(p.name)}" ${p.lock === 'link' ? 'disabled' : ''}>
          <strong>${esc(p.name)}</strong>${p.lock === 'link' ? '<span class="muted">Organizer who has not finished setting up. Open your private link, or use "I am an organizer and lost my link" below.</span>' : p.lock === 'password' ? '<span class="muted">Has a password</span>' : ''}</button></li>`).join('')}</ul>
        <p class="error" id="who-error" role="alert"></p>
        <button class="link" id="other-family">Use a different family code</button>`;
      document.getElementById('other-family').addEventListener('click', () => { try { localStorage.removeItem('yl-family-code'); } catch (e) {} renderSignedOut(); });
      box.querySelectorAll('[data-who]').forEach((btn) => btn.addEventListener('click', async () => {
        if (btn.dataset.lock === 'password') return showPassword(out, Number(btn.dataset.who), btn.dataset.name);
        try { await enter(Number(btn.dataset.who)); } catch (err) { document.getElementById('who-error').textContent = err.message; }
      }));
    };
    const showPassword = (out, id, name) => {
      box.innerHTML = `<form id="pw-in"><h2>Hello, ${esc(name)}</h2>
        <input type="text" name="username" autocomplete="username" value="${esc(name + ' (' + out.family + ')')}" hidden>
        <label>Your password<input name="password" type="password" required autocomplete="current-password"></label>
        <button class="btn primary" type="submit">Sign in</button>
        <p class="error" id="pw-error" role="alert"></p>
        <p class="muted tip">${(out.people.find((x) => x.id === id) || {}).organizer
          ? 'Forgot it? Go back and choose "I am an organizer and lost my link" to use your family\'s recovery code, or ask another organizer to clear it in Settings.'
          : 'Forgot it? An organizer in your family can clear it in Settings, and then you only tap your name.'}</p>
        <button class="link" type="button" id="not-me">I am someone else</button></form>`;
      document.getElementById('not-me').addEventListener('click', () => showNames(out));
      document.getElementById('pw-in').addEventListener('submit', async (e) => {
        e.preventDefault();
        try { await enter(id, String(new FormData(e.target).get('password'))); } catch (err) { document.getElementById('pw-error').textContent = err.message; }
      });
      box.querySelector('input[name=password]').focus();
    };
    const lookUp = async () => {
      try { showNames(await api('/api/signin/names', { method: 'POST', json: { code } })); }
      catch (err) { const box = document.getElementById('fam-error'); if (box) box.textContent = err.message; }
    };
    document.getElementById('fam').addEventListener('submit', (e) => {
      e.preventDefault();
      code = String(new FormData(e.target).get('code') || '').trim();
      lookUp();
    });
    // Came by the family link, or this device has signed in before: go straight to "tap your name".
    if (remembered && !bad) { code = remembered; lookUp(); }
    document.getElementById('paste').addEventListener('submit', (e) => {
      e.preventDefault();
      const raw = String(new FormData(e.target).get('link') || '').trim();
      const m = raw.match(/\/k\/([A-Za-z0-9_-]{20,})/) || raw.match(/^([A-Za-z0-9_-]{20,})$/);
      if (!m) { document.getElementById('paste-error').textContent = 'That does not look like a Yesterlore link.'; return; }
      location.href = '/k/' + m[1];
    });
    document.getElementById('recover').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/recover', { method: 'POST', json: { code: new FormData(e.target).get('code') } });
        location.href = '/';
      } catch (err) { document.getElementById('recover-error').textContent = err.message; }
    });
  }

  // The one time a recovery code is shown. The organizer must say it is saved before going on.
  function recoveryCard(code, doneLabel) {
    return `<section class="card"><h2>Save your family's recovery code</h2>
      <p>This is the only way back in if you lose your own link. It is shown once. Write it down or save it somewhere safe.</p>
      <p class="code" id="the-code">${esc(code)}</p>
      <div class="row"><button class="btn" type="button" id="copy-code">Copy it</button></div>
      <label class="check"><input type="checkbox" id="code-saved"> I have saved this code</label>
      <button class="btn primary" type="button" id="code-done" disabled>${esc(doneLabel)}</button></section>`;
  }
  // The card's buttons are handled by the page-wide listeners below, so they keep working however often
  // the page is redrawn.
  let shownCode = '';
  let afterCode = null;
  function wireRecoveryCard(code, onDone) { shownCode = code; afterCode = onDone; }

  /* ---------- starting a family from an invitation ---------- */

  async function renderStart(invite) {
    let valid = false;
    try { valid = (await api('/api/invites/' + encodeURIComponent(invite))).valid; } catch (e) {}
    if (!valid) {
      app.innerHTML = `<main class="page narrow">${brandHead}<section class="card"><h2>This invitation is no longer good</h2>
        <p>It has already been used, or it has expired. Please ask whoever sent it for a new one.</p>
        <p><a class="link" href="/">I already have a personal link</a></p></section></main>`;
      return;
    }
    app.innerHTML = `<main class="page narrow">${brandHead}
      <form id="start" class="card">
        <h2>Start your family's Yesterlore</h2>
        <p>You will be the organizer: you add relatives and send each one their private link.</p>
        <label>Family name<input name="family" required maxlength="80" placeholder="The Rivera family" autocomplete="off"></label>
        <label>Your first name<input name="name" required maxlength="60" autocomplete="given-name"></label>
        <button class="btn primary" type="submit">Start</button>
        <p class="error" id="start-error" role="alert"></p>
      </form>
      <p class="foot">${promiseLink}</p></main>`;
    document.getElementById('start').addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = new FormData(e.target);
      try {
        const out = await api('/api/families', { method: 'POST', json: { invite, family: f.get('family'), name: f.get('name'), tz: tzNow() } });
        app.innerHTML = `<main class="page narrow">${brandHead}${recoveryCard(out.recoveryCode, 'Continue to Yesterlore')}</main>`;
        wireRecoveryCard(out.recoveryCode, () => { location.href = '/'; });
        window.scrollTo(0, 0);
      } catch (err) { document.getElementById('start-error').textContent = err.message; }
    });
  }

  /* ---------- the site owner's page: invitations and an overview ---------- */

  function renderOwner() {
    let code = '';
    const size = (b) => b >= 1073741824 ? (b / 1073741824).toFixed(1) + ' GB' : Math.round(b / 1048576) + ' MB';
    const ask = (error) => {
      app.innerHTML = `<main class="page narrow">${brandHead}
        <form id="owner-in" class="card"><h2>Site owner</h2>
          <label>Owner code<input name="code" type="password" required autocomplete="off"></label>
          <button class="btn primary" type="submit">Open</button>
          <p class="error" role="alert">${esc(error || '')}</p></form></main>`;
      document.getElementById('owner-in').addEventListener('submit', (e) => { e.preventDefault(); code = String(new FormData(e.target).get('code')); load(); });
    };
    const when = (iso) => new Date(iso).toLocaleString(undefined, { month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
    const kb = (b) => b >= 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
    // What is really in the bucket: the newest daily copy of the database, and whether every recording is there.
    const safekeeping = (b) => {
      const local = new Date(Date.UTC(2026, 0, 1, b.hourUtc)).toLocaleTimeString(undefined, { hour: 'numeric' });
      const lines = [];
      if (!b.latest) lines.push(`<p class="error">No daily copy of the database has been written yet. One is written every day at about ${esc(local)}.</p>`);
      else {
        const stale = Date.now() - new Date(b.latest.at).getTime() > 36 * 3600 * 1000;
        lines.push(`<p class="${stale ? 'error' : 'saved'}">${stale ? 'The newest copy is more than a day old. ' : ''}Last copy of the database: ${esc(when(b.latest.at))}, ${kb(b.latest.bytes)}.</p>`);
        lines.push(`<p class="muted">${b.copies} daily ${b.copies === 1 ? 'copy' : 'copies'} kept. A new one is written every day at about ${esc(local)}.</p>`);
      }
      const c = b.check;
      if (c) lines.push(c.missing
        ? `<p class="error">${c.missing} of ${c.recordings} recordings on record are missing from storage (checked ${esc(when(c.at))}). Tell Claude.</p>`
        : `<p class="${c.complete ? 'saved' : 'muted'}">${c.recordings} ${c.recordings === 1 ? 'recording' : 'recordings'} on record, ${c.complete ? 'every one present in storage' : 'none found missing, though there are too many files to check them all'} (checked ${esc(when(c.at))}).</p>`);
      else lines.push('<p class="muted">The recordings have not been checked yet. They are checked each time a copy is written.</p>');
      return lines.join('');
    };
    let fresh = null; // a link just made for an organizer: shown once, gone on the next redraw
    const load = async (notice) => {
      let data;
      const made = fresh; fresh = null;
      try { data = await api('/api/owner/overview', { method: 'POST', json: { code } }); }
      catch (err) { return ask(err.message); }
      app.innerHTML = `<main class="page">
        <h1 class="hello">Yesterlore families</h1>
        ${notice ? `<p class="saved">${esc(notice)}</p>` : ''}
        ${made ? `<section class="card quiet"><h2>New link for ${esc(made.name)}</h2>
          <p>Their old link no longer works. Send this one to ${esc(made.name)} now; it is shown only this once. Their family's organizers will see that you did this.</p>
          <button class="btn primary" id="send-fresh">Send the new link</button></section>` : ''}
        <section class="card"><h2>Invite a family</h2>
          <p class="muted">Each invitation starts one family and works once, for ${data.inviteDays} days. Send it to the person who will organize that family.</p>
          <form id="invite" class="row add"><label class="grow">Who is it for? (only you see this)<input name="note" maxlength="80" placeholder="The Riveras" autocomplete="off"></label>
            <button class="btn primary" type="submit">Make invitation</button></form>
          ${data.invites.length ? `<ul class="people">${data.invites.map((i) => `<li><div><strong>${esc(i.note || 'Unnamed invitation')}</strong><span class="muted">not used yet</span></div>
            <div class="row"><button class="btn small" data-share="${esc(i.link)}" data-note="${esc(i.note)}">Send invitation</button><button class="link danger" data-revoke="${i.id}">Cancel it</button></div></li>`).join('')}</ul>` : ''}
        </section>
        <section class="card"><h2>Families</h2>
          ${data.families.length ? `<ul class="people">${data.families.map((f) => `<li><div><strong>${esc(f.name)}</strong>
            <span class="muted">${f.people} ${f.people === 1 ? 'person' : 'people'}, ${f.answers} ${f.answers === 1 ? 'answer' : 'answers'}, ${size(f.bytes)} of ${size(f.capBytes)} recording space</span></div>
            ${f.organizers.map((o) => `<div class="row"><span>${esc(o.name)}, organizer</span><button class="link" data-reset="${o.id}" data-name="${esc(o.name)}" data-family="${esc(f.name)}">Make a new link</button></div>`).join('')}</li>`).join('')}</ul>`
            : '<p class="muted">No families yet. Make an invitation above, and use the first one yourself.</p>'}
          <p class="muted tip">This page shows counts, sizes and organizers' names only. A family's words and recordings are visible only to that family.</p>
          <p class="muted tip">Make a new link only when an organizer asks because they have lost both their link and their family's recovery code. Check it is really them first. Their family sees a dated note each time.</p>
        </section>
        <section class="card"><h2>Safekeeping</h2>${safekeeping(data.backup)}
          <button class="btn" id="copy-now">Make a copy now</button>
        </section></main>`;
      document.getElementById('copy-now').addEventListener('click', async (e) => {
        e.target.disabled = true; e.target.textContent = 'Copying…';
        try { await api('/api/owner/backup', { method: 'POST', json: { code } }); load('A fresh copy of the database was written, and the recordings were checked.'); } catch (err) { load(err.message); }
      });
      document.getElementById('invite').addEventListener('submit', async (e) => {
        e.preventDefault();
        try { await api('/api/owner/invites', { method: 'POST', json: { code, note: new FormData(e.target).get('note') } }); load('Invitation made. Send it from the list below.'); }
        catch (err) { load(err.message); }
      });
      app.querySelectorAll('[data-share]').forEach((btn) => btn.addEventListener('click', () => shareText(
        `You are invited to start your family's Yesterlore: one question a day, answered by voice or typing, building toward a family memoir. Open this link to begin (it works once): ${btn.dataset.share}`,
        'Copied. Paste it into a message.')));
      if (made) document.getElementById('send-fresh').addEventListener('click', () => shareText(
        `Here is your new private link to your family's Yesterlore. Your old link no longer works. Open this one on your phone to sign in: ${made.link}`,
        'Copied. Paste it into a message.'));
      app.querySelectorAll('[data-reset]').forEach((btn) => btn.addEventListener('click', async () => {
        if (!window.confirm(`Make a new link for ${btn.dataset.name} of ${btn.dataset.family}? Their current link will stop working, and their family will see that the site owner did this.`)) return;
        try { fresh = await api('/api/owner/people/' + btn.dataset.reset + '/reset', { method: 'POST', json: { code } }); load(); } catch (err) { load(err.message); }
      }));
      app.querySelectorAll('[data-revoke]').forEach((btn) => btn.addEventListener('click', async () => {
        if (!window.confirm('Cancel this invitation? The link will stop working.')) return;
        try { await api('/api/owner/invites/' + btn.dataset.revoke + '/revoke', { method: 'POST', json: { code } }); load('Invitation cancelled.'); } catch (err) { load(err.message); }
      }));
    };
    ask();
  }

  /* ---------- welcome: shown the first time someone opens their link on a device, and from Settings ----------
     It says what Yesterlore is and how stories are kept, so an invitation or a link needs no explaining.
     Each line here repeats a promise from PROMISES in plain words; keep the two in step. */

  const welcomeKey = () => 'yl-welcomed-' + state.me.id;
  const needsWelcome = () => { try { return !localStorage.getItem(welcomeKey()); } catch (e) { return false; } };

  function viewWelcome() {
    const me = state.me;
    const parts = [
      ['One question a day', 'Each day brings one question about your life. Answer out loud or by typing. A few sentences is plenty, and you can swap a question or skip it.'],
      ['Your words, kept as you said them', 'Every recording and everything you write is kept exactly as you gave it. Nothing is trimmed, tidied or thrown away, and you can fix the written words whenever you like.'],
      ['It all comes together', `Everyone's answers gather under Family: every story told by or about each person, direct quotes in their exact words, and story books written from what ${me.family} has said.`],
      ['Only your family', `Only the people in ${me.family} can read or hear these stories. They are never sold and never used for advertising.`],
      ['Keep it close', 'Add Yesterlore to your home screen and turn on the daily reminder in Settings, so the question finds you.'],
      ['On another phone or computer', `Go to yesterlore.com, enter your family's code, ${me.familyCode || 'which is in Settings'}, and tap your name. The code is always in Settings.`],
    ];
    if (me.isAdmin) parts.push(['You are an organizer', 'In Settings you can add relatives and send each one their own private link, write story books, and download a copy of everything.']);
    return `<main class="page narrow about">
      <span class="brand">Yesterlore</span>
      <h1 class="hello welcome-hello">Welcome, ${esc(me.name)}.</h1>
      <p class="lede">This is where ${esc(me.family)} tells its story, a little each day.</p>
      ${parts.map(([title, text]) => `<section class="card"><h2>${esc(title)}</h2><p>${esc(text)}</p></section>`).join('')}
      <button class="btn primary" data-act="welcome-done">See today's question</button>
      <p class="foot">${promiseLink}</p></main>`;
  }

  // One link for the whole family: it carries the family code, so a relative opens it and taps their name.
  const familyLink = () => location.origin + '/f/' + encodeURIComponent(state.me.familyCode || '');
  // The family link as a square code to scan. It is drawn on this phone by a small open-source library served
  // from this site (public/vendor/qrcode.js); the link is never sent to any service to make the picture.
  let qrLoading = null;
  const loadQr = () => qrLoading || (qrLoading = new Promise((ok, fail) => {
    if (window.qrcode) return ok();
    const sc = document.createElement('script'); sc.src = '/vendor/qrcode.js'; sc.onload = ok;
    sc.onerror = () => { qrLoading = null; fail(new Error('no code')); };
    document.head.appendChild(sc);
  }));
  async function scanCode(text) {
    await loadQr();
    const qr = window.qrcode(0, 'M'); qr.addData(text); qr.make();
    const n = qr.getModuleCount(); let d = '';
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + 4} ${r + 4}h1v1h-1z`;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n + 8} ${n + 8}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
  }

  /* ---------- organizer setup: the family code and a password, before anything else ---------- */

  function viewSetup() {
    const me = state.me;
    return `<main class="page narrow about">
      <span class="brand small">Yesterlore</span>
      <h1 class="hello welcome-hello">Two things before you start, ${esc(me.name)}.</h1>
      <p class="lede">You are an organizer for ${esc(me.family)}. Do these now and you can get in from any phone or computer.</p>
      <section class="card"><h2>Keep your family's code</h2>
        <p>Everyone in the family signs in with this code. Send yourself the family link, which has the code inside it, or write the code down.</p>
        <p class="code">${esc(me.familyCode || '')}</p>
        <button class="btn" data-act="share-code">Send the family link to myself</button>
      </section>
      <section class="card"><h2>Choose your password</h2>
        <p class="muted">Organizers need one, because you can add and remove people and download everything.</p>
        <form id="set-password">
          <input type="text" name="username" autocomplete="username" value="${esc(me.name + ' (' + me.family + ')')}" hidden>
          <label>Password<input name="password" type="password" required minlength="8" autocomplete="new-password" placeholder="At least 8 characters"></label>
          <button class="btn primary" type="submit">Save and continue</button>
          <p class="error" id="setup-error" role="alert"></p>
        </form>
      </section></main>`;
  }

  function viewSetupDone() {
    const me = state.me;
    return `<main class="page narrow about">
      <span class="brand small">Yesterlore</span>
      <h1 class="hello welcome-hello">You are set.</h1>
      <p class="lede">From now on, this is how you get in on any device.</p>
      <section class="card"><ol class="steps">
        <li>Open the family link, or go to <strong>yesterlore.com</strong> and enter the code: <strong>${esc(me.familyCode || '')}</strong></li>
        <li>Tap your name: <strong>${esc(me.name)}</strong></li>
        <li>Enter your password</li></ol>
        <p class="muted">For everyone else it is simpler still: they open the family link and tap their name. Send it to the family from Settings whenever you are ready.</p>
        <button class="btn" data-act="share-steps">Send these steps to myself</button>
      </section>
      <button class="btn primary" data-act="setup-finish">Go to today's question</button>
      <p class="foot"><button class="link" data-act="tree">Or start the family tree first</button></p></main>`;
  }

  /* ---------- main render ---------- */

  function render() {
    if (!state.me) return;
    if (state.welcome) { app.innerHTML = viewWelcome(); return; }
    // An organizer cannot go further until they have seen the family code and chosen a password. Without both,
    // they are locked out the moment they pick up another device, and then so is everyone who depends on them.
    if (state.me.isAdmin && !state.me.hasPassword) { app.innerHTML = viewSetup(); return; }
    if (state.setupDone) { app.innerHTML = viewSetupDone(); return; }
    const keep = captureFocus();
    app.innerHTML = `
      <header class="top">
        <span class="brand small">Yesterlore</span>
        <span class="who">${esc(state.me.family)}</span>
      </header>
      ${state.notice ? `<p class="notice" role="status">${esc(state.notice)}</p>` : ''}
      <main class="page">${state.tab === 'today' ? viewToday() : state.tab === 'stories' ? viewStories() : state.tab === 'family' ? viewFamily() : viewSettings()}</main>
      <nav class="tabs" aria-label="Sections">
        ${tabButton('today', 'Today')}${tabButton('stories', 'My stories')}${tabButton('family', 'Family')}${tabButton('settings', 'Settings')}
      </nav>`;
    restoreFocus(keep);
  }

  const tabButton = (id, label) => `<button data-tab="${id}" class="tab${state.tab === id ? ' on' : ''}" ${state.tab === id ? 'aria-current="page"' : ''}>${label}</button>`;

  // Re-rendering replaces the page, so carry the cursor across.
  function captureFocus() {
    const el = document.activeElement;
    if (!el || !el.id || !app.contains(el)) return null;
    return { id: el.id, start: el.selectionStart, end: el.selectionEnd };
  }
  function restoreFocus(keep) {
    if (!keep) return;
    const el = document.getElementById(keep.id);
    if (!el) return;
    el.focus({ preventScroll: true });
    try { if (keep.start != null) el.setSelectionRange(keep.start, keep.end); } catch (e) {}
  }

  /* ---------- Today ---------- */

  function waitingCard() {
    if (!state.waiting) return '';
    return `<section class="card quiet"><h3>${state.waiting === 1 ? 'A recording is waiting to be saved' : state.waiting + ' recordings are waiting to be saved'}</h3>
      <p>It is safe on this phone and will be sent as soon as there is a connection. Please do not delete Yesterlore from this phone until it has gone.</p>
      <button class="btn" data-act="flush">Send it now</button></section>`;
  }

  function viewToday() {
    const t = state.today || {};
    const today = esc(new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' }));
    const others = (state.tellers || []).filter((x) => !x.you);
    const head = state.forId
      ? `<h1 class="hello">Recording for ${esc(state.forName)}.</h1><p class="date">${today}</p>
         <p class="muted count">These are ${esc(state.forName)}'s questions, and the story is filed under their name. <button class="link" data-act="for-clear">Back to my own questions</button></p>${waitingCard()}`
      : `<h1 class="hello">${greeting()}, ${esc(state.me.name)}.</h1><p class="date">${today}</p>${streakLine()}
         ${state.forPick ? `<section class="card quiet"><h3>Who are you recording for?</h3>
            ${others.length ? `<p class="muted">Sit with them, read the question aloud, and record their answer or type it. It is saved under their name.</p>
              <div class="row">${others.map((x) => `<button class="btn small" data-act="for-set" data-id="${x.id}" data-name="${esc(x.name)}">${esc(x.name)}</button>`).join('')}<button class="link" data-act="for-cancel">Cancel</button></div>`
              : `<p class="muted">${state.tellers ? 'Nobody else is in your family yet. ' + (state.me.isAdmin ? 'Add them under Settings, then come back. They never need to sign in.' : 'Ask an organizer to add them. They never need to sign in.') : 'Loading…'}</p><button class="link" data-act="for-cancel">Cancel</button>`}</section>`
           : `<p class="count"><button class="link" data-act="for-pick">Record for someone else</button></p>`}${waitingCard()}`;
    if (!t.prompt) {
      return `${head}<section class="card"><p>${esc(t.error || 'You have answered every question we have so far. New ones are on the way.')}</p></section>${reminderCard()}`;
    }
    const p = t.prompt;
    const a = t.answer;
    const question = `<h2 class="question">${esc(p.question)}</h2><p class="track">${p.askedBy ? 'Asked by ' + esc(p.askedBy) : esc(p.trackName)}</p>`;

    if (p.status === 'skipped') {
      return `${head}<section class="card indexed">${question}
        <p class="muted">${p.extra ? 'That is enough for today. This question will come round again another day.' : 'You skipped today. This question will come round again another day.'}</p>
        <button class="btn" data-act="unskip">Answer it after all</button></section>${reminderCard()}`;
    }

    const saved = a ? a.body : '';
    const text = state.draft != null ? state.draft : saved;
    const unsaved = state.draft != null && state.draft.trim() !== saved.trim();
    const rec = state.rec;
    let recorder;
    if (rec.phase === 'recording') {
      recorder = `<div class="recorder live">
        <p class="timer" aria-live="off"><span class="dot"></span>${clock(rec.seconds)}</p>
        <button class="btn record stop" data-act="stop">Stop and save</button>
        <button class="link" data-act="cancel-rec">Cancel</button></div>`;
    } else if (rec.phase === 'saving' || rec.phase === 'writing') {
      recorder = `<div class="recorder"><p class="working">${rec.phase === 'saving' ? 'Saving your recording…' : 'Writing out what you said…'}</p></div>`;
    } else {
      recorder = `<div class="recorder">
        ${a && a.hasAudio ? `<audio controls preload="metadata" src="${esc(a.audioUrl)}"></audio>` : ''}
        ${a && a.earlier && a.earlier.length ? `<p class="muted">${a.earlier.length === 1 ? 'Your earlier recording is kept too.' : `Your ${a.earlier.length} earlier recordings are kept too.`}</p>` : ''}
        ${canRecord() ? `<button class="btn record" data-act="record">${a && a.hasAudio ? 'Record again' : (state.forId ? 'Record their answer' : 'Record your answer')}</button>` : ''}
        ${rec.error ? `<p class="error" role="alert">${esc(rec.error)}</p>` : ''}</div>`;
    }

    const answered = !!a;
    return `${head}
      <section class="card indexed">${question}
        ${answered && !unsaved ? '<p class="saved">Saved. You can add to it or fix the words whenever you like.</p>' : ''}
        ${recorder}
        <label class="answer-label" for="answer">${a && a.hasAudio ? 'Your words, written out. Fix anything that is wrong.' : canRecord() ? (state.forId ? 'Or type their answer' : 'Or type your answer') : 'Type your answer'}</label>
        <textarea id="answer" rows="7" placeholder="Take your time. A few sentences is plenty.">${esc(text)}</textarea>
        ${unsaved ? '<p class="muted">Not saved yet. These words are kept on this phone until you save.</p>' : ''}
        <button class="btn primary" data-act="save" ${rec.phase !== 'idle' ? 'disabled' : ''}>${answered ? 'Save changes' : 'Save my answer'}</button>
        ${answered ? '' : `<p class="others"><button class="link" data-act="swap">Ask me something else</button><button class="link" data-act="skip">${p.extra ? 'No more today' : 'Skip today'}</button></p>`}
      </section>${a ? photoBlock(a, true) : ''}${answered && !unsaved && t.canMore && rec.phase === 'idle' ? `<section class="card quiet"><h3>Feel like telling more?</h3>
        <p class="muted">One a day is plenty, but you can answer another whenever the mood takes you.</p>
        <button class="btn" data-act="more">Give me another question</button></section>` : ''}${state.me.isAdmin && !state.me.treeStarted && !state.forId && !treeLater() ? `<section class="card quiet"><h3>Start your family tree</h3>
        <p class="muted">Optional. Put the family on a tree, with where and when each person was born, so everyone can see who is who.</p>
        <div class="row"><button class="btn" data-act="tree">Start the tree</button><button class="link" data-act="tree-later">Not now</button></div></section>` : ''}${state.me.isAdmin && !state.me.hasPassword ? `<section class="card quiet"><h3>Sign in on your other devices</h3>
        <p class="muted">Choose a password, and you can get in from any phone or computer with your family code.</p>
        <button class="btn" data-act="to-settings">Choose a password</button></section>` : ''}${reminderCard()}`;
  }

  function reminderCard() {
    if (state.pushOn) return '';
    if (isIOS && !isStandalone) {
      return `<section class="card quiet"><h3>Get your daily reminder</h3>
        <ol class="steps"><li>Tap the Share button at the bottom of Safari.</li><li>Choose <strong>Add to Home Screen</strong>.</li><li>Open Yesterlore from your home screen and turn on reminders.</li></ol></section>`;
    }
    if (!canPush) return '';
    if (Notification.permission === 'denied') {
      return `<section class="card quiet"><h3>Reminders are blocked</h3><p>Notifications for Yesterlore are turned off in this phone's settings. Turn them on there to get your daily question.</p></section>`;
    }
    return `<section class="card quiet"><h3>Get your daily reminder</h3>
      <p>One notification a day at ${esc(hourLabel(state.me.notifyHour))}, with your question.</p>
      <button class="btn" data-act="push-on">Turn on my daily reminder</button></section>`;
  }

  /* ---------- recording ---------- */

  let recorder = null;
  let chunks = [];
  let stream = null;
  let tick = null;
  let discard = false;

  const canRecord = () => !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder);

  function pickMime() {
    for (const t of ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus']) {
      if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(t)) return t;
    }
    return '';
  }

  async function startRecording() {
    state.rec = { phase: 'idle', seconds: 0, error: '' };
    keepDraft();
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      state.rec.error = 'Yesterlore could not use the microphone. Allow it when your phone asks, or type your answer below.';
      return render();
    }
    const mime = pickMime();
    // A low bitrate is plenty for a speaking voice and keeps recordings small.
    recorder = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 48000 } : { audioBitsPerSecond: 48000 });
    chunks = [];
    discard = false;
    recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    recorder.onstop = finishRecording;
    recorder.start(1000);
    state.rec = { phase: 'recording', seconds: 0, error: '' };
    tick = setInterval(() => {
      state.rec.seconds++;
      const el = app.querySelector('.timer');
      if (el) el.innerHTML = '<span class="dot"></span>' + clock(state.rec.seconds);
      if (state.rec.seconds >= MAX_RECORD_SECONDS) stopRecording(false);
    }, 1000);
    render();
    const live = app.querySelector('.recorder.live');
    if (live) live.scrollIntoView({ block: 'center' });
  }

  function stopRecording(cancel) {
    discard = !!cancel;
    clearInterval(tick);
    if (recorder && recorder.state !== 'inactive') recorder.stop();
    if (stream) stream.getTracks().forEach((t) => t.stop());
  }

  async function finishRecording() {
    const type = (recorder.mimeType || (chunks[0] && chunks[0].type) || 'audio/mp4').split(';')[0];
    const blob = new Blob(chunks, { type });
    recorder = null; stream = null;
    const idle = (error) => { state.rec = { phase: 'idle', seconds: 0, error: error || '' }; };
    if (discard) { idle(); return render(); }
    if (!blob.size) { idle('Nothing was recorded. Please try again.'); return render(); }

    const prompt = state.today.prompt;
    // First, the recording is written to this phone. From here on it cannot be lost to a bad connection.
    const item = { take: newTake(), promptId: prompt.id, forId: state.forId || 0, type, blob, at: Date.now(), uploaded: false, tries: 0 };
    busyTakes.add(item.take);
    await outbox.put(item);

    const savedBody = ((state.today.answer && state.today.answer.body) || '').trim();
    const typed = state.draft != null && state.draft.trim() !== savedBody ? state.draft.trim() : '';
    const mine = (payload) => { if (payload && payload.prompt && state.today.prompt && payload.prompt.id === state.today.prompt.id) state.today = payload; };
    try {
      state.rec = { phase: 'saving', seconds: 0, error: '' };
      render();
      // Anything typed but not yet saved is saved first, so the spoken words are added after it.
      if (typed) { mine(await api('/api/answer?prompt=' + prompt.id + forQ('&'), { method: 'PUT', json: { body: typed } })); drafts.clear(prompt.id); state.draft = null; }
      const payload = await sendTake(item, (phase) => { state.rec = { phase, seconds: 0, error: '' }; render(); });
      mine(payload);
      state.draft = null;
      drafts.clear(prompt.id);
      idle();
    } catch (err) {
      if (err.audioSaved) { mine(err.payload); idle(err.message); }
      else if (err.offline) idle('Your recording is safe on this phone, but it could not be sent yet. It will go as soon as there is a connection.');
      else idle('Your recording is safe on this phone, but it could not be saved online. ' + err.message);
    }
    busyTakes.delete(item.take);
    state.stories = null;
    state.family = null; state.quotes = null;
    api('/api/family/read', { method: 'POST', json: {} }).catch(() => {});
    await countWaiting();
    render();
  }

  const toBase64 = (blob) => new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(new Error('We could not read that recording.'));
    r.readAsDataURL(blob);
  });

  function keepDraft() {
    const el = document.getElementById('answer');
    if (el) state.draft = el.value;
  }

  async function saveAnswer() {
    keepDraft();
    const prompt = state.today.prompt;
    const text = (state.draft != null ? state.draft : (state.today.answer && state.today.answer.body) || '').trim();
    if (!text && !(state.today.answer && state.today.answer.hasAudio)) return flash('Write or record something first.');
    try {
      state.today = await api('/api/answer?prompt=' + prompt.id + forQ('&'), { method: 'PUT', json: { body: text } });
      state.draft = null;
      drafts.clear(prompt.id);
      state.stories = null;
      state.family = null; state.quotes = null;
      api('/api/family/read', { method: 'POST', json: {} }).catch(() => {});
      flash('Saved.');
    } catch (err) {
      flash(err.offline ? 'No connection. Your words are kept on this phone; tap Save again when you are back online.' : err.message);
    }
  }

  /* ---------- My stories ---------- */

  function viewStories() {
    if (!state.stories) { loadStories(); return '<p class="loading">Gathering your stories…</p>'; }
    if (!state.stories.length) return `<h1 class="hello">My stories</h1><section class="card"><p>Your answers will collect here, newest first.</p></section>`;
    return `<h1 class="hello">My stories</h1><p class="muted count">${state.stories.length} ${state.stories.length === 1 ? 'answer' : 'answers'} so far</p>` +
      state.stories.map((s) => `
        <article class="card indexed story">
          <h2 class="question small">${esc(s.question)}</h2>
          <p class="when">${esc(niceDayYear(s.day))}, ${esc(s.trackName)}${s.recordedBy ? ', recorded by ' + esc(s.recordedBy) : ''}</p>
          ${photoBlock(s, true)}
          ${s.hasAudio ? `<audio controls preload="none" src="${esc(s.audioUrl)}"></audio>` : ''}
          ${s.earlier && s.earlier.length ? `<details class="earlier"><summary>${s.earlier.length === 1 ? '1 earlier recording' : s.earlier.length + ' earlier recordings'}</summary>
            ${s.earlier.map((r) => `<audio controls preload="none" src="${esc(r.url)}"></audio>`).join('')}</details>` : ''}
          ${state.editing === s.id
            ? `<textarea id="edit-${s.id}" rows="8">${esc(s.body)}</textarea>
               <div class="row"><button class="btn primary" data-act="edit-save" data-id="${s.id}">Save</button><button class="btn" data-act="edit-cancel">Cancel</button></div>`
            : `${s.body ? `<div class="body">${esc(s.body).replace(/\n/g, '<br>')}</div>` : '<p class="muted">Recording only, no written words yet.</p>'}
               <button class="link" data-act="edit" data-id="${s.id}">${s.body ? 'Fix the words' : 'Add the words'}</button>`}
        </article>`).join('');
  }

  async function loadStories() {
    try { state.stories = (await api('/api/answers')).answers; } catch (err) { state.stories = []; flash(err.message); }
    if (state.tab === 'stories') render();
  }

  /* ---------- what Yesterlore promises, in public ---------- */

  // This page is a promise to every family. Each line must stay true of the code. When a feature changes
  // what happens to people's words, change this page in the same piece of work (see CLAUDE.md).
  const PROMISES = [
    ['Your words are kept exactly as you said them',
      'Every recording is stored as you made it. If you record again, the earlier recording is kept too. Nothing you say is trimmed, cleaned up or replaced.'],
    ['Fixing the written words never loses the original',
      'When a recording is written out, you can correct the words. The earlier wording is kept beside the new one, and so is the first written-out version of every recording.'],
    ['A direct quote is always word for word',
      'Before anything is shown as a quote, Yesterlore checks it against the original answer, character by character. If it does not match exactly, it is not shown as a quote. Quotes are never tidied, shortened or stitched together.'],
    ['Story books retell; they never replace',
      'A story book is a new piece of writing built around your family\'s own words. It uses only what your family said, and it marks which lines are direct quotes. Your original answers and recordings stay exactly as they were, beside every book.'],
    ['Nothing is thrown away',
      'Yesterlore has no delete button for stories or recordings. If someone leaves the family\'s Yesterlore, their link stops working and everything they told stays.'],
    ['Only your family can read and hear your stories',
      'Each family\'s stories are kept apart. Another family cannot see, hear or search yours, and you sign in with your family\'s code (or the family link, which contains it) and your name, or with a private link of your own. Anyone can add a password so that only they can sign in under their name, and organizers always have one. Within a family, a relative who knows the family code could sign in under the name of someone who has not added a password.'],
    ['Stories recorded for someone else, and photos',
      'A relative can sit with someone and record or type their answers for them. The story is filed under the name of the person who told it, and shows who recorded it. A photo added to a story is kept with it, shown only to your family, and included in your backup. Photos are not sent to any outside service. Taking a photo off a story hides it; like a recording, the file itself is kept.'],
    ['The family tree',
      'The family tree is optional, and anyone in your family can add to it. The years, birthplaces and family links you put on it are shown only to your family, are included in your backup, and are not sent to any outside service.'],
    ['If an organizer is locked out',
      'Organizers make new links for their own family, and the family\'s recovery code signs an organizer back in. If an organizer loses both, the person who runs Yesterlore can make that organizer a new link when they ask. The old link stops working, and the family\'s organizers see a dated note in Settings every time this happens. This is the one way the person who runs the site could open a family\'s Yesterlore, and it is never done without being asked.'],
    ['You can take everything with you',
      'From Settings you can download one file with every answer, every recording, every earlier version and every story book. It opens on any computer without Yesterlore.'],
    ['What helps with the writing',
      'Two services do specific jobs. A speech-to-text service at Cloudflare writes out your recordings. Claude, made by Anthropic, reads answers to find who they are about and which lines to quote, suggests follow-up questions for the person who gave the answer, and writes story books when your organizer asks for one. Your words are sent to them only for those jobs.'],
    ['Who runs it',
      'Yesterlore is run by one person, not an advertising company. Your stories are never sold and never used for advertising. The page used to look after the site shows how many stories each family has and who its organizers are, not what the stories say.'],
  ];

  function renderAbout() {
    app.innerHTML = `<main class="page narrow about">
      <a class="brand small" href="/">Yesterlore</a>
      <h1 class="hello">How your stories are kept</h1>
      <p class="lede">Family stories cannot be told twice. These are the promises Yesterlore is built on.</p>
      ${PROMISES.map(([title, text]) => `<section class="card"><h2>${esc(title)}</h2><p>${esc(text)}</p></section>`).join('')}
      <p><a class="link" href="/">Back to Yesterlore</a></p></main>`;
    window.scrollTo(0, 0);
  }
  const promiseLink = `<a class="link" href="/about">How your stories are kept</a>`;

  /* ---------- Family: people, quotes and story books ---------- */

  const AUDIENCES = [
    ['family', 'The whole family'],
    ['children', 'Young children, to read aloud'],
    ['grandchildren', 'Grandchildren who never met them'],
    ['storytellers', 'The storytellers, as a keepsake'],
  ];

  async function loadFamily(quiet) {
    try { state.family = await api('/api/family'); }
    catch (err) { state.family = { people: [], recent: [], books: [], error: err.message }; }
    if (state.tab === 'family' && !quiet) render();
    readNew();
  }

  // New and changed answers are read a few at a time for who they are about and what to quote.
  let reading = false;
  async function readNew() {
    if (reading || !state.family || !state.family.aiOn || !state.family.pending) return;
    reading = true;
    try {
      for (let i = 0; i < 12; i++) {
        const out = await api('/api/family/read', { method: 'POST', json: {} });
        if (!out.done || !out.remaining) break;
      }
    } catch (e) {}
    reading = false;
    const typing = document.activeElement && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName);
    try { state.family = await api('/api/family'); } catch (e) {}
    if (state.fview.kind === 'person') await openPerson(state.fview.id, true);
    if (state.tab === 'family' && !typing) render();
  }

  async function openPerson(id, quiet) {
    try { state.person = await api('/api/family/people/' + id); state.fview = { kind: 'person', id }; }
    catch (err) { return flash(err.message); }
    if (!quiet) { render(); window.scrollTo(0, 0); }
  }

  const pull = (q) => `<blockquote class="pull"><p>${esc(q.text)}</p><footer>${esc(q.teller)}${q.day ? ', ' + esc(niceDayYear(q.day)) : ''}</footer></blockquote>`;

  // The last seven days, in a few plain lines. People who have not told a story are invited, never scolded.
  const listNames = (names) => names.length <= 1 ? names.join('') : names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
  function weekNote(w) {
    if (!w) return '';
    const who = w.tellers.map((t) => t.you ? 'you' : t.name);
    const quiet = w.quiet.filter((q) => !q.you).map((q) => q.name);
    const mine = w.quiet.some((q) => q.you);
    const told = w.stories
      ? `${w.stories} ${w.stories === 1 ? 'story' : 'stories'} from ${listNames(who)}.`
      : 'No stories yet this week.';
    const turn = !w.stories ? (mine ? 'Yours could be the first.' : '')
      : mine && quiet.length ? `Still to come: you, ${listNames(quiet)}.`
      : mine ? 'Still to come: yours.'
      : quiet.length ? `Still to come: ${listNames(quiet)}.` : 'Everyone has told one.';
    return `<section class="card"><h2>This week</h2>
      <p>${esc((told.charAt(0).toUpperCase() + told.slice(1)) + (turn ? ' ' + turn : ''))}</p>
      ${w.quote ? `<blockquote class="pull"><p>${esc(w.quote.text)}</p><footer>${esc(w.quote.teller)}</footer></blockquote>` : ''}
      ${mine ? '<button class="btn" data-act="tab-today">Answer today\'s question</button>' : ''}
    </section>`;
  }

  function familyStory(s) {
    const mine = s.personId === state.me.id || state.me.isAdmin;
    return `<article class="card indexed story">
      <h2 class="question small">${esc(s.question)}</h2>
      <p class="when">${s.tellerId ? `<button class="link plain" data-act="person" data-id="${s.tellerId}">${esc(s.teller)}</button>` : esc(s.teller)}, ${esc(niceDayYear(s.day))}${s.recordedBy ? ', recorded by ' + esc(s.recordedBy) : ''}</p>
      ${photoBlock(s, false)}
      ${s.audioUrl ? `<audio controls preload="none" src="${esc(s.audioUrl)}"></audio>` : ''}
      ${s.body ? `<div class="body">${esc(s.body).replace(/\n/g, '<br>')}</div>` : '<p class="muted">Recording only, no written words yet.</p>'}
      ${s.people.length || mine ? `<p class="chips"><span class="muted">About</span>
        ${s.people.map((p) => `<button class="chip" data-act="person" data-id="${p.id}">${esc(p.name)}</button>${mine ? `<button class="chip x" data-act="not-about" data-id="${s.id}" data-who="${p.id}" aria-label="This story is not about ${esc(p.name)}">not them</button>` : ''}`).join('')}
        ${mine ? `<button class="chip add" data-act="add-about" data-id="${s.id}">Add a person</button>` : ''}</p>` : ''}
    </article>`;
  }

  function viewFamily() {
    const v = state.fview;
    if (v.kind === 'person') return viewPerson();
    if (v.kind === 'quotes') return viewQuotes();
    if (v.kind === 'builder') return viewBuilder();
    if (v.kind === 'book') return viewBook();
    if (v.kind === 'tree') return viewTree();
    const f = state.family;
    if (!f) { loadFamily(); return '<p class="loading">Gathering the family\'s stories…</p>'; }
    if (!state.tellers && !state.tellersAsked) { state.tellersAsked = true; loadTellers().then(() => { if (state.tab === 'family') render(); }); }
    const counts = (p) => [p.told ? `told ${p.told}` : '', p.mentioned ? `in ${p.mentioned} ${p.mentioned === 1 ? 'story' : 'stories'}` : ''].filter(Boolean).join(', ') || 'no stories yet';
    return `<h1 class="hello">${esc(state.me.family)}</h1>
      ${f.error ? `<p class="error">${esc(f.error)}</p>` : ''}
      ${f.aiOn && f.pending ? `<p class="muted reading">Reading ${f.pending} new ${f.pending === 1 ? 'story' : 'stories'} for people and quotes…</p>` : ''}
      ${weekNote(f.week)}
      ${(f.streaks || []).length ? `<section class="card"><h2>Keeping it going</h2>
        <ul class="people">${f.streaks.map((x) => `<li><strong>${esc(x.you ? 'You' : x.name)}</strong><span class="muted">${x.days} ${x.days === 1 ? 'day' : 'days'} in a row${x.today ? '' : ', not yet today'}</span></li>`).join('')}</ul>
      </section>` : ''}
      <section class="card"><h2>Family tree</h2>
        <p class="muted">${state.me.treeStarted ? 'See who is who, and add to it whenever you learn something.' : 'Optional. Add parents, grandparents and children, with where and when each was born, so everyone can see who is who.'}</p>
        <button class="btn" data-act="tree">${state.me.treeStarted ? 'Open the family tree' : 'Start the family tree'}</button>
      </section>
      <section class="card"><h2>Ask someone a question</h2>
        <p class="muted">Write a question for one relative. It becomes their next question, with your name on it.</p>
        ${(state.tellers || []).filter((x) => !x.you).length ? `<form id="ask">
          <label>Who<select name="personId" required>${state.tellers.filter((x) => !x.you).map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}</select></label>
          <label>Your question<textarea name="text" rows="3" required minlength="12" maxlength="300" placeholder="Tell me about the night the car broke down."></textarea></label>
          <button class="btn primary" type="submit">Send the question</button></form>`
          : `<p class="muted">${state.tellers ? 'There is nobody else in your family to ask yet.' : 'Loading…'}</p>`}
      </section>
      <section class="card"><h2>People</h2>
        <p class="muted">Tap a name to see every story they told and every story told about them.</p>
        <ul class="people who">${f.people.map((p) => `<li><button class="rowlink" data-act="person" data-id="${p.id}">
          <strong>${esc(p.name)}</strong><span class="muted">${p.relation ? esc(p.relation) + ', ' : ''}${counts(p)}</span></button></li>`).join('')}</ul>
        ${f.quoteCount ? `<button class="btn" data-act="quotes">See all ${f.quoteCount} quotes</button>` : ''}
        <form id="add-subject" class="row add"><label class="grow">Add someone the family talks about<input name="name" required maxlength="60" placeholder="Abuela Carmen" autocomplete="off"></label>
          <button class="btn" type="submit">Add</button></form>
      </section>
      <section class="card"><h2>Story books</h2>
        ${f.books.length ? `<ul class="people who">${f.books.map((b) => `<li><button class="rowlink" data-act="book" data-id="${b.id}"><strong>${esc(b.title)}</strong>
          <span class="muted">${b.written >= b.chapters ? `${b.chapters} ${b.chapters === 1 ? 'chapter' : 'chapters'}` : `${b.written} of ${b.chapters} chapters written`}, ${esc(niceDayYear(b.made.slice(0, 10)))}</span></button></li>`).join('')}</ul>`
          : '<p class="muted">A story book weaves your family\'s answers into chapters, with their own words quoted exactly.</p>'}
        ${!f.aiOn ? '<p class="muted">Story books and quotes are not switched on yet.</p>'
          : f.canWrite ? '<button class="btn primary" data-act="builder">Write a family story book</button>'
          : '<p class="muted">Your family\'s organizer can write a story book.</p>'}
      </section>
      ${f.recent.length ? `<h2 class="section">Latest stories</h2>${f.recent.map(familyStory).join('')}` : '<section class="card quiet"><p>When anyone in the family answers a question, their story appears here.</p></section>'}
      <p class="foot">${promiseLink}</p>`;
  }

  const backHome = `<button class="link back" data-act="family-home">Back to the family</button>`;

  /* ---------- the family tree: optional; anyone in the family can add to it ---------- */

  async function loadTree() {
    try { state.tree = (await api('/api/family/tree')).people; } catch (err) { state.tree = []; flash(err.message); }
    if (state.tab === 'family' && state.fview.kind === 'tree') render();
  }
  const lifeLine = (p) => (p.bornYear && p.diedYear ? `${p.bornYear} to ${p.diedYear}` : p.bornYear ? `born ${p.bornYear}` : p.diedYear ? `died ${p.diedYear}` : '');
  const treeChip = (p) => `<button class="tperson${state.treeEdit && state.treeEdit.id === p.id ? ' on' : ''}" data-act="tree-person" data-id="${p.id}">
    <strong>${esc(p.name)}</strong>${lifeLine(p) ? `<span>${esc(lifeLine(p))}</span>` : ''}${p.birthplace ? `<span>${esc(p.birthplace)}</span>` : ''}</button>`;

  // Lays the family out oldest at the top. A couple sits side by side with their children beneath. Someone with
  // parents on both sides can only hang under one of them, so under the other they appear as "shown above".
  function treeLayout(people) {
    const by = new Map(people.map((p) => [p.id, p]));
    const hasParents = (p) => p.parents.some((id) => by.has(id));
    const connected = (p) => hasParents(p) || (p.partner && by.has(p.partner)) || people.some((c) => c.parents.includes(p.id));
    const placed = new Set();
    const node = (p, depth) => {
      placed.add(p.id);
      const partner = p.partner && by.has(p.partner) && !placed.has(p.partner) ? by.get(p.partner) : null;
      if (partner) placed.add(partner.id);
      const ids = [p.id].concat(partner ? [partner.id] : []);
      const kids = people.filter((c) => c.parents.some((x) => ids.includes(x)));
      const below = depth > 14 ? '' : kids.map((c) => (placed.has(c.id) ? `<li><span class="tref">${esc(c.name)}, shown above</span></li>` : node(c, depth + 1))).join('');
      return `<li><div class="tpair">${treeChip(p)}${partner ? treeChip(partner) : ''}</div>${below ? `<ul>${below}</ul>` : ''}</li>`;
    };
    let html = '';
    const marriedIn = (p) => p.partner && by.has(p.partner) && hasParents(by.get(p.partner));
    for (const p of people) if (connected(p) && !hasParents(p) && !marriedIn(p) && !placed.has(p.id)) html += node(p, 0);
    for (const p of people) if (connected(p) && !placed.has(p.id)) html += node(p, 0);
    return { html, loose: people.filter((p) => !placed.has(p.id)) };
  }

  // Inviting a name on the tree makes their account and ties it to that entry. Only organizers hand out links.
  function treeInvite(p) {
    const sent = state.treeInvited && state.treeInvited.id === p.id ? state.treeInvited : null;
    if (sent) return `<div class="invite"><p>${esc(p.name)} has a link now. Send it to them, and the stories, years and place on the tree are theirs when they open it.</p>
      <button class="btn small" data-act="tree-send">Send ${esc(p.name)} their link</button></div>`;
    if (p.member) return `<p class="muted invite">${esc(p.name)} is on Yesterlore.</p>`;
    if (p.diedYear) return '';
    if (!state.me.isAdmin) return `<p class="muted invite">${esc(p.name)} is not on Yesterlore yet. An organizer can invite them from here.</p>`;
    return `<div class="invite"><button class="btn small" data-act="tree-invite" data-id="${p.id}">Invite ${esc(p.name)} to Yesterlore</button></div>`;
  }

  function treeEditor(people) {
    const e = state.treeEdit;
    if (!e) return '';
    const by = new Map(people.map((p) => [p.id, p]));
    const yearBox = (name, label, v) => `<label>${label}<input name="${name}" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" value="${v || ''}" placeholder="A year, if you know it"></label>`;
    if (e.id) {
      const p = by.get(e.id);
      if (!p) return '';
      const pick = (name, label, cur) => `<label>${label}<select name="${name}"><option value="">Not on the tree</option>${people.filter((x) => x.id !== p.id).map((x) => `<option value="${x.id}" ${cur === x.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>`;
      return `<section class="card quiet" id="tree-editor"><h3>${esc(p.name)}</h3>
        <div class="row">
          ${p.parents.length < 2 ? `<button class="btn small" data-act="tree-add" data-as="parent" data-id="${p.id}">Add a parent</button>` : ''}
          ${p.partner ? '' : `<button class="btn small" data-act="tree-add" data-as="partner" data-id="${p.id}">Add a partner</button>`}
          <button class="btn small" data-act="tree-add" data-as="child" data-id="${p.id}">Add a child</button>
        </div>
        ${treeInvite(p)}
        <form id="tree-form" data-id="${p.id}" class="inset">
          ${p.member ? '' : `<label>Name<input name="name" required maxlength="60" value="${esc(p.name)}"></label>`}
          ${yearBox('bornYear', 'Born', p.bornYear)}
          <label>Where they were born<input name="birthplace" maxlength="120" value="${esc(p.birthplace)}" placeholder="A town, a country, whatever you know"></label>
          ${yearBox('diedYear', 'Died', p.diedYear)}
          <details class="earlier"><summary>Parents and partner</summary>
            ${pick('parent1', 'A parent', p.parents[0] || 0)}${pick('parent2', 'Their other parent', p.parents[1] || 0)}${pick('partner', 'Partner', p.partner || 0)}
          </details>
          <div class="row"><button class="btn primary" type="submit">Save</button><button class="link" type="button" data-act="tree-close">Close</button>
            <button class="link" type="button" data-act="person" data-id="${p.id}">See their stories</button></div>
        </form></section>`;
    }
    const to = e.to ? by.get(e.to) : null;
    const title = !to ? 'Someone new' : e.as === 'parent' ? `A parent of ${to.name}` : e.as === 'partner' ? `${to.name}'s partner` : `A child of ${to.name}`;
    return `<section class="card quiet" id="tree-editor"><h3>${esc(title)}</h3>
      <form id="tree-form" data-to="${to ? to.id : ''}" data-as="${esc(e.as || '')}">
        <label>Name<input name="name" required maxlength="60" placeholder="What the family calls them"></label>
        ${yearBox('bornYear', 'Born', '')}
        <label>Where they were born<input name="birthplace" maxlength="120" placeholder="A town, a country, whatever you know"></label>
        ${yearBox('diedYear', 'Died', '')}
        <p class="muted tip">Only the name is needed. Leave the rest blank if you are not sure.</p>
        <div class="row"><button class="btn primary" type="submit">Add to the tree</button><button class="link" type="button" data-act="tree-close">Cancel</button></div>
      </form></section>`;
  }

  function viewTree() {
    if (!state.tree) { loadTree(); return `${backHome}<p class="loading">Drawing the family tree…</p>`; }
    const people = state.tree;
    const { html, loose } = treeLayout(people);
    return `${backHome}<h1 class="hello">Family tree</h1>
      <p class="muted count">Tap anyone to add their parents, partner or children, or to fill in where and when they were born. All of it is optional, and anyone in the family can add to it.</p>
      ${treeEditor(people)}
      ${html ? `<div class="tree"><ul>${html}</ul></div>` : `<p class="muted">Nobody is on the tree yet. Tap your own name below and add a parent, a partner or a child.</p>`}
      ${loose.length ? `<h2 class="section">Not on the tree yet</h2><div class="tloose">${loose.map(treeChip).join('')}</div>` : ''}
      <p class="foot"><button class="btn" data-act="tree-add" data-as="" data-id="0">Add someone new</button></p>`;
  }

  function viewPerson() {
    const d = state.person;
    const p = d.person;
    const others = (state.family ? state.family.people : []).filter((x) => x.id !== p.id);
    return `${backHome}
      <h1 class="hello">${esc(p.name)}</h1>
      <p class="muted count">${p.relation ? esc(p.relation) + '. ' : ''}${d.told.length} told, ${d.about.length} told about ${p.member ? 'them' : esc(p.name)}.</p>
      ${state.family && state.family.aiOn && state.family.canWrite && d.count >= 3 ? `<button class="btn" data-act="builder" data-id="${p.id}">Write a story book about ${esc(p.name)}</button>` : ''}
      ${d.quotes.length ? `<h2 class="section">In the family's own words</h2>${d.quotes.slice(0, 12).map(pull).join('')}` : ''}
      ${d.told.length ? `<h2 class="section">Stories ${esc(p.name)} told</h2>${d.told.map(familyStory).join('')}` : ''}
      ${d.about.length ? `<h2 class="section">Stories about ${esc(p.name)}</h2>${d.about.map(familyStory).join('')}` : ''}
      ${!d.count ? '<section class="card quiet"><p>No stories yet. They will gather here as the family answers.</p></section>' : ''}
      ${state.me.isAdmin ? `<details class="card quiet"><summary>Fix this entry</summary>
        <form id="fix-subject" data-id="${p.id}">
          ${p.member ? '' : `<label>Name<input name="name" value="${esc(p.name)}" required maxlength="60"></label>`}
          <label>Who they are<input name="relation" value="${esc(p.relation)}" maxlength="80" placeholder="Guido's grandmother"></label>
          <button class="btn" type="submit">Save</button></form>
        ${p.member || !others.length ? '' : `<form id="merge-subject" data-id="${p.id}">
          <label>Same person as someone else on the list? Combine into<select name="into">${others.map((o) => `<option value="${o.id}">${esc(o.name)}</option>`).join('')}</select></label>
          <button class="btn" type="submit">Combine</button></form>`}</details>` : ''}`;
  }

  function viewQuotes() {
    const qs = state.quotes;
    if (!qs) { api('/api/family/quotes').then((d) => { state.quotes = d.quotes; if (state.tab === 'family') render(); }).catch((e) => flash(e.message)); return '<p class="loading">Gathering quotes…</p>'; }
    return `${backHome}<h1 class="hello">In their own words</h1>
      <p class="muted count">Every line here is copied word for word from the answer it came from.</p>
      ${qs.length ? qs.map(pull).join('') : '<section class="card quiet"><p>Quotes appear here as stories are read.</p></section>'}`;
  }

  function viewBuilder() {
    const w = state.bookWork;
    if (w) {
      return `<h1 class="hello">${esc(w.title || 'Planning your book')}</h1>
        <section class="card"><p class="working">${w.error ? '' : w.chapters ? `Writing chapter ${Math.min(w.written + 1, w.chapters)} of ${w.chapters}…` : 'Reading the stories and planning the chapters…'}</p>
          ${w.error ? `<p class="error">${esc(w.error)}</p><div class="row">${w.id ? '<button class="btn primary" data-act="book-continue">Keep writing</button>' : ''}<button class="btn" data-act="family-home">Back to the family</button></div>`
            : '<p class="muted">This takes a few minutes. Keep this page open; what is written so far is saved as it goes.</p>'}</section>`;
    }
    const people = state.family ? state.family.people.filter((p) => p.told + p.mentioned >= 3) : [];
    const lengths = (state.family && state.family.lengths) || { short: 'Short', medium: 'Medium', long: 'Long' };
    return `${backHome}<h1 class="hello">Write a family story book</h1>
      <form id="book" class="card">
        <fieldset><legend>How long</legend><div class="choices">${Object.entries(lengths).map(([key, label]) => `<label class="choice"><input type="radio" name="length" value="${key}" ${key === 'medium' ? 'checked' : ''}><span>${esc(label)}</span></label>`).join('')}</div></fieldset>
        <label>Who it is for<select name="audience">${AUDIENCES.map(([key, label]) => `<option value="${key}">${esc(label)}</option>`).join('')}<option value="custom">Someone else (describe below)</option></select></label>
        <label id="custom-audience" hidden>Describe the readers<input name="custom" maxlength="120" placeholder="My cousins in Puerto Rico"></label>
        <label>Who it is about<select name="subject"><option value="">The whole family</option>${people.map((p) => `<option value="${p.id}" ${state.fview.id === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
        <label>Central theme, if you have one<input name="theme" maxlength="160" placeholder="Leaving home, kitchens, hard work, first loves"></label>
        <button class="btn primary" type="submit">Write the book</button>
        <p class="muted tip">The book uses only what your family said. Direct quotes are checked word for word, and your original answers are never changed.</p>
      </form>`;
  }

  // Checked quotes arrive marked [[Q:answer number]]words[[/Q]].
  function chapterHtml(text, sources, plain) {
    const paras = String(text).split(/\n{2,}/).map((para) => esc(para).replace(/\[\[Q:(\d+)\]\]([\s\S]*?)\[\[\/Q\]\]/g, (all, id, words) => {
      const src = sources && sources[id];
      return plain ? `“${words}”` : `<q class="said"${src ? ` title="${esc(src.teller)}, in their own words"` : ''}>${words}</q>`;
    }).replace(/\n/g, '<br>'));
    return paras.map((x) => `<p>${x}</p>`).join('');
  }

  function viewBook() {
    const b = state.book;
    if (!b) return '<p class="loading">Opening the book…</p>';
    const unfinished = b.chapters.length < b.planned.length;
    return `${backHome}
      <article class="book">
        <h1 class="booktitle">${esc(b.title)}</h1>
        <p class="muted">Written from ${esc(state.me.family)}'s own answers, ${esc(niceDayYear(b.made.slice(0, 10)))}. <span class="said">Highlighted lines</span> are their exact words.</p>
        ${b.chapters.map((c) => `<section><h2>${esc(c.title)}</h2>${chapterHtml(c.body, b.sources)}</section>`).join('')}
      </article>
      ${unfinished ? `<section class="card"><p>${b.chapters.length} of ${b.planned.length} chapters are written.</p>${state.me.isAdmin ? '<button class="btn primary" data-act="book-continue">Keep writing</button>' : ''}</section>` : ''}
      <div class="row bookactions"><button class="btn" data-act="book-print">Print, or save as a PDF</button><button class="btn" data-act="book-download">Download this book</button></div>`;
  }

  // The printed edition: a title page, a list of chapters, each chapter on a fresh page with the photos that go
  // with it, and a closing note on how it was made. It is laid out in a part of this page that only a printer
  // (or "Save as PDF") sees, so it works from a home-screen app where new windows are not allowed.
  function bookPrint(b, family) {
    const pics = b.sourcePhotos || {};
    const chapters = b.chapters.map((c, i) => {
      const ids = [...new Set([...String(c.body).matchAll(/\[\[Q:(\d+)\]\]/g)].map((m) => m[1]))];
      const voices = [...new Set(ids.map((id) => b.sources[id] && b.sources[id].teller).filter(Boolean))];
      const photos = ids.flatMap((id) => (pics[id] || []).map((url) => ({ url, teller: b.sources[id] ? b.sources[id].teller : '' }))).slice(0, 6);
      return `<section class="pchapter"><p class="pnum">Chapter ${i + 1}</p><h2>${esc(c.title)}</h2>${chapterHtml(c.body, b.sources, true)}
        ${photos.length ? `<div class="pphotos">${photos.map((ph) => `<figure><img src="${esc(ph.url)}" alt=""><figcaption>${ph.teller ? 'From ' + esc(ph.teller) : ''}</figcaption></figure>`).join('')}</div>` : ''}
        ${voices.length ? `<p class="pvoices">In the words of ${esc(listNames(voices))}.</p>` : ''}</section>`;
    }).join('');
    return `<section class="ptitle"><h1>${esc(b.title)}</h1><p>${esc(family)}</p><p class="pdate">${esc(niceDayYear(b.made.slice(0, 10)))}</p></section>
      ${b.chapters.length > 1 ? `<section class="pcontents"><h2>Chapters</h2><ol>${b.chapters.map((c) => `<li>${esc(c.title)}</li>`).join('')}</ol></section>` : ''}
      ${chapters}
      <section class="pend"><p>This book was written from ${esc(family)}'s own answers on Yesterlore. Every line in quotation marks is someone's exact words, checked against what they said. The original answers and recordings are kept as they were told.</p></section>`;
  }
  async function printBook() {
    let el = document.getElementById('print');
    if (!el) { el = document.createElement('div'); el.id = 'print'; document.body.appendChild(el); }
    el.innerHTML = bookPrint(state.book, state.me.family);
    // Wait for the photos, so none print as an empty box. A photo that will not load is left out.
    await Promise.all([...el.querySelectorAll('img')].map((img) => new Promise((done) => {
      const drop = () => { const fig = img.closest('figure'); if (fig) fig.remove(); done(); };
      if (img.complete) return img.naturalWidth ? done() : drop();
      img.onload = done; img.onerror = drop; setTimeout(done, 8000);
    })));
    window.print();
  }

  // A book as one file that opens anywhere, used for the download and inside the backup.
  function bookFile(b, family) {
    const chapters = b.chapters.map((c) => `<section><h2>${esc(c.title)}</h2>${chapterHtml(c.body !== undefined ? c.body : c.text, b.sources, true)}</section>`).join('');
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(b.title)}</title>
<style>body{font:19px/1.65 "Iowan Old Style",Georgia,"Times New Roman",serif;max-width:660px;margin:48px auto;padding:0 22px;color:#2b1238;background:#fff}h1{font-size:40px;line-height:1.05;font-weight:600;letter-spacing:-0.04em;margin:0 0 12px}h2{font-size:24px;line-height:1.2;font-weight:600;letter-spacing:-0.03em;margin:48px 0 12px;padding-top:28px;border-top:1px solid #eaeaea}.note{color:#666;font:16px/1.5 -apple-system,"Segoe UI",Arial,sans-serif}p{margin:0 0 18px}@media print{body{margin:0;max-width:none}h2{break-after:avoid}}</style></head>
<body><h1>${esc(b.title)}</h1><p class="note">Written from ${esc(family)}'s own answers on Yesterlore. Lines in quotation marks are their exact words.</p>${chapters}</body></html>`;
  }

  async function openBook(id) {
    state.book = null; state.fview = { kind: 'book', id }; render(); window.scrollTo(0, 0);
    try { state.book = await api('/api/books/' + id); } catch (err) { state.fview = { kind: 'home' }; flash(err.message); return; }
    render();
  }

  // Chapters are written one request at a time, so a dropped connection loses at most the chapter in progress.
  async function writeBook(id, title) {
    state.fview = { kind: 'builder' };
    state.bookWork = { id, title, written: 0, chapters: 0, error: '' };
    try {
      const first = await api('/api/books/' + id);
      state.bookWork.written = first.chapters.length; state.bookWork.chapters = first.planned.length; state.bookWork.title = first.title;
      render();
      while (state.bookWork.written < state.bookWork.chapters) {
        const out = await api('/api/books/' + id + '/write', { method: 'POST', json: {} });
        state.bookWork.written = out.written; state.bookWork.chapters = out.chapters;
        const el = app.querySelector('.working');
        if (el && state.tab === 'family') el.textContent = out.done ? 'Finishing…' : `Writing chapter ${Math.min(out.written + 1, out.chapters)} of ${out.chapters}…`;
        if (out.done) break;
      }
      state.bookWork = null; state.family = null;
      await openBook(id);
    } catch (err) {
      state.bookWork.error = (err.offline ? 'The connection dropped. ' : err.message + ' ') + 'What is written so far is saved.';
      state.family = null;
      if (state.tab === 'family') render();
    }
  }

  function downloadFile(name, text, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }

  /* ---------- Settings ---------- */

  function viewSettings() {
    const me = state.me;
    const hours = Array.from({ length: 24 }, (_, h) => `<option value="${h}" ${h === me.notifyHour ? 'selected' : ''}>${esc(hourLabel(h))}</option>`).join('');
    let reminders;
    if (state.pushOn) {
      reminders = `<p class="saved">Reminders are on for this device.</p>
        <div class="row"><button class="btn" data-act="push-test">Send me a test</button><button class="btn" data-act="push-off">Turn off on this device</button></div>`;
    } else {
      reminders = reminderCard().replace('class="card quiet"', 'class="inset"') || '<p class="muted">This browser cannot show reminders.</p>';
    }
    const backup = state.backup
      ? `<p class="working">Gathering ${state.backup.done} of ${state.backup.total} recordings…</p>`
      : `<button class="btn" data-act="backup">${me.isAdmin ? 'Download a backup of the whole family' : 'Download my stories'}</button>`;
    let organizer = '';
    if (me.isAdmin) {
      if (!state.people) { loadPeople(); organizer = '<section class="card"><h2>Family</h2><p class="loading">Loading…</p></section>'; }
      else {
        organizer = `<section class="card"><h2>Family</h2>
          <p class="muted">Each person has a private link. Send it to them once; it signs them in on their phone.</p>
          <ul class="people">${state.people.map((p) => `
            <li>
              <div><strong>${esc(p.name)}</strong>${p.you ? ' (you)' : ''}${p.isAdmin ? ', organizer' : ''}
                <span class="muted">${p.answers} ${p.answers === 1 ? 'answer' : 'answers'}, ${p.lastSeen ? 'has signed in' : 'has not opened their link yet'}${p.reminders ? ', reminders on' : ''}</span></div>
              <div class="row">
                <button class="btn small" data-act="share" data-id="${p.id}">Send link</button>
                <button class="link" data-act="relink" data-id="${p.id}">New link</button>
                ${p.hasPassword && !p.you ? `<button class="link" data-act="clear-pw" data-id="${p.id}">Clear password</button>` : ''}
                ${p.you ? '' : `<button class="link" data-act="organizer" data-id="${p.id}">${p.isAdmin ? 'Remove as organizer' : 'Make organizer'}</button>
                <button class="link danger" data-act="remove" data-id="${p.id}">Remove</button>`}
              </div>
            </li>`).join('')}</ul>
          <form id="add-person" class="row add">
            <label class="grow">Add a family member<input name="name" required maxlength="60" placeholder="First name" autocomplete="off"></label>
            <button class="btn primary" type="submit">Add</button>
          </form>
          <p class="muted tip">A second organizer can send links and download backups if you are not around. If you ever lose your own link, your family's recovery code signs you back in.</p>
          <button class="link" data-act="new-recovery">Make a new recovery code</button>
          ${(state.ownerResets || []).length ? `<p class="muted tip">New links made by the person who runs Yesterlore, at an organizer's request:</p>
            <ul class="steps muted">${state.ownerResets.map((r) => `<li>${esc(r.name)}, ${esc(new Date(r.at.replace(' ', 'T') + 'Z').toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }))}</li>`).join('')}</ul>` : ''}</section>`;
      }
    }
    if (state.recovery) return `<h1 class="hello">Settings</h1>${recoveryCard(state.recovery, 'Done')}`;
    return `<h1 class="hello">Settings</h1>
      <section class="card"><h2>You</h2>
        <form id="profile">
          <label>Your name<input name="name" value="${esc(me.name)}" required maxlength="60" autocomplete="given-name"></label>
          <label>Daily question arrives at<select name="hour">${hours}</select></label>
          <button class="btn primary" type="submit">Save</button>
        </form></section>
      <section class="card"><h2>Signing in on another device</h2>
        <p>One link works for the whole family. Send it to everyone: they open it and tap their name. Typing the code at yesterlore.com does the same.</p>
        <p class="code">${esc(me.familyCode || '')}</p>
        <div class="row">
          <button class="btn small" data-act="share-code">Send the family link</button>
          <button class="btn small" data-act="scan-code">${state.scan ? 'Hide the code to scan' : 'Show a code to scan'}</button>
          ${me.isAdmin ? '<button class="link" data-act="new-code">Change the code</button>' : ''}
        </div>
        ${state.scan ? `<div class="scan"><div class="scan-code" role="img" aria-label="A code to scan that opens your family's Yesterlore">${state.scan}</div>
          <p class="muted">Sitting together? Point the other phone's camera here. It opens Yesterlore at "tap your name". This square is your family's link, so only show it to family.</p></div>` : ''}
        <form id="set-password" class="inset">
          <h3>${me.hasPassword ? 'Your password' : me.isAdmin ? 'Choose your password' : 'Add a password (optional)'}</h3>
          <p class="${me.isAdmin && !me.hasPassword ? 'error' : 'muted'}">${me.hasPassword ? 'After you tap your name, Yesterlore asks for this password.'
            : me.isAdmin ? 'Organizers need a password to sign in with the family code, because you can change the family and download everything. Until you choose one, only your private link works.'
            : 'Without one, anyone who has your family code can tap your name. With one, only you can.'}</p>
          <input type="text" name="username" autocomplete="username" value="${esc(me.name + ' (' + me.family + ')')}" hidden>
          <label>${me.hasPassword ? 'New password' : 'Password'}<input name="password" type="password" required minlength="8" autocomplete="new-password" placeholder="At least 8 characters"></label>
          <div class="row"><button class="btn primary" type="submit">${me.hasPassword ? 'Change password' : 'Save password'}</button>
            ${me.hasPassword && !me.isAdmin ? '<button class="link danger" type="button" data-act="drop-password">Remove my password</button>' : ''}</div>
        </form></section>
      <section class="card"><h2>Daily reminder</h2>${reminders}</section>
      <section class="card"><h2>Keep a copy</h2>
        <p class="muted">One file with ${me.isAdmin ? "everyone's" : 'your'} words and recordings, readable without Yesterlore. Best done on a computer or on Wi-Fi.</p>
        ${backup}</section>
      <section class="card"><h2>Your link</h2>
        <p class="muted">This link is how you sign in. Use it to open Yesterlore on a new phone.</p>
        <button class="btn" data-act="my-link">Send my link to myself</button></section>
      ${organizer}
      <p class="foot"><button class="link" data-act="welcome">How Yesterlore works</button></p>
      <p class="foot">${promiseLink}</p>`;
  }

  async function loadPeople() {
    try { const got = await api('/api/people'); state.people = got.people; state.ownerResets = got.ownerResets || []; } catch (err) { state.people = []; flash(err.message); }
    if (state.tab === 'settings') render();
  }

  async function shareText(text, copied) {
    if (navigator.share) {
      try { await navigator.share({ text }); return; } catch (err) { if (err && err.name === 'AbortError') return; }
    }
    try { await navigator.clipboard.writeText(text); flash(copied); }
    catch (err) { window.prompt('Copy this:', text); }
  }

  const shareLink = (p) => shareText(
    `Hi ${p.name}, here is your private Yesterlore link. Open it on your phone to answer one question a day about your life: ${p.link}`,
    'Copied. Paste it into a text message to ' + p.name + '.');

  /* ---------- keeping a copy: one zip file, built on this device ---------- */

  const crcTable = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    return t;
  })();
  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  // A plain zip with nothing compressed (audio is already compressed), so any computer can open it.
  async function buildZip(files) {
    if (files.length > 65000) throw new Error('This backup has too many files for one download.');
    const enc = new TextEncoder();
    const now = new Date();
    const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    const parts = [];
    const central = [];
    let offset = 0;
    for (const f of files) {
      const data = new Uint8Array(await f.blob.arrayBuffer());
      const name = enc.encode(f.name);
      const crc = crc32(data);
      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true);
      local.setUint16(8, 0, true); local.setUint16(10, time, true); local.setUint16(12, date, true);
      local.setUint32(14, crc, true); local.setUint32(18, data.length, true); local.setUint32(22, data.length, true);
      local.setUint16(26, name.length, true); local.setUint16(28, 0, true);
      parts.push(local.buffer, name, f.blob);
      const cd = new DataView(new ArrayBuffer(46));
      cd.setUint32(0, 0x02014b50, true); cd.setUint16(4, 20, true); cd.setUint16(6, 20, true); cd.setUint16(8, 0x0800, true);
      cd.setUint16(10, 0, true); cd.setUint16(12, time, true); cd.setUint16(14, date, true);
      cd.setUint32(16, crc, true); cd.setUint32(20, data.length, true); cd.setUint32(24, data.length, true);
      cd.setUint16(28, name.length, true); cd.setUint32(42, offset, true);
      central.push(cd.buffer, name);
      offset += 30 + name.length + data.length;
      if (offset > 0xfff00000) throw new Error('This backup is larger than one download can hold. Ask for it to be split by year.');
    }
    const cdSize = central.reduce((n, p) => n + (p.byteLength || p.length), 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
    end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
    return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
  }

  // A page that reads like a book and plays the recordings from the folder beside it.
  const backupTree = (data) => (data.tree && data.tree.length ? `<section><h2>Family tree</h2><ul>${data.tree.map((t) => `<li><strong>${esc(t.name)}</strong>${[
      t.bornYear ? 'born ' + t.bornYear : '', t.birthplace ? 'in ' + esc(t.birthplace) : '', t.diedYear ? 'died ' + t.diedYear : '',
      t.parents.length ? 'child of ' + t.parents.map(esc).join(' and ') : '', t.partner ? 'partner of ' + esc(t.partner) : ''].filter(Boolean).map((x) => ', ' + x).join('')}</li>`).join('')}</ul></section>` : '');
  function backupPage(data) {
    const byPerson = new Map();
    for (const a of data.answers) { if (!byPerson.has(a.person)) byPerson.set(a.person, []); byPerson.get(a.person).push(a); }
    const body = [...byPerson].map(([person, answers]) => `<section><h2>${esc(person)}</h2>${answers.map((a) => `
      <article><p class="meta">${esc(a.track)}, ${esc(niceDayYear(a.day))}</p><h3>${esc(a.question)}</h3>
      ${a.recordedBy || a.askedBy ? `<p class="meta">${[a.askedBy ? 'Asked by ' + esc(a.askedBy) : '', a.recordedBy ? 'Recorded by ' + esc(a.recordedBy) : ''].filter(Boolean).join('. ')}</p>` : ''}
      ${(a.photos || []).map((ph) => `<p><img src="${esc(ph.file)}" alt="" style="max-width:100%;height:auto"></p>`).join('')}
      ${a.recordings.map((r) => `<audio controls preload="none" src="${esc(r.file)}"></audio>`).join('')}
      ${a.words ? `<p>${esc(a.words).replace(/\n/g, '<br>')}</p>` : ''}</article>`).join('')}</section>`).join('');
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(data.family)} · Yesterlore</title>
<style>body{font:19px/1.6 -apple-system,"Segoe UI",Roboto,Arial,sans-serif;max-width:720px;margin:40px auto;padding:0 20px;color:#2b1238;background:#fff}h1{font-size:38px;font-weight:600;letter-spacing:-0.04em;margin-bottom:6px}h2{font-size:26px;font-weight:600;letter-spacing:-0.03em;margin-top:56px}h3{font-size:22px;line-height:1.25;font-weight:600;letter-spacing:-0.03em;margin:4px 0 10px}article{margin:0;padding:30px 0;border-top:1px solid #eaeaea}.meta{color:#666;font-size:16px;margin:0}audio{width:100%;margin:8px 0}</style></head>
<body><h1>${esc(data.family)}</h1><p class="meta">Saved from Yesterlore on ${esc(new Date(data.exportedAt).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' }))}</p>${backupTree(data)}${body}</body></html>`;
  }

  async function downloadBackup() {
    if (state.backup) return;
    try {
      const data = await api('/api/export');
      const recordings = data.answers.flatMap((a) => a.recordings.concat(a.photos || []));
      state.backup = { done: 0, total: recordings.length };
      render();
      const files = [];
      const missing = [];
      for (const r of recordings) {
        try {
          const res = await fetch(new URL(r.url).pathname, { credentials: 'same-origin' });
          if (!res.ok) throw new Error('missing');
          files.push({ name: r.file, blob: await res.blob() });
        } catch (e) { missing.push(r.file); }
        state.backup.done++;
        const el = app.querySelector('.working');
        if (el && state.tab === 'settings') el.textContent = `Gathering ${state.backup.done} of ${state.backup.total} recordings and photos…`;
      }
      const text = (s, type) => new Blob([s], { type });
      const readme = `Yesterlore backup for ${data.family}, saved ${data.exportedAt}.\n\n` +
        `stories.html   open this in any browser to read and listen\nstories.json   the same content as data: earlier versions of the words, untouched machine transcripts, who each story is about, checked quotes, and story books\naudio/         every recording, including earlier takes\nbooks/         every story book, each a page that opens in any browser\n` +
        (missing.length ? `\nThese recordings could not be fetched and are NOT in this backup:\n${missing.join('\n')}\n` : '');
      files.unshift(
        { name: 'READ ME.txt', blob: text(readme, 'text/plain') },
        { name: 'stories.html', blob: text(backupPage(data), 'text/html') },
        { name: 'stories.json', blob: text(JSON.stringify(data, null, 2), 'application/json') },
        ...(data.books || []).map((b) => ({ name: b.file, blob: text(bookFile(b, data.family), 'text/html') })));
      const zip = await buildZip(files);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(zip);
      a.download = `yesterlore-backup-${new Date().toISOString().slice(0, 10)}.zip`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      state.backup = null;
      flash(missing.length ? `Backup made, but ${missing.length} recordings could not be fetched. They are listed in the READ ME file.` : 'Your backup is downloading.');
    } catch (err) {
      state.backup = null;
      flash(err.message);
    }
  }

  /* ---------- reminders on this device ---------- */

  function keyBytes(b64) {
    const s = atob(b64.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64.length % 4)) % 4));
    return Uint8Array.from(s, (c) => c.charCodeAt(0));
  }

  async function pushOn() {
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') return flash('Reminders were not allowed. You can turn them on later in Settings.');
      const reg = await navigator.serviceWorker.ready;
      const sub = (await reg.pushManager.getSubscription()) ||
        (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(state.me.vapidKey) }));
      await api('/api/push/subscribe', { method: 'POST', json: { endpoint: sub.endpoint, tz: tzNow() } });
      state.pushOn = true;
      state.people = null;
      flash('Reminders are on. Your question will arrive at ' + hourLabel(state.me.notifyHour) + '.');
    } catch (err) {
      flash('We could not turn on reminders on this device. ' + (err && err.message ? err.message : ''));
    }
  }

  async function pushOff() {
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) { await api('/api/push/unsubscribe', { method: 'POST', json: { endpoint: sub.endpoint } }); await sub.unsubscribe(); }
      state.pushOn = false;
      state.people = null;
      flash('Reminders are off on this device.');
    } catch (err) { flash(err.message); }
  }

  /* ---------- events ---------- */

  app.addEventListener('change', async (e) => {
    if (e.target.dataset && e.target.dataset.photo && e.target.files && e.target.files[0]) {
      const id = Number(e.target.dataset.photo);
      const label = e.target.closest('label');
      if (label) label.firstChild.textContent = 'Adding…';
      try {
        const blob = await shrinkPhoto(e.target.files[0]);
        const out = await api('/api/answers/' + id + '/photo', { method: 'PUT', raw: blob, type: 'image/jpeg' });
        setPhotos(id, out.photos);
      } catch (err) { flash(err.message); }
      return;
    }
    if (e.target.name === 'audience') { const c = document.getElementById('custom-audience'); if (c) c.hidden = e.target.value !== 'custom'; }
    if (e.target.id === 'code-saved') document.getElementById('code-done').disabled = !e.target.checked;
  });

  app.addEventListener('click', async (e) => {
    if (e.target.id === 'copy-code') {
      try { await navigator.clipboard.writeText(shownCode); e.target.textContent = 'Copied'; }
      catch (err) { window.prompt('Copy this code:', shownCode); }
      return;
    }
    if (e.target.id === 'code-done') { const next = afterCode; shownCode = ''; afterCode = null; if (next) next(); return; }
    const tab = e.target.closest('[data-tab]');
    if (tab) {
      if (state.rec.phase === 'recording') return flash('Stop your recording first.');
      keepDraft();
      if (tab.dataset.tab === 'family' && state.tab === 'family' && !state.bookWork) state.fview = { kind: 'home' };
      state.tab = tab.dataset.tab;
      state.editing = null;
      render();
      window.scrollTo(0, 0);
      return;
    }
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    const id = Number(btn.dataset.id);
    try {
      if (act === 'welcome-done') { try { localStorage.setItem(welcomeKey(), '1'); } catch (e2) {} state.welcome = false; state.tab = 'today'; render(); window.scrollTo(0, 0); return; }
      if (act === 'welcome') { state.welcome = true; render(); window.scrollTo(0, 0); return; }
      if (act === 'record') return startRecording();
      if (act === 'stop') return stopRecording(false);
      if (act === 'cancel-rec') return stopRecording(true);
      if (act === 'save') return saveAnswer();
      if (act === 'flush') { await flushOutbox(); if (state.waiting) flash('Still no connection. Your recording stays safe on this phone.'); return; }
      if (act === 'swap') {
        const old = state.today.prompt.id;
        state.today = await api('/api/today/swap' + forQ('?'), { method: 'POST', json: {} });
        drafts.clear(old); state.draft = null;
        return render();
      }
      if (act === 'more') { keepDraft(); state.today = await api('/api/today/more' + forQ('?'), { method: 'POST', json: {} }); state.draft = null; render(); window.scrollTo(0, 0); return; }
      if (act === 'skip') { state.today = await api('/api/today/skip' + forQ('?'), { method: 'POST', json: {} }); return render(); }
      if (act === 'unskip') { state.today = await api('/api/today/skip' + forQ('?'), { method: 'POST', json: { undo: true } }); return render(); }
      if (act === 'push-on') { await pushOn(); return render(); }
      if (act === 'push-off') { await pushOff(); return render(); }
      if (act === 'push-test') { const r = await api('/api/push/test', { method: 'POST', json: {} }); return flash(r.delivered ? 'Sent. It should appear in a moment.' : 'The test could not be delivered. Try turning reminders off and on again.'); }
      if (act === 'backup') return downloadBackup();
      if (act === 'family-home') { state.fview = { kind: 'home' }; state.bookWork = null; if (!state.family) loadFamily(true); render(); return window.scrollTo(0, 0); }
      if (act === 'person') return openPerson(id);
      if (act === 'quotes') { state.fview = { kind: 'quotes' }; render(); return window.scrollTo(0, 0); }
      if (act === 'builder') { state.fview = { kind: 'builder', id: id || 0 }; state.bookWork = null; render(); return window.scrollTo(0, 0); }
      if (act === 'book') return openBook(id);
      if (act === 'book-continue') return writeBook(state.bookWork ? state.bookWork.id : state.book.id, state.bookWork ? state.bookWork.title : state.book.title);
      if (act === 'book-download') return downloadFile(state.book.title.replace(/[^\w ]+/g, '').trim().replace(/ +/g, '-') + '.html', bookFile(state.book, state.me.family), 'text/html');
      if (act === 'book-print') return printBook();
      if (act === 'tab-today') { state.tab = 'today'; render(); return window.scrollTo(0, 0); }
      if (act === 'add-about' || act === 'not-about') {
        let payload;
        if (act === 'add-about') {
          const name = (window.prompt('Who is this story about? Type their name.') || '').trim();
          if (!name) return;
          payload = { name };
        } else payload = { subjectId: Number(btn.dataset.who), remove: true };
        await api('/api/answers/' + id + '/people', { method: 'POST', json: payload });
        state.family = await api('/api/family');
        if (state.fview.kind === 'person') await openPerson(state.fview.id, true);
        return render();
      }
      if (act === 'scan-code') {
        if (state.scan) { state.scan = ''; return render(); }
        try { state.scan = await scanCode(familyLink()); } catch (err) { return flash('The code could not be drawn on this phone. Send the family link instead.'); }
        return render();
      }
      if (act === 'share-code') return shareText(
        `Our family's Yesterlore: open ${familyLink()} and tap your name. That is all. (Or go to yesterlore.com and enter our family code, ${state.me.familyCode}.)`,
        'Copied. Paste it into a message.');
      if (act === 'share-steps') return shareText(
        `How I sign in to our family's Yesterlore on any device: open ${familyLink()} (or go to yesterlore.com and enter the family code ${state.me.familyCode}), tap my name (${state.me.name}), and enter my password.`,
        'Copied. Paste it into a note or a message to yourself.');
      if (act === 'setup-finish') { state.setupDone = false; state.tab = 'today'; render(); return window.scrollTo(0, 0); }
      if (act === 'new-code') {
        if (!window.confirm('Change the family code? The old code and the old family link stop working. Nobody already signed in is affected, but tell the family the new one.')) return;
        state.me.familyCode = (await api('/api/family/access-code', { method: 'POST', json: {} })).accessCode;
        return flash('Your family has a new code.');
      }
      if (act === 'drop-password') { await api('/api/me/password', { method: 'POST', json: { remove: true } }); state.me.hasPassword = false; return flash('Your password was removed.'); }
      if (act === 'tree') { state.fview = { kind: 'tree' }; state.treeEdit = null; state.tab = 'family'; state.setupDone = false; render(); return window.scrollTo(0, 0); }
      if (act === 'tree-person') { state.treeEdit = { id }; render(); const box = document.getElementById('tree-editor'); if (box) box.scrollIntoView({ block: 'start', behavior: 'smooth' }); return; }
      if (act === 'tree-add') { state.treeEdit = { to: id || 0, as: btn.dataset.as || '' }; render(); const box = document.querySelector('#tree-form input[name=name]'); if (box) box.focus(); return; }
      if (act === 'tree-close') { state.treeEdit = null; return render(); }
      if (act === 'tree-invite') {
        let r = await api('/api/family/tree/person/' + id + '/invite', { method: 'POST', json: {} });
        if (r.ask === 'member') {
          if (!window.confirm(`Someone called ${r.name} already signs in to your family.\n\nIf this is the same person, press Cancel, then open "See their stories" here and combine this entry into them.\n\nIf this is a different ${r.name}, press OK to invite them.`)) return;
          r = await api('/api/family/tree/person/' + id + '/invite', { method: 'POST', json: { separate: true } });
        }
        state.treeInvited = { id, name: r.name, link: r.link };
        state.people = null;
        await loadTree(); render();
        return shareLink(state.treeInvited);
      }
      if (act === 'tree-send' && state.treeInvited) return shareLink(state.treeInvited);
      if (act === 'tree-later') { try { localStorage.setItem('yl-tree-later-' + state.me.id, '1'); } catch (e2) {} return render(); }
      if (act === 'for-pick') { state.forPick = true; render(); if (!state.tellers) { await loadTellers(); render(); } return; }
      if (act === 'for-cancel') { state.forPick = false; return render(); }
      if (act === 'for-set' || act === 'for-clear') {
        keepDraft();
        state.forId = act === 'for-set' ? Number(btn.dataset.id) : 0;
        state.forName = act === 'for-set' ? btn.dataset.name : '';
        state.forPick = false; state.draft = null;
        await loadToday(); render(); return window.scrollTo(0, 0);
      }
      if (act === 'photo-remove') {
        if (!window.confirm('Take this photo off the story? The story keeps everything else.')) return;
        const out = await api('/api/photos/' + btn.dataset.id + '/remove', { method: 'POST', json: {} });
        return setPhotos(Number(btn.dataset.answer), out.photos);
      }
      if (act === 'to-settings') { state.tab = 'settings'; render(); return window.scrollTo(0, 0); }
      if (act === 'new-recovery') {
        if (!window.confirm("Make a new recovery code for your family? The old code will stop working.")) return;
        state.recovery = (await api('/api/family/recovery', { method: 'POST', json: {} })).recoveryCode;
        render();
        wireRecoveryCard(state.recovery, () => { state.recovery = ''; render(); });
        return window.scrollTo(0, 0);
      }
      if (act === 'my-link') return shareText(`My Yesterlore link (keep this private): ${state.me.link}`, 'Copied. Paste it somewhere safe, like a note to yourself.');
      if (act === 'edit') { state.editing = id; return render(); }
      if (act === 'edit-cancel') { state.editing = null; return render(); }
      if (act === 'edit-save') {
        const text = document.getElementById('edit-' + id).value.trim();
        await api('/api/answers/' + id, { method: 'PATCH', json: { body: text } });
        const s = state.stories.find((x) => x.id === id); if (s) s.body = text;
        state.editing = null;
        if (state.today && state.today.answer && state.today.answer.id === id) await loadToday();
        return flash('Saved.');
      }
      const person = state.people && state.people.find((p) => p.id === id);
      if (act === 'share' && person) return shareLink(person);
      if (act === 'clear-pw' && person) {
        if (!window.confirm(`Clear ${person.name}'s password? They will sign in by tapping their name until they choose a new one.`)) return;
        await api('/api/people/' + id + '/password/clear', { method: 'POST', json: {} });
        state.people = null; return flash(`${person.name}'s password was cleared.`);
      }
      if (act === 'relink' && person) {
        if (!window.confirm(`Make a new link for ${person.name}? Their old link will stop working, and they will need the new one to sign in again.`)) return;
        const r = await api('/api/people/' + id + '/relink', { method: 'POST', json: {} });
        person.link = r.link;
        if (person.you) state.me.link = r.link;
        render();
        return shareLink(person);
      }
      if (act === 'organizer' && person) {
        const on = !person.isAdmin;
        if (on && !window.confirm(`Make ${person.name} an organizer? They will be able to see everyone's links, add and remove people, and download the whole family's backup.`)) return;
        await api('/api/people/' + id + '/organizer', { method: 'POST', json: { on } });
        state.people = null;
        return render();
      }
      if (act === 'remove' && person) {
        if (!window.confirm(`Remove ${person.name}? Their link will stop working. Their answers and recordings are kept.`)) return;
        await api('/api/people/' + id, { method: 'DELETE' });
        state.people = null;
        return render();
      }
    } catch (err) { flash(err.message); }
  });

  app.addEventListener('submit', async (e) => {
    if (e.target.id === 'profile') {
      e.preventDefault();
      const f = new FormData(e.target);
      try {
        const name = String(f.get('name')).trim();
        const notifyHour = Number(f.get('hour'));
        await api('/api/me', { method: 'POST', json: { name, notifyHour } });
        state.me.name = name || state.me.name;
        state.me.notifyHour = notifyHour;
        state.people = null;
        flash('Saved.');
      } catch (err) { flash(err.message); }
    }
    if (e.target.id === 'add-subject') {
      e.preventDefault();
      const name = String(new FormData(e.target).get('name')).trim();
      try { const out = await api('/api/family/people', { method: 'POST', json: { name } }); state.family = null; await openPerson(out.id); }
      catch (err) { flash(err.message); }
    }
    if (e.target.id === 'fix-subject' || e.target.id === 'merge-subject') {
      e.preventDefault();
      const f = new FormData(e.target);
      const id = Number(e.target.dataset.id);
      try {
        if (e.target.id === 'merge-subject') {
          const into = Number(f.get('into'));
          const target = state.family.people.find((x) => x.id === into);
          if (!window.confirm(`Combine ${state.person.person.name} into ${target ? target.name : 'that person'}? Their stories will all appear under ${target ? target.name : 'that person'}.`)) return;
          const out = await api('/api/family/people/' + id, { method: 'POST', json: { into } });
          state.family = await api('/api/family');
          await openPerson(out.id);
        } else {
          await api('/api/family/people/' + id, { method: 'POST', json: { name: f.get('name') || undefined, relation: f.get('relation') } });
          state.family = await api('/api/family');
          await openPerson(id);
          flash('Saved.');
        }
      } catch (err) { flash(err.message); }
    }
    if (e.target.id === 'book') {
      e.preventDefault();
      const f = new FormData(e.target);
      const audience = f.get('audience') === 'custom' ? String(f.get('custom') || '').trim() || 'family' : f.get('audience');
      state.bookWork = { id: 0, title: '', written: 0, chapters: 0, error: '' };
      render(); window.scrollTo(0, 0);
      try {
        const out = await api('/api/books', { method: 'POST', json: { length: f.get('length'), audience, theme: f.get('theme'), subjectId: Number(f.get('subject')) || undefined } });
        await writeBook(out.id, out.title);
      } catch (err) { state.bookWork = { id: 0, title: 'That did not work', written: 0, chapters: 0, error: err.message }; render(); }
    }
    if (e.target.id === 'tree-form') {
      e.preventDefault();
      const f = new FormData(e.target);
      const d = e.target.dataset;
      const send = { bornYear: f.get('bornYear') || null, diedYear: f.get('diedYear') || null, birthplace: String(f.get('birthplace') || '') };
      if (f.has('name')) send.name = String(f.get('name'));
      if (d.id) {
        send.id = Number(d.id);
        send.parents = [Number(f.get('parent1')) || 0, Number(f.get('parent2')) || 0].filter(Boolean);
        send.partner = Number(f.get('partner')) || null;
      } else if (d.to) send.link = { to: Number(d.to), as: d.as };
      try {
        const out = await api('/api/family/tree/person', { method: 'POST', json: send });
        state.tree = out.people; state.me.treeStarted = true; state.family = null;
        state.treeEdit = d.id ? null : { id: d.to ? Number(d.to) : out.id };
        flash(d.id ? 'Saved.' : 'Added to the tree.');
      } catch (err) { flash(err.message); }
      return;
    }
    if (e.target.id === 'ask') {
      e.preventDefault();
      const f = new FormData(e.target);
      try {
        const out = await api('/api/family/ask', { method: 'POST', json: { personId: Number(f.get('personId')), text: String(f.get('text')) } });
        e.target.reset(); flash(`Sent. It will be ${out.name}'s next question.`);
      } catch (err) { flash(err.message); }
      return;
    }
    if (e.target.id === 'set-password') {
      e.preventDefault();
      try {
        const firstTime = state.me.isAdmin && !state.me.hasPassword;
        await api('/api/me/password', { method: 'POST', json: { password: String(new FormData(e.target).get('password')) } });
        state.me.hasPassword = true;
        if (firstTime) { state.setupDone = true; render(); window.scrollTo(0, 0); } else flash('Password saved. Use it with your family code on any device.');
      } catch (err) { const box = document.getElementById('setup-error'); if (box) box.textContent = err.message; else flash(err.message); }
      return;
    }
    if (e.target.id === 'add-person') {
      e.preventDefault();
      const name = String(new FormData(e.target).get('name')).trim();
      try {
        let r = await api('/api/people', { method: 'POST', json: { name } });
        if (r.ask === 'tree') {
          const one = r.matches.length === 1 ? r.matches[0] : null;
          const about = one ? [one.bornYear ? 'born ' + one.bornYear : '', one.birthplace].filter(Boolean).join(', ') : '';
          if (one) {
            const same = window.confirm(`${one.name} is already a name on your family tree${about ? ' (' + about + ')' : ''}.\n\nIs this the same person? Press OK to link them, so there is only one ${one.name}.\n\nPress Cancel if this is a different ${one.name}.`);
            if (!same && !window.confirm(`Add a second, separate ${name}?`)) return;
            r = await api('/api/people', { method: 'POST', json: same ? { name, treeId: one.id } : { name, separate: true } });
          } else {
            if (!window.confirm(`There is more than one ${name} on your family tree. To link the right one, press Cancel, open the tree and invite them from there.\n\nPress OK only to add another, separate ${name}.`)) return;
            r = await api('/api/people', { method: 'POST', json: { name, separate: true } });
          }
        }
        state.people = null; state.tree = null;
        flash(name + (r.linked ? ' is added and linked to the family tree.' : ' is added.') + ' Tap "Send link" to text them their link.');
      } catch (err) { flash(err.message); }
    }
  });

  // Every keystroke in the answer box is kept on this phone, so closing the app loses nothing.
  app.addEventListener('input', (e) => {
    if (e.target.id !== 'answer') return;
    state.draft = e.target.value;
    if (state.today && state.today.prompt) drafts.set(state.today.prompt.id, state.draft);
  });

  window.addEventListener('online', () => flushOutbox());

  // Coming back to the app: send anything waiting, and on a new day show the new question.
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState !== 'visible' || !state.me || state.rec.phase !== 'idle') return;
    flushOutbox();
    const saved = (state.today && state.today.answer && state.today.answer.body) || '';
    if (state.draft != null && state.draft.trim() !== saved.trim()) return; // mid-thought: leave the page alone
    await loadToday();
    if (state.tab === 'today') render();
  });

  start();
})();
