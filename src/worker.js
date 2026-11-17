// Yesterlore: one Cloudflare Worker serves the site (public/) and the API.
// Stage 1: personal-link sign-in, one question a day, typed or spoken answers, audio kept, phone reminders.

const COOKIE = 'yl';
const COOKIE_DAYS = 400;
const MAX_AUDIO_BYTES = 30 * 1024 * 1024;
const MAX_TRANSCRIBE_CHARS = 14 * 1024 * 1024; // base64 text sent for transcription
const WHISPER = '@cf/openai/whisper-large-v3-turbo';

const TRACKS = {
  childhood: 'Childhood and home',
  family: 'Family and ancestors',
  work: 'Work',
  love: 'Love and friendship',
  places: 'Places lived',
};

// Push services the browser may hand us. Anything else is refused so the Worker never calls an arbitrary URL.
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /\.push\.apple\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /\.notify\.windows\.com$/,
];

export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, env, ctx);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      console.error(err && err.stack ? err.stack : err);
      return json({ error: 'Something went wrong on our side.' }, 500);
    }
  },

  // Hourly: send each person their reminder once their chosen local hour has arrived.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sendDueReminders(env));
  },
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  // Personal link: sets the sign-in cookie and lands on the app.
  if (path.startsWith('/k/') && method === 'GET') {
    const token = decodeURIComponent(path.slice(3));
    const person = await personByToken(env, token);
    if (!person) return Response.redirect(url.origin + '/?link=bad', 302);
    return new Response(null, {
      status: 302,
      headers: { location: '/', 'set-cookie': sessionCookie(token), 'cache-control': 'no-store' },
    });
  }

  if (path === '/manifest.webmanifest') return manifest(env, url);
  if (path === '/' && method === 'GET') return appShell(request, env);

  if (path.startsWith('/audio/') && (method === 'GET' || method === 'HEAD')) {
    const me = await requirePerson(request, env);
    return serveAudio(request, env, me, Number(path.slice(7)));
  }

  if (path.startsWith('/api/')) return api(request, env, ctx, url, path, method);

  return env.ASSETS.fetch(request);
}

/* ---------- sign-in ---------- */

function sessionCookie(token) {
  return `${COOKIE}=${token}; Path=/; Max-Age=${COOKIE_DAYS * 86400}; HttpOnly; Secure; SameSite=Lax`;
}

function readCookie(request) {
  const raw = request.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
  }
  return null;
}

async function personByToken(env, token) {
  if (!token || token.length < 20 || token.length > 100) return null;
  return env.DB.prepare(
    `SELECT p.*, f.name AS family_name FROM people p JOIN families f ON f.id = p.family_id
     WHERE p.token = ? AND p.removed_at IS NULL`
  ).bind(token).first();
}

async function currentPerson(request, env) {
  return personByToken(env, readCookie(request));
}

async function requirePerson(request, env) {
  const me = await currentPerson(request, env);
  if (!me) throw new HttpError(401, 'Please open your personal link to sign in.');
  return me;
}

function requireAdmin(me) {
  if (!me.is_admin) throw new HttpError(403, 'Only the family organizer can do that.');
}

function newToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return b64url(bytes);
}

/* ---------- pages ---------- */

// The app page. When signed in, the manifest link carries the personal link so that a home-screen
// install (which starts with empty storage on iPhone) opens already signed in.
async function appShell(request, env) {
  const res = await env.ASSETS.fetch(request);
  const me = await currentPerson(request, env);
  const out = new Response(res.body, res);
  out.headers.set('cache-control', 'no-store');
  if (!me) return out;
  return new HTMLRewriter()
    .on('link[rel="manifest"]', {
      element(el) {
        el.setAttribute('href', '/manifest.webmanifest?k=' + encodeURIComponent(me.token));
      },
    })
    .transform(out);
}

