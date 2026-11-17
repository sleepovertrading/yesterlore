// Yesterlore front end. Plain JavaScript, no build step.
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
  };

  /* ---------- small helpers ---------- */

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  async function api(path, opts = {}) {
    const init = { method: opts.method || 'GET', credentials: 'same-origin', headers: {} };
    if (opts.json !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(opts.json); }
    if (opts.raw !== undefined) { init.body = opts.raw; if (opts.type) init.headers['content-type'] = opts.type; }
    const res = await fetch(path, init);
    let data = {};
    try { data = await res.json(); } catch (e) {}
    if (!res.ok) { const err = new Error(data.error || 'Something went wrong. Please try again.'); err.status = res.status; throw err; }
    return data;
  }

  const niceDay = (day) => new Date(day + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
  const niceDayYear = (day) => new Date(day + 'T12:00:00').toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' });
  const clock = (s) => Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  const hourLabel = (h) => new Date(2000, 0, 1, h).toLocaleTimeString(undefined, { hour: 'numeric' });
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  const canPush = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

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

  /* ---------- start ---------- */

  async function start() {
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
    try {
      state.me = await api('/api/me');
    } catch (err) {
      if (err.status === 401) return renderSignedOut();
      app.innerHTML = `<main class="page"><p class="loading">${esc(err.message)}</p></main>`;
      return;
    }
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && tz !== state.me.tz) { api('/api/me', { method: 'POST', json: { tz } }).catch(() => {}); state.me.tz = tz; }
    await Promise.all([loadToday(), checkPush()]);
    render();
  }

  async function loadToday() {
    try { state.today = await api('/api/today'); } catch (err) { state.today = { prompt: null, answer: null, error: err.message }; }
    state.draft = null;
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

  async function renderSignedOut() {
    let needed = false;
    try { needed = (await api('/api/setup')).needed; } catch (e) {}
    const bad = new URLSearchParams(location.search).get('link') === 'bad';
    if (needed) {
      app.innerHTML = `
        <main class="page narrow">
          <h1 class="brand">Yesterlore</h1>
          <p class="lede">One question a day. Your family story, in your own words.</p>
          <form id="setup" class="card">
            <h2>Set up your family</h2>
            <label>Family name<input name="family" required maxlength="80" placeholder="The Sanchez family" autocomplete="off"></label>
            <label>Your first name<input name="name" required maxlength="60" autocomplete="given-name"></label>
            <button class="btn primary" type="submit">Start</button>
            <p class="error" id="setup-error" role="alert"></p>
          </form>
        </main>`;
      document.getElementById('setup').addEventListener('submit', async (e) => {
        e.preventDefault();
        const f = new FormData(e.target);
        try {
          await api('/api/setup', { method: 'POST', json: { family: f.get('family'), name: f.get('name'), tz: Intl.DateTimeFormat().resolvedOptions().timeZone } });
          location.reload();
        } catch (err) { document.getElementById('setup-error').textContent = err.message; }
      });
      return;
    }
    app.innerHTML = `
      <main class="page narrow">
        <h1 class="brand">Yesterlore</h1>
        <p class="lede">One question a day. Your family story, in your own words.</p>
        <form id="paste" class="card">
          <h2>${bad ? 'That link did not work' : 'Open your personal link'}</h2>
          <p>${bad ? 'It may have been replaced. Ask your family organizer for a new one, or paste it here.' : 'Your family organizer sent you a private link. Tap it, or paste it here.'}</p>
          <label>Your link<input name="link" required inputmode="url" autocapitalize="off" autocorrect="off" placeholder="https://…/k/…"></label>
          <button class="btn primary" type="submit">Sign in</button>
          <p class="error" id="paste-error" role="alert"></p>
        </form>
      </main>`;
    document.getElementById('paste').addEventListener('submit', (e) => {
      e.preventDefault();
      const raw = String(new FormData(e.target).get('link') || '').trim();
      const m = raw.match(/\/k\/([A-Za-z0-9_-]{20,})/) || raw.match(/^([A-Za-z0-9_-]{20,})$/);
      if (!m) { document.getElementById('paste-error').textContent = 'That does not look like a Yesterlore link.'; return; }
      location.href = '/k/' + m[1];
    });
  }

  /* ---------- main render ---------- */

  function render() {
    if (!state.me) return;
    const keep = captureFocus();
    app.innerHTML = `
      <header class="top">
        <span class="brand small">Yesterlore</span>
        <span class="who">${esc(state.me.family)}</span>
      </header>
      ${state.notice ? `<p class="notice" role="status">${esc(state.notice)}</p>` : ''}
      <main class="page">${state.tab === 'today' ? viewToday() : state.tab === 'stories' ? viewStories() : viewSettings()}</main>
      <nav class="tabs" aria-label="Sections">
        ${tabButton('today', 'Today')}${tabButton('stories', 'My stories')}${tabButton('settings', 'Settings')}
      </nav>`;
    restoreFocus(keep);
  }

  const tabButton = (id, label) => `<button data-tab="${id}" class="tab${state.tab === id ? ' on' : ''}" ${state.tab === id ? 'aria-current="page"' : ''}>${label}</button>`;

  // Re-rendering replaces the page, so carry the text box contents and cursor across.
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

  function viewToday() {
    const t = state.today || {};
    const head = `<p class="date">${esc(new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' }))}</p>
      <h1 class="hello">${greeting()}, ${esc(state.me.name)}.</h1>`;
    if (!t.prompt) {
      return `${head}<section class="card"><p>${esc(t.error || 'You have answered every question we have so far. New ones are on the way.')}</p></section>${reminderCard()}`;
    }
    const p = t.prompt;
    const a = t.answer;
    const question = `<p class="track">${esc(p.trackName)}</p><h2 class="question">${esc(p.question)}</h2>`;

    if (p.status === 'skipped') {
      return `${head}<section class="card">${question}
        <p class="muted">You skipped today. A new question comes tomorrow.</p>
        <button class="btn" data-act="unskip">Answer it after all</button></section>${reminderCard()}`;
    }

    const text = state.draft != null ? state.draft : (a ? a.body : '');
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
        ${canRecord() ? `<button class="btn record" data-act="record">${a && a.hasAudio ? 'Record again' : 'Record your answer'}</button>` : ''}
        ${rec.error ? `<p class="error" role="alert">${esc(rec.error)}</p>` : ''}</div>`;
    }

    const answered = !!a;
    return `${head}
      <section class="card">${question}
        ${answered ? '<p class="saved">Saved. You can add to it or fix the words any time today.</p>' : ''}
        ${recorder}
        <label class="answer-label" for="answer">${a && a.hasAudio ? 'Your words, written out. Fix anything that is wrong.' : canRecord() ? 'Or type your answer' : 'Type your answer'}</label>
        <textarea id="answer" rows="7" placeholder="Take your time. A few sentences is plenty.">${esc(text)}</textarea>
        <button class="btn primary" data-act="save" ${rec.phase !== 'idle' ? 'disabled' : ''}>${answered ? 'Save changes' : 'Save my answer'}</button>
        ${answered ? '' : `<p class="others"><button class="link" data-act="swap">Ask me something else</button><span aria-hidden="true"> · </span><button class="link" data-act="skip">Skip today</button></p>`}
      </section>${reminderCard()}`;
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
    if (discard) { state.rec = { phase: 'idle', seconds: 0, error: '' }; return render(); }
    if (!blob.size) { state.rec = { phase: 'idle', seconds: 0, error: 'Nothing was recorded. Please try again.' }; return render(); }

    const savedBody = ((state.today.answer && state.today.answer.body) || '').trim();
    const typed = state.draft != null && state.draft.trim() !== savedBody ? state.draft.trim() : '';
    state.rec = { phase: 'saving', seconds: 0, error: '' };
    render();
    try {
      // Anything typed but not yet saved is saved first, so the spoken words are added after it.
      if (typed) await api('/api/answer', { method: 'PUT', json: { body: typed } });
      state.today = await api('/api/answer/audio', { method: 'PUT', raw: blob, type });
      state.draft = null;
      state.stories = null;
    } catch (err) {
      state.rec = { phase: 'idle', seconds: 0, error: err.message + ' Your recording was not saved.' };
      return render();
    }

    state.rec = { phase: 'writing', seconds: 0, error: '' };
    render();
    try {
      const b64 = await toBase64(blob);
      const out = await api('/api/answer/transcribe', { method: 'POST', raw: b64, type: 'text/plain' });
      state.today = out;
      state.draft = null;
      state.stories = null;
      state.rec = { phase: 'idle', seconds: 0, error: '' };
    } catch (err) {
      state.rec = { phase: 'idle', seconds: 0, error: err.message };
    }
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

  async function saveAnswer(quiet) {
    keepDraft();
    const text = (state.draft || '').trim();
    if (!text && !(state.today.answer && state.today.answer.hasAudio)) return flash('Write or record something first.');
    try {
      state.today = await api('/api/answer', { method: 'PUT', json: { body: text } });
      state.draft = null;
      state.stories = null;
      if (!quiet) flash('Saved.');
    } catch (err) { flash(err.message); }
  }

  /* ---------- My stories ---------- */

  function viewStories() {
    if (!state.stories) { loadStories(); return '<p class="loading">Gathering your stories…</p>'; }
    if (!state.stories.length) return `<h1 class="hello">My stories</h1><section class="card"><p>Your answers will collect here, newest first.</p></section>`;
    return `<h1 class="hello">My stories</h1><p class="muted count">${state.stories.length} ${state.stories.length === 1 ? 'answer' : 'answers'} so far</p>` +
      state.stories.map((s) => `
        <article class="card story">
          <p class="track">${esc(niceDayYear(s.day))} · ${esc(s.trackName)}</p>
          <h2 class="question small">${esc(s.question)}</h2>
          ${s.hasAudio ? `<audio controls preload="none" src="${esc(s.audioUrl)}"></audio>` : ''}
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
    let organizer = '';
    if (me.isAdmin) {
      if (!state.people) { loadPeople(); organizer = '<section class="card"><h2>Family</h2><p class="loading">Loading…</p></section>'; }
      else {
        organizer = `<section class="card"><h2>Family</h2>
          <p class="muted">Each person has a private link. Send it to them once; it signs them in on their phone.</p>
          <ul class="people">${state.people.map((p) => `
            <li>
              <div><strong>${esc(p.name)}</strong>${p.you ? ' (you)' : ''}
                <span class="muted">${p.answers} ${p.answers === 1 ? 'answer' : 'answers'} · ${p.lastSeen ? 'has signed in' : 'has not opened their link yet'}${p.reminders ? ' · reminders on' : ''}</span></div>
              <div class="row">
                <button class="btn small" data-act="share" data-id="${p.id}">Send link</button>
                <button class="link" data-act="relink" data-id="${p.id}">New link</button>
                ${p.you ? '' : `<button class="link danger" data-act="remove" data-id="${p.id}">Remove</button>`}
              </div>
            </li>`).join('')}</ul>
          <form id="add-person" class="row add">
            <label class="grow">Add a family member<input name="name" required maxlength="60" placeholder="First name" autocomplete="off"></label>
            <button class="btn primary" type="submit">Add</button>
          </form></section>`;
      }
    }
    return `<h1 class="hello">Settings</h1>
      <section class="card"><h2>You</h2>
        <form id="profile">
          <label>Your name<input name="name" value="${esc(me.name)}" required maxlength="60" autocomplete="given-name"></label>
          <label>Daily question arrives at<select name="hour">${hours}</select></label>
          <button class="btn primary" type="submit">Save</button>
        </form></section>
      <section class="card"><h2>Daily reminder</h2>${reminders}</section>
      ${organizer}`;
  }

  async function loadPeople() {
    try { state.people = (await api('/api/people')).people; } catch (err) { state.people = []; flash(err.message); }
    if (state.tab === 'settings') render();
  }

  async function shareLink(p) {
    const text = `Hi ${p.name}, here is your private Yesterlore link. Open it on your phone to answer one question a day about your life: ${p.link}`;
    if (navigator.share) {
      try { await navigator.share({ text }); return; } catch (err) { if (err && err.name === 'AbortError') return; }
    }
    try { await navigator.clipboard.writeText(text); flash('Copied. Paste it into a text message to ' + p.name + '.'); }
    catch (err) { window.prompt('Copy this message and send it to ' + p.name + ':', text); }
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
      await api('/api/push/subscribe', { method: 'POST', json: { endpoint: sub.endpoint, tz: Intl.DateTimeFormat().resolvedOptions().timeZone } });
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

  app.addEventListener('click', async (e) => {
    const tab = e.target.closest('[data-tab]');
    if (tab) {
      if (state.rec.phase === 'recording') return flash('Stop your recording first.');
      keepDraft();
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
      if (act === 'record') return startRecording();
      if (act === 'stop') return stopRecording(false);
      if (act === 'cancel-rec') return stopRecording(true);
      if (act === 'save') { await saveAnswer(false); return render(); }
      if (act === 'swap') { state.today = await api('/api/today/swap', { method: 'POST', json: {} }); state.draft = null; return render(); }
      if (act === 'skip') { state.today = await api('/api/today/skip', { method: 'POST', json: {} }); return render(); }
      if (act === 'unskip') { state.today = await api('/api/today/skip', { method: 'POST', json: { undo: true } }); return render(); }
      if (act === 'push-on') { await pushOn(); return render(); }
      if (act === 'push-off') { await pushOff(); return render(); }
      if (act === 'push-test') { const r = await api('/api/push/test', { method: 'POST', json: {} }); return flash(r.delivered ? 'Sent. It should appear in a moment.' : 'The test could not be delivered. Try turning reminders off and on again.'); }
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
      if (act === 'relink' && person) {
        if (!window.confirm(`Make a new link for ${person.name}? Their old link will stop working, and they will need the new one to sign in again.`)) return;
        const r = await api('/api/people/' + id + '/relink', { method: 'POST', json: {} });
        person.link = r.link;
        render();
        return shareLink(person);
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
    if (e.target.id === 'add-person') {
      e.preventDefault();
      const name = String(new FormData(e.target).get('name')).trim();
      try {
        await api('/api/people', { method: 'POST', json: { name } });
        state.people = null;
        flash(name + ' is added. Tap "Send link" to text them their link.');
      } catch (err) { flash(err.message); }
    }
  });

  app.addEventListener('input', (e) => { if (e.target.id === 'answer') state.draft = e.target.value; });

  // Coming back to the app on a new day should show the new question.
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState !== 'visible' || !state.me || state.rec.phase !== 'idle') return;
    const typing = state.draft != null && state.draft.trim() !== ((state.today && state.today.answer && state.today.answer.body) || '');
    if (typing) return;
    await loadToday();
    if (state.tab === 'today') render();
  });

  start();
})();