async function manifest(env, url) {
  const k = url.searchParams.get('k');
  const person = k ? await personByToken(env, k) : null;
  const body = {
    name: 'Yesterlore',
    short_name: 'Yesterlore',
    description: 'One question a day. Your family story, in your own words.',
    start_url: person ? '/k/' + encodeURIComponent(person.token) : '/',
    scope: '/',
    display: 'standalone',
    background_color: '#f6f0e4',
    theme_color: '#f6f0e4',
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
  return new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/manifest+json', 'cache-control': 'no-store' },
  });
}

/* ---------- API ---------- */

async function api(request, env, ctx, url, path, method) {
  // First run: whoever opens the site while it has no people becomes the organizer.
  if (path === '/api/setup' && method === 'GET') {
    return json({ needed: (await peopleCount(env)) === 0 });
  }
  if (path === '/api/setup' && method === 'POST') {
    if ((await peopleCount(env)) > 0) throw new HttpError(409, 'This Yesterlore is already set up.');
    const b = await body(request);
    const family = clean(b.family, 80);
    const name = clean(b.name, 60);
    if (!family || !name) throw new HttpError(400, 'Please give a family name and your name.');
    const token = newToken();
    const fam = await env.DB.prepare('INSERT INTO families (name) VALUES (?) RETURNING id').bind(family).first();
    await env.DB.prepare('INSERT INTO people (family_id, name, is_admin, token, tz) VALUES (?, ?, 1, ?, ?)')
      .bind(fam.id, name, token, validTz(b.tz) || 'America/New_York').run();
    await rememberOrigin(env, url.origin);
    return json({ ok: true }, 200, { 'set-cookie': sessionCookie(token) });
  }

  const me = await requirePerson(request, env);

  if (path === '/api/me' && method === 'GET') {
    ctx.waitUntil(touch(env, me, url.origin));
    const subs = await env.DB.prepare('SELECT COUNT(*) AS n FROM push_subs WHERE person_id = ?').bind(me.id).first();
    return json({
      id: me.id,
      name: me.name,
      family: me.family_name,
      isAdmin: !!me.is_admin,
      tz: me.tz,
      notifyHour: me.notify_hour,
      devices: subs.n,
      vapidKey: (await vapidKeys(env)).pub,
      tracks: TRACKS,
    });
  }

  if (path === '/api/me' && method === 'POST') {
    const b = await body(request);
    const name = b.name === undefined ? me.name : clean(b.name, 60) || me.name;
    const tz = validTz(b.tz) || me.tz;
    let hour = me.notify_hour;
    if (b.notifyHour !== undefined) {
      hour = Number(b.notifyHour);
      if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new HttpError(400, 'Pick an hour between 0 and 23.');
    }
    await env.DB.prepare('UPDATE people SET name = ?, tz = ?, notify_hour = ? WHERE id = ?').bind(name, tz, hour, me.id).run();
    return json({ ok: true });
  }

  /* today's question */

  if (path === '/api/today' && method === 'GET') {
    return json(await todayPayload(env, me));
  }

  if (path === '/api/today/swap' && method === 'POST') {
    const prompt = await ensurePrompt(env, me);
    if (!prompt) throw new HttpError(409, 'There are no more questions right now.');
    if (await answerFor(env, prompt.id)) throw new HttpError(409, 'You have already started answering this one.');
    const next = await pickQuestion(env, me.id, prompt.question_id);
    if (!next) throw new HttpError(409, 'That was the last question we have for now.');
    await env.DB.batch([
      env.DB.prepare('INSERT OR IGNORE INTO passed (person_id, question_id, day) VALUES (?, ?, ?)').bind(me.id, prompt.question_id, prompt.day),
      env.DB.prepare("UPDATE prompts SET question_id = ?, status = 'open' WHERE id = ?").bind(next.id, prompt.id),
    ]);
    return json(await todayPayload(env, me));
  }

  if (path === '/api/today/skip' && method === 'POST') {
    const prompt = await ensurePrompt(env, me);
    if (!prompt) throw new HttpError(409, 'There is no question to skip.');
    const b = await body(request);
    if (await answerFor(env, prompt.id)) throw new HttpError(409, 'You have already answered today.');
    await env.DB.prepare('UPDATE prompts SET status = ? WHERE id = ?').bind(b.undo ? 'open' : 'skipped', prompt.id).run();
    return json(await todayPayload(env, me));
  }

  /* answering */

  if (path === '/api/answer' && method === 'PUT') {
    const prompt = await ensurePrompt(env, me);
    if (!prompt) throw new HttpError(409, 'There is no question to answer today.');
    const b = await body(request);
    const text = clean(b.body, 60000, true);
    await upsertAnswer(env, me, prompt, { body: text });
    return json(await todayPayload(env, me));
  }

  // The recording itself, streamed straight into storage.
  if (path === '/api/answer/audio' && method === 'PUT') {
    const prompt = await ensurePrompt(env, me);
    if (!prompt) throw new HttpError(409, 'There is no question to answer today.');
    const type = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const ext = { 'audio/mp4': 'm4a', 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/wav': 'wav' }[type];
    if (!ext) throw new HttpError(415, 'That recording format is not supported.');
    const len = Number(request.headers.get('content-length') || 0);
    if (!len) throw new HttpError(411, 'The recording arrived empty. Please try again.');
    if (len > MAX_AUDIO_BYTES) throw new HttpError(413, 'That recording is too long. Please keep it under about 30 minutes.');
    const key = `f${me.family_id}/p${me.id}/${prompt.day}-${prompt.id}-${newToken().slice(0, 8)}.${ext}`;
    await env.AUDIO.put(key, request.body, { httpMetadata: { contentType: type } });
    const old = await answerFor(env, prompt.id);
    await upsertAnswer(env, me, prompt, { audio_key: key, audio_type: type, audio_bytes: len });
    if (old && old.audio_key && old.audio_key !== key) ctx.waitUntil(env.AUDIO.delete(old.audio_key));
    return json(await todayPayload(env, me));
  }

  // The browser sends the same recording as base64 text; passing a string through keeps the Worker's CPU use tiny.
  if (path === '/api/answer/transcribe' && method === 'POST') {
    const prompt = await ensurePrompt(env, me);
    if (!prompt) throw new HttpError(409, 'There is no question to answer today.');
    const b64 = await request.text();
    if (!b64 || b64.length > MAX_TRANSCRIBE_CHARS) throw new HttpError(413, 'That recording is too long to write out automatically. The audio is still saved.');
    if (!env.AI) throw new HttpError(503, 'Writing out recordings is not switched on yet. The audio is still saved.');
    let text = '';
    try {
      const out = await env.AI.run(WHISPER, { audio: b64 });
      text = String((out && out.text) || '').trim();
    } catch (err) {
      console.error('transcribe failed', err && err.message);
      throw new HttpError(502, 'We could not write out that recording. The audio is saved, and you can type the words yourself.');
    }
    // Never throw words away: an untouched earlier transcript is replaced by the new one,
    // but anything the person typed or corrected is kept, with the new words added after it.
    const existing = await answerFor(env, prompt.id);
    const had = existing ? existing.body : '';
    const untouched = !had || had === (existing.transcript || '');
    const nextBody = untouched ? text : text ? had + '\n\n' + text : had;
    await upsertAnswer(env, me, prompt, { transcript: text, body: nextBody });
    return json({ text, ...(await todayPayload(env, me)) });
  }

  /* past answers */

  if (path === '/api/answers' && method === 'GET') {
    const rows = await env.DB.prepare(
      `SELECT a.id, a.day, a.body, a.audio_key IS NOT NULL AS has_audio, a.updated_at, q.text AS question, q.track
       FROM answers a JOIN questions q ON q.id = a.question_id
       WHERE a.person_id = ? ORDER BY a.day DESC, a.id DESC LIMIT 500`
    ).bind(me.id).all();
    return json({ answers: rows.results.map(shapeAnswer) });
  }

  let m = path.match(/^\/api\/answers\/(\d+)$/);
  if (m && method === 'PATCH') {
    const b = await body(request);
    const text = clean(b.body, 60000, true);
    const res = await env.DB.prepare("UPDATE answers SET body = ?, updated_at = datetime('now') WHERE id = ? AND person_id = ?")
      .bind(text, Number(m[1]), me.id).run();
    if (!res.meta.changes) throw new HttpError(404, 'We could not find that answer.');
    return json({ ok: true });
  }

  /* notifications */

  if (path === '/api/push/subscribe' && method === 'POST') {
    const b = await body(request);
    const endpoint = String(b.endpoint || '');
    if (!allowedPushEndpoint(endpoint)) throw new HttpError(400, 'This phone gave us a notification address we do not recognize.');
    await env.DB.prepare(
      'INSERT INTO push_subs (person_id, endpoint) VALUES (?, ?) ON CONFLICT(endpoint) DO UPDATE SET person_id = excluded.person_id'
    ).bind(me.id, endpoint).run();
    if (validTz(b.tz)) await env.DB.prepare('UPDATE people SET tz = ? WHERE id = ?').bind(b.tz, me.id).run();
    return json({ ok: true });
  }

  if (path === '/api/push/unsubscribe' && method === 'POST') {
    const b = await body(request);
    await env.DB.prepare('DELETE FROM push_subs WHERE person_id = ? AND endpoint = ?').bind(me.id, String(b.endpoint || '')).run();
    return json({ ok: true });
  }

  if (path === '/api/push/test' && method === 'POST') {
    const sent = await pushToPerson(env, me.id, url.origin);
    if (!sent.tried) throw new HttpError(409, 'Reminders are not turned on for any of your devices yet.');
    return json(sent);
  }

  /* organizer: people and their links */

  if (path === '/api/people' && method === 'GET') {
    requireAdmin(me);
    const rows = await env.DB.prepare(
      `SELECT p.id, p.name, p.is_admin, p.token, p.last_seen, p.notify_hour,
              (SELECT COUNT(*) FROM answers a WHERE a.person_id = p.id) AS answers,
              (SELECT COUNT(*) FROM push_subs s WHERE s.person_id = p.id) AS devices
       FROM people p WHERE p.family_id = ? AND p.removed_at IS NULL ORDER BY p.is_admin DESC, p.name`
    ).bind(me.family_id).all();
    return json({
      people: rows.results.map((p) => ({
        id: p.id, name: p.name, isAdmin: !!p.is_admin, link: url.origin + '/k/' + p.token,
        lastSeen: p.last_seen, answers: p.answers, reminders: p.devices > 0, you: p.id === me.id,
      })),
    });
  }

  if (path === '/api/people' && method === 'POST') {
    requireAdmin(me);
    const b = await body(request);
    const name = clean(b.name, 60);
    if (!name) throw new HttpError(400, 'Please give a name.');
    const token = newToken();
    await env.DB.prepare('INSERT INTO people (family_id, name, token, tz, notify_hour) VALUES (?, ?, ?, ?, ?)')
      .bind(me.family_id, name, token, me.tz, me.notify_hour).run();
    return json({ ok: true, link: url.origin + '/k/' + token });
  }

  m = path.match(/^\/api\/people\/(\d+)\/relink$/);
  if (m && method === 'POST') {
    requireAdmin(me);
    const token = newToken();
    const res = await env.DB.prepare('UPDATE people SET token = ? WHERE id = ? AND family_id = ? AND removed_at IS NULL')
      .bind(token, Number(m[1]), me.family_id).run();
    if (!res.meta.changes) throw new HttpError(404, 'We could not find that person.');
    const headers = Number(m[1]) === me.id ? { 'set-cookie': sessionCookie(token) } : {};
    return json({ ok: true, link: url.origin + '/k/' + token }, 200, headers);
  }

  m = path.match(/^\/api\/people\/(\d+)$/);
  if (m && method === 'DELETE') {
    requireAdmin(me);
    const id = Number(m[1]);
    if (id === me.id) throw new HttpError(400, 'You cannot remove yourself.');
    // Their link stops working; their answers and recordings are kept.
    const res = await env.DB.batch([
      env.DB.prepare("UPDATE people SET removed_at = datetime('now') WHERE id = ? AND family_id = ? AND removed_at IS NULL").bind(id, me.family_id),
      env.DB.prepare('DELETE FROM push_subs WHERE person_id = ? AND person_id IN (SELECT id FROM people WHERE family_id = ?)').bind(id, me.family_id),
    ]);
    if (!res[0].meta.changes) throw new HttpError(404, 'We could not find that person.');
    return json({ ok: true });
  }

  throw new HttpError(404, 'Not found.');
}

/* ---------- helpers ---------- */

async function body(request) {
  try {
    const b = await request.json();
    return b && typeof b === 'object' ? b : {};
  } catch {
    return {};
  }
}

function clean(value, max, multiline = false) {
  let s = String(value == null ? '' : value);
  s = multiline ? s.replace(/\r\n/g, '\n') : s.replace(/\s+/g, ' ');
  return s.trim().slice(0, max);
}

function validTz(tz) {
  if (!tz || typeof tz !== 'string' || tz.length > 64) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return null;
  }
}

// The person's local date and hour, so "today" and the reminder time follow their clock.
function localNow(tz, at = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: validTz(tz) || 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(at);
  const get = (t) => parts.find((p) => p.type === t).value;
  return { day: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) };
}

async function peopleCount(env) {
  return (await env.DB.prepare('SELECT COUNT(*) AS n FROM people').first()).n;
}

async function touch(env, me, origin) {
  await env.DB.prepare("UPDATE people SET last_seen = datetime('now') WHERE id = ?").bind(me.id).run();
  await rememberOrigin(env, origin);
}

// The reminder job runs without a visitor, so it needs to know the site's own address.
async function rememberOrigin(env, origin) {
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('origin', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(origin).run();
}

/* ---------- questions ---------- */

// Next unasked question for this person, favouring the track they have seen least.
async function pickQuestion(env, personId, exceptId = 0) {
  const sql = (usePassed) => `
    SELECT q.id, q.track, q.text FROM questions q
    WHERE q.active = 1 AND q.id != ?2
      AND q.id NOT IN (SELECT question_id FROM prompts WHERE person_id = ?1)
      ${usePassed ? '' : 'AND q.id NOT IN (SELECT question_id FROM passed WHERE person_id = ?1)'}
    ORDER BY (SELECT COUNT(*) FROM prompts p JOIN questions q2 ON q2.id = p.question_id
              WHERE p.person_id = ?1 AND q2.track = q.track) ASC, RANDOM()
    LIMIT 1`;
  const fresh = await env.DB.prepare(sql(false)).bind(personId, exceptId).first();
  if (fresh) return fresh;
  // Everything new has been asked: bring back the ones they swapped away.
  return env.DB.prepare(sql(true)).bind(personId, exceptId).first();
}

async function ensurePrompt(env, me) {
  const { day } = localNow(me.tz);
  const find = () => env.DB.prepare('SELECT * FROM prompts WHERE person_id = ? AND day = ?').bind(me.id, day).first();
  let prompt = await find();
  if (prompt) return prompt;
  const q = await pickQuestion(env, me.id);
  if (!q) return null;
  await env.DB.prepare('INSERT OR IGNORE INTO prompts (person_id, day, question_id) VALUES (?, ?, ?)').bind(me.id, day, q.id).run();
  return find();
}

async function answerFor(env, promptId) {
  return env.DB.prepare('SELECT * FROM answers WHERE prompt_id = ?').bind(promptId).first();
}

async function upsertAnswer(env, me, prompt, fields) {
  const existing = await answerFor(env, prompt.id);
  if (!existing) {
    await env.DB.prepare(
      `INSERT INTO answers (prompt_id, person_id, family_id, question_id, day, body, transcript, audio_key, audio_type, audio_bytes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      prompt.id, me.id, me.family_id, prompt.question_id, prompt.day,
      fields.body || '', fields.transcript ?? null, fields.audio_key ?? null, fields.audio_type ?? null, fields.audio_bytes ?? null
    ).run();
  } else {
    const cols = Object.keys(fields);
    if (cols.length) {
      await env.DB.prepare(`UPDATE answers SET ${cols.map((c) => c + ' = ?').join(', ')}, updated_at = datetime('now') WHERE id = ?`)
        .bind(...cols.map((c) => fields[c]), existing.id).run();
    }
  }
  const now = await answerFor(env, prompt.id);
  const answered = !!(now.body || now.audio_key);
  await env.DB.prepare('UPDATE prompts SET status = ? WHERE id = ?').bind(answered ? 'answered' : 'open', prompt.id).run();
}

function shapeAnswer(a) {
  return {
    id: a.id, day: a.day, body: a.body, hasAudio: !!a.has_audio,
    audioUrl: a.has_audio ? `/audio/${a.id}?v=${encodeURIComponent(a.updated_at || '')}` : null,
    question: a.question, track: a.track, trackName: TRACKS[a.track] || a.track,
  };
}

async function todayPayload(env, me) {
  const prompt = await ensurePrompt(env, me);
  if (!prompt) return { prompt: null, answer: null };
  const q = await env.DB.prepare('SELECT id, track, text FROM questions WHERE id = ?').bind(prompt.question_id).first();
  const a = await env.DB.prepare(
    'SELECT id, day, body, audio_key IS NOT NULL AS has_audio, updated_at FROM answers WHERE prompt_id = ?'
  ).bind(prompt.id).first();
  return {
    prompt: { id: prompt.id, day: prompt.day, status: prompt.status, question: q.text, track: q.track, trackName: TRACKS[q.track] || q.track },
    answer: a ? shapeAnswer({ ...a, question: q.text, track: q.track }) : null,
  };
}

/* ---------- audio playback ---------- */

// Anyone in the same family may listen. Range requests are honoured because iPhones require them to play audio.
async function serveAudio(request, env, me, answerId) {
  const a = await env.DB.prepare('SELECT audio_key, audio_type, family_id FROM answers WHERE id = ?').bind(answerId).first();
  if (!a || !a.audio_key || a.family_id !== me.family_id) throw new HttpError(404, 'Recording not found.');
  const range = parseRange(request.headers.get('range'));
  const obj = await env.AUDIO.get(a.audio_key, range ? { range } : undefined);
  if (!obj) throw new HttpError(404, 'Recording not found.');
  const headers = new Headers({
    'content-type': a.audio_type || 'application/octet-stream',
    'accept-ranges': 'bytes',
    'cache-control': 'private, max-age=3600',
  });
  let status = 200;
  let length = obj.size;
  if (range && obj.range) {
    const start = obj.range.offset ?? 0;
    length = obj.range.length ?? obj.size - start;
    headers.set('content-range', `bytes ${start}-${start + length - 1}/${obj.size}`);
    status = 206;
  }
  headers.set('content-length', String(length));
  return new Response(request.method === 'HEAD' ? null : obj.body, { status, headers });
}

function parseRange(header) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header || '');
  if (!m || (m[1] === '' && m[2] === '')) return null;
  if (m[1] === '') return { suffix: Number(m[2]) };
  const offset = Number(m[1]);
  if (m[2] === '') return { offset };
  const end = Number(m[2]);
  if (end < offset) return null;
  return { offset, length: end - offset + 1 };
}

/* ---------- phone notifications (Web Push, no outside service) ---------- */

function allowedPushEndpoint(endpoint) {
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && PUSH_HOSTS.some((re) => re.test(u.hostname));
  } catch {
    return false;
  }
}

// The signing keys are made once on first use and kept in the database, so there is nothing to configure.
async function vapidKeys(env) {
  const read = async () => {
    const rows = await env.DB.prepare("SELECT key, value FROM settings WHERE key IN ('vapid_public', 'vapid_private')").all();
    const map = Object.fromEntries(rows.results.map((r) => [r.key, r.value]));
    return map.vapid_public && map.vapid_private ? { pub: map.vapid_public, priv: map.vapid_private } : null;
  };
  let keys = await read();
  if (keys) return keys;
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pub = b64url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
  const priv = JSON.stringify(await crypto.subtle.exportKey('jwk', pair.privateKey));
  // Both rows go in together or not at all, so two first-time visitors cannot mix their keys.
  await env.DB.prepare(
    `INSERT INTO settings (key, value)
     SELECT * FROM (SELECT 'vapid_public' AS key, ?1 AS value UNION ALL SELECT 'vapid_private', ?2)
     WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key = 'vapid_public')`
  ).bind(pub, priv).run();
  return read();
}

async function vapidHeader(env, endpoint, siteOrigin) {
  const keys = await vapidKeys(env);
  const enc = new TextEncoder();
  const head = b64url(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64url(enc.encode(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: siteOrigin,
  })));
  const key = await crypto.subtle.importKey('jwk', JSON.parse(keys.priv), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(head + '.' + claims));
  return `vapid t=${head}.${claims}.${b64url(new Uint8Array(sig))}, k=${keys.pub}`;
}

// An empty push: the phone wakes the app, which fetches today's question itself to show in the notification.
async function pushToPerson(env, personId, siteOrigin) {
  const subs = await env.DB.prepare('SELECT id, endpoint FROM push_subs WHERE person_id = ?').bind(personId).all();
  let delivered = 0;
  for (const sub of subs.results) {
    try {
      const res = await fetch(sub.endpoint, {
        method: 'POST',
        headers: { authorization: await vapidHeader(env, sub.endpoint, siteOrigin), ttl: '43200', urgency: 'normal', 'content-length': '0' },
      });
      if (res.status === 404 || res.status === 410) {
        await env.DB.prepare('DELETE FROM push_subs WHERE id = ?').bind(sub.id).run(); // that device unsubscribed
      } else if (res.ok) {
        delivered++;
      } else {
        console.error('push refused', res.status, new URL(sub.endpoint).hostname, (await res.text()).slice(0, 200));
      }
    } catch (err) {
      console.error('push failed', err && err.message);
    }
  }
  return { tried: subs.results.length, delivered };
}

async function sendDueReminders(env) {
  const origin = await env.DB.prepare("SELECT value FROM settings WHERE key = 'origin'").first();
  if (!origin) return;
  const people = await env.DB.prepare(
    `SELECT p.*, f.name AS family_name FROM people p JOIN families f ON f.id = p.family_id
     WHERE p.removed_at IS NULL AND EXISTS (SELECT 1 FROM push_subs s WHERE s.person_id = p.id)`
  ).all();
  for (const person of people.results) {
    const now = localNow(person.tz);
    if (now.hour < person.notify_hour || person.last_notified === now.day) continue;
    const prompt = await ensurePrompt(env, person);
    await env.DB.prepare('UPDATE people SET last_notified = ? WHERE id = ?').bind(now.day, person.id).run();
    if (prompt && prompt.status === 'open') await pushToPerson(env, person.id, origin.value);
  }
}

function b64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
