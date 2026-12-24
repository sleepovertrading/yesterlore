// Yesterlore: one Cloudflare Worker serves the site (public/) and the API.
// Stage 1: personal-link sign-in, one question a day, typed or spoken answers, phone reminders.
//
// Two rules shape this file:
//   STORAGE     Nothing a person says or writes is thrown away. Every recording is kept (recordings),
//               every version of the written words is kept (answer_revisions), and the database is
//               copied into the bucket once a day (backups/).
//   CONTINUITY  A family can always get back in (personal links, its own recovery code, more than one
//               organizer) and can always take everything out (/api/export).
//
// Many families share the site. Each is started from a single-use invitation made by the site owner, and
// every read and write is tied to the signed-in person's own family.

import { together, bookPayload, treeList } from './together.js';
import { BANK } from './question-bank.js';

const COOKIE = 'yl';
const COOKIE_DAYS = 400;
const MAX_AUDIO_BYTES = 30 * 1024 * 1024;
const MAX_TRANSCRIBE_CHARS = 14 * 1024 * 1024; // base64 text sent for transcription
const WHISPER = '@cf/openai/whisper-large-v3-turbo';
const BACKUP_HOUR_UTC = 8;
const OWNER_TRIES_PER_HOUR = 8;
const RECOVER_TRIES_PER_HOUR = 30;
const INVITE_DAYS = 30;

const TRACKS = {
  childhood: 'Childhood and home',
  family: 'Family and ancestors',
  work: 'Work',
  love: 'Love and friendship',
  places: 'Places lived',
  senses: 'Sights, sounds and smells',
  firsts: 'Firsts',
  crossroads: 'Crossroads',
  culture: 'Songs, shows and screens',
  thread: 'Picking up a thread',
  asked: 'Asked by your family',
};

// Follow-up questions are written for one person from their own answers (readAnswer in src/together.js).
// About one question in three is a follow-up, and never sooner than this many hours after the answer it grew from.
const FOLLOWUP_SHARE = 0.34;
const FOLLOWUP_WAIT_HOURS = 12;

// One question a day by default; a person may ask for more, up to this many in a day.
const MAX_PER_DAY = 15;
// prompts.day is unique per person, so the first question of a day is stored as 'YYYY-MM-DD' and any further
// ones as 'YYYY-MM-DD.2', '.3' and so on. Everything else (answers.day, file names, dates shown) uses the plain date.
const dayOf = (d) => String(d).slice(0, 10);

// The only paths where a relative may act for another person in their family (see "Recording for someone else").
const FOR_PATHS = new Set(['/api/today', '/api/today/swap', '/api/today/skip', '/api/today/more', '/api/answer', '/api/answer/audio', '/api/answer/transcribe']);
const PHOTO_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const MAX_PHOTOS = 6;
const photoList = (ids) => String(ids || '').split(',').filter(Boolean).map((id) => ({ id: Number(id), url: '/photo/' + id }));

const AUDIO_EXT = { 'audio/mp4': 'm4a', 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/wav': 'wav' };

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

  // Hourly: reminders for anyone whose chosen local hour has arrived, and once a day a copy of the database.
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      try { await sendDueReminders(env); } catch (err) { console.error('reminders failed', err && err.message); }
      try {
        if (new Date(event.scheduledTime).getUTCHours() === BACKUP_HOUR_UTC) await writeBackup(env);
      } catch (err) { console.error('backup failed', err && err.message); }
    })());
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

  // One permanent address. Sign-ins, home-screen installs and reminders belong to the address a person
  // first opened, so on the live site every other address is sent to the real one. Previews have no
  // CANONICAL_HOST and are left alone.
  if (env.CANONICAL_HOST && url.hostname !== env.CANONICAL_HOST) {
    return Response.redirect(`https://${env.CANONICAL_HOST}${path}${url.search}`, 301);
  }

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
  // Starting a family from an invitation, the site owner's page, and the public promises page are screens of the same app.
  // /f/<family code> is the family link: it opens the sign-in screen at "tap your name". The code is checked by the API, not here.
  if ((path === '/owner' || path === '/about' || path.startsWith('/start/') || path.startsWith('/f/')) && method === 'GET') {
    const res = await env.ASSETS.fetch(new Request(url.origin + '/', request));
    const out = new Response(res.body, res);
    out.headers.set('cache-control', 'no-store');
    return out;
  }

  if (path.startsWith('/audio/') && (method === 'GET' || method === 'HEAD')) {
    const me = await requirePerson(request, env);
    return serveAudio(request, env, me, path.slice(7));
  }

  if (path.startsWith('/photo/') && (method === 'GET' || method === 'HEAD')) {
    const me = await requirePerson(request, env);
    return servePhoto(env, me, Number(path.slice(7)));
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
    `SELECT p.*, f.name AS family_name, f.access_code AS family_code FROM people p JOIN families f ON f.id = p.family_id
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
  if (!me.is_admin) throw new HttpError(403, 'Only a family organizer can do that.');
}

function newToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return b64url(bytes);
}

// The owner code is a secret set in the Cloudflare dashboard (SETUP_CODE). Only the site owner has it. It
// makes invitations and shows the overview; it never opens a family's words or recordings.
// With no code set, the owner's page stays shut: fail closed.
async function requireOwnerCode(env, given) {
  if (!env.SETUP_CODE) throw new HttpError(503, 'The owner page is locked until an owner code is added in Cloudflare.');
  const gate = await throttle(env, 'owner_fails', OWNER_TRIES_PER_HOUR);
  if (await sameText(env.SETUP_CODE, String(given || ''))) return gate.clear();
  await gate.fail();
  throw new HttpError(403, 'That owner code is not right.');
}

// Counts wrong codes over an hour and refuses once there have been too many.
async function throttle(env, key, limit) {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  let fails = { n: 0, since: Date.now() };
  try { if (row) fails = JSON.parse(row.value); } catch {}
  if (Date.now() - fails.since > 3600e3) fails = { n: 0, since: Date.now() };
  if (fails.n >= limit) throw new HttpError(429, 'Too many wrong codes. Please wait an hour and try again.');
  return {
    async fail() {
      fails.n++;
      await env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .bind(key, JSON.stringify(fails)).run();
    },
    async clear() { if (row) await env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(key).run(); },
  };
}

// A family's recovery code: 16 characters with the look-alike ones left out, shown once and stored only as a hash.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newRecoveryCode() {
  let out = '';
  while (out.length < 16) {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    for (const x of bytes) if (x < 248 && out.length < 16) out += CODE_ALPHABET[x % 31];
  }
  return out.match(/.{4}/g).join('-');
}
const normalCode = (code) => String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
// A family's access code: two plain words and four digits, easy to read out over the phone ("maple-river-4827").
// It gets a relative to the list of names in their family. It is a shared key, so organizers also need a password.
const CODE_WORDS = ('apple amber anchor april arrow autumn bakery banjo basil beach berry birch bloom bonnet branch bread bridge brook butter cabin candle canyon cedar chapel cherry chimney cider clover cobble copper coral cotton cradle creek daisy dawn denim dove ember fable feather fennel fern fiddle field garden ginger glade gravel grove harbor harvest hazel hearth heron hollow honey island ivory jasmine juniper kettle kite lantern lark laurel lemon lilac linen locket maple marble meadow melon mint mitten morning moss nutmeg oak olive orchard otter paddle parlor pebble pepper pine plum pocket poppy porch prairie quilt rain raven ribbon river robin rose saddle saffron sage sailor shell silver sparrow spruce summer sunday thimble thistle timber tulip valley velvet violet walnut willow window winter wren yarrow').split(' ');
function newAccessCode() {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  const digits = String(1000 + (((bytes[2] << 8) | bytes[3]) % 9000));
  return `${CODE_WORDS[bytes[0] % CODE_WORDS.length]}-${CODE_WORDS[bytes[1] % CODE_WORDS.length]}-${digits}`;
}
const accessKey = (code) => String(code || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 40);

// Gives a family its access code if it has none yet, and returns it. Retries on the rare clash with another family.
async function ensureAccessCode(env, familyId, replace = false) {
  const fam = await env.DB.prepare('SELECT access_code FROM families WHERE id = ?').bind(familyId).first();
  if (fam && fam.access_code && !replace) return fam.access_code;
  for (let i = 0; i < 6; i++) {
    const code = newAccessCode();
    try {
      await env.DB.prepare('UPDATE families SET access_code = ?, access_key = ? WHERE id = ?').bind(code, accessKey(code), familyId).run();
      return code;
    } catch (err) { /* another family has that code: try another */ }
  }
  throw new HttpError(500, 'We could not make a family code just now. Please try again.');
}

// Passwords are kept only as a salted PBKDF2 hash: "pbkdf2$<rounds>$<salt>$<hash>".
const PASS_ROUNDS = 100000;
const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
const unb64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
async function pbkdf2(password, salt, rounds) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: rounds }, key, 256));
}
async function hashPassword(password) {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  return `pbkdf2$${PASS_ROUNDS}$${b64(salt)}$${b64(await pbkdf2(password, salt, PASS_ROUNDS))}`;
}
async function checkPassword(password, stored) {
  const [kind, rounds, salt, hash] = String(stored || '').split('$');
  if (kind !== 'pbkdf2' || !hash) return false;
  const got = b64(await pbkdf2(String(password || ''), unb64(salt), Number(rounds)));
  let diff = got.length ^ hash.length;
  for (let i = 0; i < got.length; i++) diff |= got.charCodeAt(i) ^ hash.charCodeAt(i % hash.length);
  return diff === 0;
}
function goodPassword(password) {
  const p = String(password || '');
  if (p.length < 8) throw new HttpError(400, 'Please choose a password of at least 8 characters.');
  if (p.length > 200) throw new HttpError(400, 'That password is too long.');
  return p;
}

async function sha256hex(text) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...d].map((x) => x.toString(16).padStart(2, '0')).join('');
}

// An invitation is good once, for INVITE_DAYS days.
async function openInvite(env, code) {
  if (!/^[A-Za-z0-9_-]{20,60}$/.test(code)) return null;
  return env.DB.prepare(
    `SELECT * FROM invites WHERE code = ? AND used_at IS NULL AND created_at > datetime('now', ?)`
  ).bind(code, `-${INVITE_DAYS} days`).first();
}

// Compares digests, so the time taken says nothing about how much of the code was right.
async function sameText(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  const p = new Uint8Array(x), q = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < p.length; i++) diff |= p[i] ^ q[i];
  return diff === 0;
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
    background_color: '#2b1238',
    theme_color: '#2b1238',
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
  /* starting a family: by invitation from the site owner */

  let m = path.match(/^\/api\/invites\/([A-Za-z0-9_-]{20,60})$/);
  if (m && method === 'GET') {
    return json({ valid: !!(await openInvite(env, m[1])) });
  }

  if (path === '/api/families' && method === 'POST') {
    const b = await body(request);
    const invite = await openInvite(env, String(b.invite || ''));
    const gone = 'This invitation has already been used or has expired. Please ask for a new one.';
    if (!invite) throw new HttpError(410, gone);
    const family = clean(b.family, 80);
    const name = clean(b.name, 60);
    if (!family || !name) throw new HttpError(400, 'Please give a family name and your name.');
    // Claim the invitation first, so two people cannot both use it.
    const claim = await env.DB.prepare("UPDATE invites SET used_at = datetime('now') WHERE id = ? AND used_at IS NULL").bind(invite.id).run();
    if (!claim.meta.changes) throw new HttpError(410, gone);
    const token = newToken();
    const recovery = newRecoveryCode();
    const fam = await env.DB.prepare('INSERT INTO families (name, recovery_hash) VALUES (?, ?) RETURNING id')
      .bind(family, await sha256hex(normalCode(recovery))).first();
    await env.DB.batch([
      env.DB.prepare('INSERT INTO people (family_id, name, is_admin, token, tz) VALUES (?, ?, 1, ?, ?)')
        .bind(fam.id, name, token, validTz(b.tz) || 'America/New_York'),
      env.DB.prepare('UPDATE invites SET family_id = ? WHERE id = ?').bind(fam.id, invite.id),
    ]);
    await rememberOrigin(env, url.origin);
    // The recovery code is shown this once. Only its hash is kept.
    return json({ ok: true, recoveryCode: recovery }, 200, { 'set-cookie': sessionCookie(token) });
  }

  // An organizer who has lost their link signs back in with their family's recovery code.
  /* signing in from any device: the family's code, then your name, then your password if you have one */

  if ((path === '/api/signin/names' || path === '/api/signin') && method === 'POST') {
    const b = await body(request);
    // Counted per address, so one person guessing cannot lock everybody out.
    const gate = await throttle(env, 'fails:signin:' + (request.headers.get('cf-connecting-ip') || 'unknown'), 20);
    const key = accessKey(b.code);
    const fam = key.length >= 8 ? await env.DB.prepare('SELECT id, name FROM families WHERE access_key = ?').bind(key).first() : null;
    if (!fam) { await gate.fail(); throw new HttpError(404, 'We could not find a family with that code. Check it with your family organizer.'); }
    if (path === '/api/signin/names') {
      const rows = await env.DB.prepare('SELECT id, name, is_admin, pass_hash FROM people WHERE family_id = ? AND removed_at IS NULL ORDER BY name').bind(fam.id).all();
      return json({
        family: fam.name,
        // lock: none = tap to sign in; password = asks for it; link = an organizer who has not chosen a password yet
        people: rows.results.map((p) => ({ id: p.id, name: p.name, organizer: !!p.is_admin, lock: p.pass_hash ? 'password' : p.is_admin ? 'link' : 'none' })),
      });
    }
    const person = await env.DB.prepare('SELECT id, token, is_admin, pass_hash FROM people WHERE id = ? AND family_id = ? AND removed_at IS NULL')
      .bind(Number(b.personId), fam.id).first();
    if (!person) throw new HttpError(404, 'We could not find that person in this family.');
    if (person.pass_hash) {
      const tries = await throttle(env, 'fails:password:' + person.id, 10);
      if (!(await checkPassword(b.password, person.pass_hash))) { await tries.fail(); throw new HttpError(401, 'That password is not right.'); }
      await tries.clear();
    } else if (person.is_admin) {
      throw new HttpError(403, 'Organizers sign in with their private link the first time, then choose a password in Settings.');
    }
    await gate.clear();
    return json({ ok: true }, 200, { 'set-cookie': sessionCookie(person.token) });
  }

  if (path === '/api/recover' && method === 'POST') {
    const b = await body(request);
    const gate = await throttle(env, 'recover_fails', RECOVER_TRIES_PER_HOUR);
    const code = normalCode(b.code);
    const fam = code.length === 16
      ? await env.DB.prepare('SELECT id FROM families WHERE recovery_hash = ?').bind(await sha256hex(code)).first()
      : null;
    const admin = fam && await env.DB.prepare(
      'SELECT token FROM people WHERE family_id = ? AND is_admin = 1 AND removed_at IS NULL ORDER BY id LIMIT 1'
    ).bind(fam.id).first();
    if (!admin) { await gate.fail(); throw new HttpError(403, 'That recovery code is not right.'); }
    await gate.clear();
    return json({ ok: true }, 200, { 'set-cookie': sessionCookie(admin.token) });
  }

  /* the site owner: invitations, an overview, and a new link for a locked-out organizer.
     Counts, sizes and organizers' names only, never anyone's words. Every reset is recorded in owner_actions
     and shown to that family's organizers. */

  if (path.startsWith('/api/owner/') && method === 'POST') {
    const b = await body(request);
    await requireOwnerCode(env, b.code);

    if (path === '/api/owner/overview') {
      const families = await env.DB.prepare(
        `SELECT f.id, f.name, f.created_at, f.storage_cap_bytes,
                (SELECT COUNT(*) FROM people p WHERE p.family_id = f.id AND p.removed_at IS NULL) AS people,
                (SELECT COUNT(*) FROM answers a WHERE a.family_id = f.id) AS answers,
                (SELECT COALESCE(SUM(r.audio_bytes), 0) FROM recordings r WHERE r.family_id = f.id) AS bytes
         FROM families f ORDER BY f.id`
      ).all();
      const invites = await env.DB.prepare(
        `SELECT id, code, note, created_at FROM invites
         WHERE used_at IS NULL AND created_at > datetime('now', ?) ORDER BY id DESC`
      ).bind(`-${INVITE_DAYS} days`).all();
      const organizers = await env.DB.prepare(
        'SELECT id, family_id, name FROM people WHERE is_admin = 1 AND removed_at IS NULL ORDER BY name'
      ).all();
      return json({
        families: families.results.map((f) => ({
          id: f.id, name: f.name, since: f.created_at, people: f.people, answers: f.answers, bytes: f.bytes, capBytes: f.storage_cap_bytes,
          organizers: organizers.results.filter((o) => o.family_id === f.id).map((o) => ({ id: o.id, name: o.name })),
        })),
        invites: invites.results.map((i) => ({ id: i.id, note: i.note, made: i.created_at, link: url.origin + '/start/' + i.code })),
        inviteDays: INVITE_DAYS,
        backup: await backupStatus(env),
      });
    }

    // Write today's copy now instead of waiting for the morning, and check the recordings while doing it.
    if (path === '/api/owner/backup') {
      await writeBackup(env);
      return json({ ok: true, backup: await backupStatus(env) });
    }

    if (path === '/api/owner/invites') {
      const code = newToken();
      await env.DB.prepare('INSERT INTO invites (code, note) VALUES (?, ?)').bind(code, clean(b.note, 80)).run();
      return json({ ok: true, link: url.origin + '/start/' + code });
    }

    m = path.match(/^\/api\/owner\/invites\/(\d+)\/revoke$/);
    if (m) {
      await env.DB.prepare('DELETE FROM invites WHERE id = ? AND used_at IS NULL').bind(Number(m[1])).run();
      return json({ ok: true });
    }
    // A new link for an organizer who has lost both their link and the family's recovery code. Organizers only:
    // once one is back in, they make links for everyone else. The old link stops working, the new one is shown
    // to the owner this once, and the reset is recorded where the family's organizers will see it.
    m = path.match(/^\/api\/owner\/people\/(\d+)\/reset$/);
    if (m) {
      const id = Number(m[1]);
      const person = await env.DB.prepare(
        'SELECT id, family_id, name FROM people WHERE id = ? AND is_admin = 1 AND removed_at IS NULL'
      ).bind(id).first();
      if (!person) throw new HttpError(404, 'We could not find that organizer.');
      const token = newToken();
      await env.DB.batch([
        // Their password is cleared too, so they choose a new one after signing in with the new link.
        env.DB.prepare('UPDATE people SET token = ?, pass_hash = NULL WHERE id = ? AND is_admin = 1 AND removed_at IS NULL').bind(token, id),
        env.DB.prepare("INSERT INTO owner_actions (family_id, person_id, action) VALUES (?, ?, 'reset_link')").bind(person.family_id, id),
      ]);
      return json({ ok: true, name: person.name, link: url.origin + '/k/' + token });
    }
    throw new HttpError(404, 'Not found.');
  }

  let me = await requirePerson(request, env);
  const signedIn = me;

  // Recording for someone else. A relative sits with a person who will never open the app and answers that
  // person's questions with them: on these paths only, ?for=<person> makes the work theirs (their question,
  // their name on the story), and answers.recorded_by remembers who held the phone. Same family only.
  const forId = Number(url.searchParams.get('for') || 0);
  if (forId && forId !== me.id && FOR_PATHS.has(path)) {
    const other = await env.DB.prepare(
      `SELECT p.*, f.name AS family_name, f.access_code AS family_code FROM people p JOIN families f ON f.id = p.family_id
       WHERE p.id = ? AND p.family_id = ? AND p.removed_at IS NULL`
    ).bind(forId, me.family_id).first();
    if (!other) throw new HttpError(404, 'We could not find that person in your family.');
    me = { ...other, recorded_by: signedIn.id };
  }

  // People, quotes and story books: how the family's answers come together (src/together.js).
  const shared = await together({ json, HttpError, body, clean, TRACKS, requireAdmin, streakFor }, request, env, ctx, url, path, method, me);
  if (shared) return shared;

  if (path === '/api/me' && method === 'GET') {
    ctx.waitUntil(touch(env, me, url.origin));
    const subs = await env.DB.prepare('SELECT COUNT(*) AS n FROM push_subs WHERE person_id = ?').bind(me.id).first();
    return json({
      id: me.id,
      name: me.name,
      family: me.family_name,
      isAdmin: !!me.is_admin,
      hasPassword: !!me.pass_hash,
      familyCode: me.family_code || (await ensureAccessCode(env, me.family_id)),
      treeStarted: !!(await env.DB.prepare('SELECT 1 AS x FROM subjects WHERE family_id = ? AND (parent1_id IS NOT NULL OR partner_id IS NOT NULL OR born_year IS NOT NULL) LIMIT 1').bind(me.family_id).first()),
      tz: me.tz,
      notifyHour: me.notify_hour,
      devices: subs.n,
      link: url.origin + '/k/' + me.token,
      vapidKey: (await vapidKeys(env)).pub,
      tracks: TRACKS,
    }, 200, { 'set-cookie': sessionCookie(me.token) }); // each visit renews the sign-in for another 400 days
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
      env.DB.prepare('INSERT OR IGNORE INTO passed (person_id, question_id, day) VALUES (?, ?, ?)').bind(me.id, prompt.question_id, dayOf(prompt.day)),
      env.DB.prepare("UPDATE prompts SET question_id = ?, status = 'open' WHERE id = ?").bind(next.id, prompt.id),
    ]);
    return json(await todayPayload(env, me));
  }

  // Another question today, for someone in the mood to keep going. Only after the current one has an answer.
  if (path === '/api/today/more' && method === 'POST') {
    const prompt = await ensurePrompt(env, me);
    if (!prompt) throw new HttpError(409, 'There are no more questions right now.');
    if (!(await answerFor(env, prompt.id))) throw new HttpError(409, 'Answer this one first, or ask for a different question.');
    const day = dayOf(prompt.day);
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM prompts WHERE person_id = ? AND (day = ? OR day LIKE ?)').bind(me.id, day, day + '.%').first();
    if (n.n >= MAX_PER_DAY) throw new HttpError(409, 'That is a full day of stories. A new question comes tomorrow.');
    const next = await pickQuestion(env, me.id, prompt.question_id);
    if (!next) throw new HttpError(409, 'That was the last question we have for now.');
    await env.DB.prepare('INSERT OR IGNORE INTO prompts (person_id, day, question_id) VALUES (?, ?, ?)').bind(me.id, `${day}.${n.n + 1}`, next.id).run();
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

  /* answering. ?prompt=<id> names the question being answered, so a recording that could not be
     sent yesterday still lands on yesterday's question; without it, today's question is used. */

  if (path === '/api/answer' && method === 'PUT') {
    const prompt = await promptFor(env, me, url);
    const b = await body(request);
    const text = clean(b.body, 60000, true);
    await upsertAnswer(env, me, prompt, { body: text });
    return json(await promptPayload(env, me, prompt.id));
  }

  // The recording itself, streamed straight into storage. Every take is kept; none is replaced.
  if (path === '/api/answer/audio' && method === 'PUT') {
    const prompt = await promptFor(env, me, url);
    const take = takeId(url);
    const type = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const ext = AUDIO_EXT[type];
    if (!ext) throw new HttpError(415, 'That recording format is not supported.');
    const len = Number(request.headers.get('content-length') || 0);
    if (!len) throw new HttpError(411, 'The recording arrived empty. Please try again.');
    if (len > MAX_AUDIO_BYTES) throw new HttpError(413, 'That recording is too long. Please keep it under about 30 minutes.');

    // A phone that never heard our "saved" will send the same take again. It is stored once.
    const already = await env.DB.prepare('SELECT id FROM recordings WHERE take = ? AND person_id = ?').bind(take, me.id).first();
    if (!already) {
      // Each family has a cap on recording space, so one family cannot use up what all of them share.
      const space = await env.DB.prepare(
        `SELECT f.storage_cap_bytes AS cap, (SELECT COALESCE(SUM(audio_bytes), 0) FROM recordings WHERE family_id = f.id)
                + (SELECT COALESCE(SUM(photo_bytes), 0) FROM photos WHERE family_id = f.id) AS used
         FROM families f WHERE f.id = ?`
      ).bind(me.family_id).first();
      if (space.used + len > space.cap) {
        throw new HttpError(507, "Your family's recording space is full. Ask whoever invited your family to Yesterlore for more room. Nothing already saved is affected.");
      }
      const key = `f${me.family_id}/p${me.id}/${dayOf(prompt.day)}-${prompt.id}-${take}.${ext}`;
      await env.AUDIO.put(key, request.body, { httpMetadata: { contentType: type } });
      await upsertAnswer(env, me, prompt, { audio_key: key, audio_type: type, audio_bytes: len });
      const answer = await answerFor(env, prompt.id);
      await env.DB.prepare(
        'INSERT OR IGNORE INTO recordings (answer_id, person_id, family_id, take, audio_key, audio_type, audio_bytes) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).bind(answer.id, me.id, me.family_id, take, key, type, len).run();
    }
    return json(await promptPayload(env, me, prompt.id));
  }

  // The browser sends the same recording as base64 text; passing a string through keeps the Worker's CPU use tiny.
  if (path === '/api/answer/transcribe' && method === 'POST') {
    const prompt = await promptFor(env, me, url);
    const take = takeId(url);
    const rec = await env.DB.prepare('SELECT * FROM recordings WHERE take = ? AND person_id = ?').bind(take, me.id).first();
    if (!rec) throw new HttpError(404, 'That recording has not been saved yet.');
    const b64 = await request.text();
    if (!b64 || b64.length > MAX_TRANSCRIBE_CHARS) throw new HttpError(413, 'That recording is too long to write out automatically. The audio is saved.');
    if (!env.AI) throw new HttpError(503, 'Writing out recordings is not switched on yet. The audio is saved.');
    // A recording is written out once. A phone that asks again (it never heard our reply) gets the same words
    // back, and nothing is added to the answer a second time.
    if (rec.transcript) return json({ text: rec.transcript, ...(await promptPayload(env, me, prompt.id)) });
    let text = '';
    try {
      const out = await env.AI.run(WHISPER, { audio: b64 });
      text = String((out && out.text) || '').trim();
    } catch (err) {
      console.error('transcribe failed', err && err.message);
      throw new HttpError(502, 'We could not write out that recording. The audio is saved, and you can type the words yourself.');
    }
    // Nothing heard: leave the words as they are. Otherwise claim the write-out, so two requests for the same
    // recording cannot both add it.
    if (!text) return json({ text, ...(await promptPayload(env, me, prompt.id)) });
    const claimed = await env.DB.prepare("UPDATE recordings SET transcript = ? WHERE id = ? AND (transcript IS NULL OR transcript = '')").bind(text, rec.id).run();
    if (!claimed.meta.changes) return json({ text, ...(await promptPayload(env, me, prompt.id)) });
    const existing = await answerFor(env, prompt.id);
    // Only the newest recording changes the written words. An untouched earlier transcript is replaced by
    // the new one; anything the person typed or corrected is kept, with the new words added after it.
    if (existing && existing.audio_key === rec.audio_key) {
      const had = existing.body;
      const untouched = !had || had === (existing.transcript || '');
      const nextBody = untouched ? text : text ? had + '\n\n' + text : had;
      await upsertAnswer(env, me, prompt, { transcript: text, body: nextBody });
    }
    return json({ text, ...(await promptPayload(env, me, prompt.id)) });
  }

  /* past answers */

  if (path === '/api/answers' && method === 'GET') {
    const rows = await env.DB.prepare(
      `SELECT a.id, a.day, a.body, a.audio_key, a.updated_at, q.text AS question, q.track,
              (SELECT group_concat(ph.id) FROM photos ph WHERE ph.answer_id = a.id AND ph.removed_at IS NULL) AS photo_ids,
              (SELECT pr.name FROM people pr WHERE pr.id = a.recorded_by) AS recorded_by_name
       FROM answers a JOIN questions q ON q.id = a.question_id
       WHERE a.person_id = ? ORDER BY a.day DESC, a.id DESC LIMIT 1000`
    ).bind(me.id).all();
    const recs = await env.DB.prepare(
      'SELECT id, answer_id, audio_key, created_at FROM recordings WHERE person_id = ? ORDER BY id DESC'
    ).bind(me.id).all();
    return json({ answers: rows.results.map((a) => shapeAnswer(a, recs.results)) });
  }

  m = path.match(/^\/api\/answers\/(\d+)$/);
  if (m && method === 'PATCH') {
    const b = await body(request);
    const text = clean(b.body, 60000, true);
    const answer = await env.DB.prepare('SELECT * FROM answers WHERE id = ? AND person_id = ?').bind(Number(m[1]), me.id).first();
    if (!answer) throw new HttpError(404, 'We could not find that answer.');
    await saveBody(env, answer, text);
    return json({ ok: true });
  }

  /* taking everything out */

  // Everyone in the family, by name: who you can record for, and who you can ask a question.
  if (path === '/api/family/tellers' && method === 'GET') {
    const rows = await env.DB.prepare('SELECT id, name FROM people WHERE family_id = ? AND removed_at IS NULL ORDER BY name').bind(me.family_id).all();
    return json({ people: rows.results.map((p) => ({ id: p.id, name: p.name, you: p.id === signedIn.id })) });
  }

  // Ask a relative a question. It becomes that person's next question, marked with who asked.
  if (path === '/api/family/ask' && method === 'POST') {
    const b = await body(request);
    const text = clean(b.text, 320);
    if (text.length < 12) throw new HttpError(400, 'Please write a little more, so they know what you are asking.');
    if (text.length > 300) throw new HttpError(400, 'Please keep the question under 300 characters.');
    const target = await env.DB.prepare('SELECT id, name FROM people WHERE id = ? AND family_id = ? AND removed_at IS NULL').bind(Number(b.personId), me.family_id).first();
    if (!target) throw new HttpError(404, 'We could not find that person in your family.');
    if (target.id === me.id) throw new HttpError(400, 'Pick someone else in the family to ask.');
    const waiting = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM questions q WHERE q.person_id = ?1 AND q.source = 'family' AND q.id NOT IN (SELECT question_id FROM prompts WHERE person_id = ?1)"
    ).bind(target.id).first();
    if (waiting.n >= 20) throw new HttpError(409, `${target.name} already has plenty of questions waiting from the family. Try again once they have answered a few.`);
    await env.DB.prepare(
      "INSERT INTO questions (track, text, source, person_id, asked_by, created_at) VALUES ('asked', ?, 'family', ?, ?, datetime('now'))"
    ).bind(text, target.id, me.id).run();
    return json({ ok: true, name: target.name });
  }

  // A photo for a story, added by the teller or by whoever recorded it for them. Kept like a recording.
  m = path.match(/^\/api\/answers\/(\d+)\/photo$/);
  if (m && method === 'PUT') {
    const answer = await env.DB.prepare('SELECT id, person_id, family_id, recorded_by FROM answers WHERE id = ? AND family_id = ?').bind(Number(m[1]), me.family_id).first();
    if (!answer || (answer.person_id !== me.id && answer.recorded_by !== me.id)) throw new HttpError(404, 'We could not find that story.');
    const type = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const ext = PHOTO_TYPES[type];
    if (!ext) throw new HttpError(415, 'Please choose a photo (JPEG, PNG or WebP).');
    const bytes = await request.arrayBuffer();
    if (!bytes.byteLength) throw new HttpError(400, 'That photo was empty.');
    if (bytes.byteLength > MAX_PHOTO_BYTES) throw new HttpError(413, 'That photo is too large.');
    const have = await env.DB.prepare('SELECT COUNT(*) AS n FROM photos WHERE answer_id = ? AND removed_at IS NULL').bind(answer.id).first();
    if (have.n >= MAX_PHOTOS) throw new HttpError(409, `A story can hold ${MAX_PHOTOS} photos.`);
    const space = await env.DB.prepare(
      `SELECT f.storage_cap_bytes AS cap, (SELECT COALESCE(SUM(audio_bytes), 0) FROM recordings WHERE family_id = f.id)
              + (SELECT COALESCE(SUM(photo_bytes), 0) FROM photos WHERE family_id = f.id) AS used FROM families f WHERE f.id = ?`
    ).bind(me.family_id).first();
    if (space.used + bytes.byteLength > space.cap) throw new HttpError(507, "Your family's storage space is full. Ask whoever invited your family to Yesterlore for more room. Nothing already saved is affected.");
    const key = `f${answer.family_id}/p${answer.person_id}/photos/${answer.id}-${crypto.randomUUID()}.${ext}`;
    await env.AUDIO.put(key, bytes, { httpMetadata: { contentType: type } });
    await env.DB.prepare('INSERT INTO photos (answer_id, person_id, family_id, added_by, photo_key, photo_type, photo_bytes) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(answer.id, answer.person_id, answer.family_id, me.id, key, type, bytes.byteLength).run();
    const now = await env.DB.prepare('SELECT group_concat(id) AS ids FROM photos WHERE answer_id = ? AND removed_at IS NULL').bind(answer.id).first();
    return json({ ok: true, photos: photoList(now.ids) });
  }

  // Taking a photo off a story hides it. The file itself is kept, like everything else a person gives us.
  m = path.match(/^\/api\/photos\/(\d+)\/remove$/);
  if (m && method === 'POST') {
    const photo = await env.DB.prepare(
      'SELECT ph.id, ph.answer_id, a.person_id, a.recorded_by FROM photos ph JOIN answers a ON a.id = ph.answer_id WHERE ph.id = ? AND ph.family_id = ? AND ph.removed_at IS NULL'
    ).bind(Number(m[1]), me.family_id).first();
    if (!photo || (photo.person_id !== me.id && photo.recorded_by !== me.id)) throw new HttpError(404, 'We could not find that photo.');
    await env.DB.prepare("UPDATE photos SET removed_at = datetime('now') WHERE id = ?").bind(photo.id).run();
    const now = await env.DB.prepare('SELECT group_concat(id) AS ids FROM photos WHERE answer_id = ? AND removed_at IS NULL').bind(photo.answer_id).first();
    return json({ ok: true, photos: photoList(now.ids) });
  }

  if (path === '/api/export' && method === 'GET') {
    const out = await exportData(env, me, url.origin);
    // Added 2026-12: the family tree, with names in place of ids so it reads on its own.
    const tree = await treeList(env, me.family_id);
    const nameOf = new Map(tree.map((t) => [t.id, t.name]));
    out.tree = tree.filter((t) => t.bornYear || t.diedYear || t.birthplace || t.parents.length || t.partner)
      .map((t) => ({ name: t.name, bornYear: t.bornYear, diedYear: t.diedYear, birthplace: t.birthplace, parents: t.parents.map((id) => nameOf.get(id)), partner: t.partner ? nameOf.get(t.partner) : null }));
    return json(out);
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

  /* organizers: people and their links */

  if (path === '/api/people' && method === 'GET') {
    requireAdmin(me);
    const rows = await env.DB.prepare(
      `SELECT p.id, p.name, p.is_admin, p.token, p.last_seen, p.notify_hour, p.pass_hash,
              (SELECT COUNT(*) FROM answers a WHERE a.person_id = p.id) AS answers,
              (SELECT COUNT(*) FROM push_subs s WHERE s.person_id = p.id) AS devices
       FROM people p WHERE p.family_id = ? AND p.removed_at IS NULL ORDER BY p.is_admin DESC, p.name`
    ).bind(me.family_id).all();
    const resets = await env.DB.prepare(
      `SELECT o.created_at, p.name FROM owner_actions o JOIN people p ON p.id = o.person_id
       WHERE o.family_id = ? AND o.action = 'reset_link' ORDER BY o.id DESC LIMIT 20`
    ).bind(me.family_id).all();
    return json({
      people: rows.results.map((p) => ({
        id: p.id, name: p.name, isAdmin: !!p.is_admin, link: url.origin + '/k/' + p.token,
        lastSeen: p.last_seen, answers: p.answers, reminders: p.devices > 0, you: p.id === me.id, hasPassword: !!p.pass_hash,
      })),
      accessCode: await ensureAccessCode(env, me.family_id),
      ownerResets: resets.results.map((r) => ({ name: r.name, at: r.created_at })),
    });
  }

  if (path === '/api/people' && method === 'POST') {
    requireAdmin(me);
    const b = await body(request);
    const name = clean(b.name, 60);
    if (!name) throw new HttpError(400, 'Please give a name.');
    // Is this someone the family tree already names? If a living, unlinked tree entry has this exact name, ask
    // before making a second one. The organizer answers: link to that entry (treeId) or a different person (separate).
    const named = await env.DB.prepare(
      `SELECT id, name, born_year, birthplace FROM subjects
       WHERE family_id = ? AND name = ? COLLATE NOCASE AND person_id IS NULL AND died_year IS NULL ORDER BY id`
    ).bind(me.family_id, name).all();
    const treeId = Number(b.treeId) || 0;
    if (treeId && !named.results.some((r) => r.id === treeId)) throw new HttpError(400, 'That tree entry cannot be linked. Open the tree and invite them from there.');
    if (named.results.length && !treeId && !b.separate) {
      return json({ ok: false, ask: 'tree', matches: named.results.map((r) => ({ id: r.id, name: r.name, bornYear: r.born_year, birthplace: r.birthplace || '' })) });
    }
    const token = newToken();
    if (treeId) {
      const done = await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO people (family_id, name, token, tz, notify_hour)
           SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM subjects WHERE id = ?6 AND family_id = ?1 AND person_id IS NULL)`
        ).bind(me.family_id, name, token, me.tz, me.notify_hour, treeId),
        env.DB.prepare(
          'UPDATE subjects SET person_id = (SELECT id FROM people WHERE token = ?1 AND family_id = ?2) WHERE id = ?3 AND family_id = ?2 AND person_id IS NULL'
        ).bind(token, me.family_id, treeId),
      ]);
      if (!done[1].meta.changes) throw new HttpError(409, name + ' was just linked by someone else. Look under Settings.');
      return json({ ok: true, linked: true, link: url.origin + '/k/' + token });
    }
    await env.DB.prepare('INSERT INTO people (family_id, name, token, tz, notify_hour) VALUES (?, ?, ?, ?, ?)')
      .bind(me.family_id, name, token, me.tz, me.notify_hour).run();
    return json({ ok: true, link: url.origin + '/k/' + token });
  }

  // Invite someone who is a name on the family tree. Their new account is tied to that tree entry, so the
  // stories already told about them, their years and their place on the tree are theirs from the first sign-in.
  // Organizers only, the same as adding a person. Nobody who has died, and nobody who already signs in.
  m = path.match(/^\/api\/family\/tree\/person\/(\d+)\/invite$/);
  if (m && method === 'POST') {
    requireAdmin(me);
    const sid = Number(m[1]);
    const s = await env.DB.prepare('SELECT id, name, person_id, died_year FROM subjects WHERE id = ? AND family_id = ?').bind(sid, me.family_id).first();
    if (!s) throw new HttpError(404, 'We could not find that person on your tree.');
    if (s.person_id) throw new HttpError(400, s.name + ' is already on Yesterlore. Send their link from Settings.');
    if (s.died_year) throw new HttpError(400, 'The tree says ' + s.name + ' has died, so there is nobody to invite.');
    // Someone with this exact name already signs in: ask before making a second account. If they are the same
    // person, the organizer should combine the two entries instead.
    const b = await body(request);
    const twin = await env.DB.prepare(
      'SELECT id FROM people WHERE family_id = ? AND name = ? COLLATE NOCASE AND removed_at IS NULL LIMIT 1'
    ).bind(me.family_id, s.name).first();
    if (twin && !b.separate) return json({ ok: false, ask: 'member', name: s.name });
    const token = newToken();
    const done = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO people (family_id, name, token, tz, notify_hour)
         SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM subjects WHERE id = ?6 AND family_id = ?1 AND person_id IS NULL)`
      ).bind(me.family_id, s.name, token, me.tz, me.notify_hour, sid),
      env.DB.prepare(
        'UPDATE subjects SET person_id = (SELECT id FROM people WHERE token = ?1 AND family_id = ?2) WHERE id = ?3 AND family_id = ?2 AND person_id IS NULL'
      ).bind(token, me.family_id, sid),
    ]);
    if (!done[1].meta.changes) throw new HttpError(409, s.name + ' was just invited by someone else. Send their link from Settings.');
    return json({ ok: true, name: s.name, link: url.origin + '/k/' + token });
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

  // Your own password: choose one, change it, or (if you are not an organizer) go back to having none.
  if (path === '/api/me/password' && method === 'POST') {
    const b = await body(request);
    if (b.remove) {
      if (me.is_admin) throw new HttpError(400, 'Organizers need a password, because they can change the family and download everything.');
      await env.DB.prepare('UPDATE people SET pass_hash = NULL WHERE id = ?').bind(me.id).run();
      return json({ ok: true, hasPassword: false });
    }
    await env.DB.prepare('UPDATE people SET pass_hash = ? WHERE id = ?').bind(await hashPassword(goodPassword(b.password)), me.id).run();
    return json({ ok: true, hasPassword: true });
  }

  // An organizer clears a relative's forgotten password. The relative then signs in by tapping their name.
  m = path.match(/^\/api\/people\/(\d+)\/password\/clear$/);
  if (m && method === 'POST') {
    requireAdmin(me);
    const res = await env.DB.prepare('UPDATE people SET pass_hash = NULL WHERE id = ? AND family_id = ? AND removed_at IS NULL').bind(Number(m[1]), me.family_id).run();
    if (!res.meta.changes) throw new HttpError(404, 'We could not find that person.');
    return json({ ok: true });
  }

  // A new family code. The old one stops working at once; nobody already signed in is affected.
  if (path === '/api/family/access-code' && method === 'POST') {
    requireAdmin(me);
    return json({ ok: true, accessCode: await ensureAccessCode(env, me.family_id, true) });
  }

  // A new recovery code for this family. The old one stops working; the new one is shown this once.
  if (path === '/api/family/recovery' && method === 'POST') {
    requireAdmin(me);
    const recovery = newRecoveryCode();
    await env.DB.prepare('UPDATE families SET recovery_hash = ? WHERE id = ?').bind(await sha256hex(normalCode(recovery)), me.family_id).run();
    return json({ ok: true, recoveryCode: recovery });
  }

  // A second organizer means the family is never locked out because one person is unavailable.
  m = path.match(/^\/api\/people\/(\d+)\/organizer$/);
  if (m && method === 'POST') {
    requireAdmin(me);
    const b = await body(request);
    const id = Number(m[1]);
    if (id === me.id && !b.on) throw new HttpError(400, 'Ask another organizer to change your role, so the family always has one.');
    const res = await env.DB.prepare('UPDATE people SET is_admin = ? WHERE id = ? AND family_id = ? AND removed_at IS NULL')
      .bind(b.on ? 1 : 0, id, me.family_id).run();
    if (!res.meta.changes) throw new HttpError(404, 'We could not find that person.');
    return json({ ok: true });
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

function takeId(url) {
  const take = url.searchParams.get('take') || '';
  if (!/^[a-z0-9-]{8,40}$/.test(take)) throw new HttpError(400, 'The recording arrived without its label. Please try again.');
  return take;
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

// Next question for this person. A question is used up only once it has been answered, so one that was
// skipped or missed comes round again after the ones never shown. Among equals, the least-seen track wins.
// Adds any question in src/question-bank.js that the database does not have yet. Checked once each time the
// Worker starts; each insert skips a text that is already there, so running it twice adds nothing.
let bankReady = false;
async function ensureBank(env) {
  if (bankReady) return;
  const have = await env.DB.prepare("SELECT COUNT(*) AS n FROM questions WHERE source = 'bank'").first();
  if (have.n < BANK.length) {
    const add = env.DB.prepare(
      "INSERT INTO questions (track, text, source) SELECT ?1, ?2, 'bank' WHERE NOT EXISTS (SELECT 1 FROM questions WHERE text = ?2 AND person_id IS NULL)"
    );
    for (let i = 0; i < BANK.length; i += 50) await env.DB.batch(BANK.slice(i, i + 50).map(([track, text]) => add.bind(track, text)));
  }
  bankReady = true;
}

async function pickQuestion(env, personId, exceptId = 0) {
  await ensureBank(env);
  // A question a relative wrote for this person comes before anything else.
  const fromFamily = await env.DB.prepare(
    `SELECT q.id, q.track, q.text FROM questions q
     WHERE q.active = 1 AND q.person_id = ?1 AND q.source = 'family' AND q.id != ?2
       AND q.id NOT IN (SELECT question_id FROM answers WHERE person_id = ?1)
       AND q.id NOT IN (SELECT question_id FROM passed WHERE person_id = ?1)
       AND q.id NOT IN (SELECT question_id FROM prompts WHERE person_id = ?1)
     ORDER BY q.id LIMIT 1`
  ).bind(personId, exceptId).first();
  if (fromFamily) return fromFamily;
  // A follow-up written for this person and never yet asked. q.person_id = ?1 is what keeps one family's
  // details out of another family's questions: never loosen it.
  const thread = (waitHours) => env.DB.prepare(
    `SELECT q.id, q.track, q.text FROM questions q
     WHERE q.active = 1 AND q.person_id = ?1 AND q.id != ?2
       AND (q.created_at IS NULL OR q.created_at <= datetime('now', ?3))
       AND q.id NOT IN (SELECT question_id FROM answers WHERE person_id = ?1)
       AND q.id NOT IN (SELECT question_id FROM passed WHERE person_id = ?1)
       AND q.id NOT IN (SELECT question_id FROM prompts WHERE person_id = ?1)
     ORDER BY q.id LIMIT 1`
  ).bind(personId, exceptId, `-${waitHours} hours`).first();
  const share = env.FOLLOWUP_SHARE != null ? Number(env.FOLLOWUP_SHARE) : FOLLOWUP_SHARE;
  if (Math.random() < share) {
    const mine = await thread(env.FOLLOWUP_WAIT_HOURS != null ? Number(env.FOLLOWUP_WAIT_HOURS) : FOLLOWUP_WAIT_HOURS);
    if (mine) return mine;
  }
  // Otherwise the shared list (person_id IS NULL), from the track this person has been asked least.
  const sql = (usePassed) => `
    SELECT q.id, q.track, q.text FROM questions q
    WHERE q.active = 1 AND q.person_id IS NULL AND q.id != ?2
      AND q.id NOT IN (SELECT question_id FROM answers WHERE person_id = ?1)
      ${usePassed ? '' : 'AND q.id NOT IN (SELECT question_id FROM passed WHERE person_id = ?1)'}
    ORDER BY (SELECT COUNT(*) FROM prompts p WHERE p.person_id = ?1 AND p.question_id = q.id) ASC,
             (SELECT COUNT(*) FROM prompts p JOIN questions q2 ON q2.id = p.question_id
              WHERE p.person_id = ?1 AND q2.track = q.track) ASC, RANDOM()
    LIMIT 1`;
  const fresh = await env.DB.prepare(sql(false)).bind(personId, exceptId).first();
  // Asked everything on the shared list at least once? Their own follow-ups come first, with no wait.
  const asked = fresh && await env.DB.prepare('SELECT 1 AS x FROM prompts WHERE person_id = ? AND question_id = ?').bind(personId, fresh.id).first();
  if (fresh && !asked) return fresh;
  const mine = await thread(0);
  if (mine) return mine;
  if (fresh) return fresh;
  // Everything else has been asked: bring back the ones they swapped away.
  return env.DB.prepare(sql(true)).bind(personId, exceptId).first();
}

async function ensurePrompt(env, me) {
  const { day } = localNow(me.tz);
  // The newest of today's questions: the day's first, or the latest extra one the person asked for.
  const find = () => env.DB.prepare('SELECT * FROM prompts WHERE person_id = ? AND (day = ? OR day LIKE ?) ORDER BY id DESC LIMIT 1')
    .bind(me.id, day, day + '.%').first();
  let prompt = await find();
  if (prompt) return prompt;
  const q = await pickQuestion(env, me.id);
  if (!q) return null;
  await env.DB.prepare('INSERT OR IGNORE INTO prompts (person_id, day, question_id) VALUES (?, ?, ?)').bind(me.id, day, q.id).run();
  return find();
}

// The question an answer belongs to: the one named by ?prompt= (it must be this person's), else today's.
async function promptFor(env, me, url) {
  const id = Number(url.searchParams.get('prompt') || 0);
  const prompt = id
    ? await env.DB.prepare('SELECT * FROM prompts WHERE id = ? AND person_id = ?').bind(id, me.id).first()
    : await ensurePrompt(env, me);
  if (!prompt) throw new HttpError(id ? 404 : 409, id ? 'We could not find that question.' : 'There is no question to answer today.');
  return prompt;
}

// A streak is days in a row on which a person told a story, or recorded one for someone else, counted on their own
// calendar. It stays alive through today if yesterday counted, so nobody loses it before they have had the
// chance to answer. Counted from what is already kept; nothing extra is stored.
const localDay = (iso, tz) => localNow(tz, new Date(iso)).day;
const dayBefore = (day) => new Date(Date.parse(day + 'T12:00:00Z') - 86400000).toISOString().slice(0, 10);
async function streakFor(env, me) {
  const rows = await env.DB.prepare(
    `SELECT created_at FROM answers
     WHERE ((person_id = ?1 AND recorded_by IS NULL) OR recorded_by = ?1) AND (body != '' OR audio_key IS NOT NULL)
     ORDER BY id DESC LIMIT 1500`
  ).bind(me.id).all();
  const days = new Set(rows.results.map((r) => localDay(r.created_at.replace(' ', 'T') + 'Z', me.tz)));
  const today = localNow(me.tz).day;
  let run = 0;
  for (let d = days.has(today) ? today : dayBefore(today); days.has(d); d = dayBefore(d)) run++;
  let best = 0;
  for (const d of days) {
    let n = 1;
    for (let x = dayBefore(d); days.has(x); x = dayBefore(x)) n++;
    if (n > best) best = n;
  }
  return { days: run, today: days.has(today), best };
}

async function answerFor(env, promptId) {
  return env.DB.prepare(
    `SELECT a.*, (SELECT group_concat(ph.id) FROM photos ph WHERE ph.answer_id = a.id AND ph.removed_at IS NULL) AS photo_ids,
              (SELECT pr.name FROM people pr WHERE pr.id = a.recorded_by) AS recorded_by_name
     FROM answers a WHERE a.prompt_id = ?`
  ).bind(promptId).first();
}

// Changing the written words always files the old version first. The version filed is whatever is stored at
// the moment of the change, read inside the same transaction, never what this request read a moment earlier:
// two saves landing together (a second phone, or a recording being written out while someone types) each file
// what they replace, so no version can vanish between them.
async function saveBody(env, answer, text) {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO answer_revisions (answer_id, body) SELECT id, body FROM answers WHERE id = ?1 AND body != '' AND body != ?2").bind(answer.id, text),
    env.DB.prepare("UPDATE answers SET body = ?2, updated_at = datetime('now') WHERE id = ?1 AND body != ?2").bind(answer.id, text),
  ]);
}

async function upsertAnswer(env, me, prompt, fields) {
  let existing = await answerFor(env, prompt.id);
  let made = null;
  if (!existing) {
    // Two first saves landing together: one makes the answer, the other finds it made and adds to it below.
    made = await env.DB.prepare(
      `INSERT INTO answers (recorded_by, prompt_id, person_id, family_id, question_id, day, body, transcript, audio_key, audio_type, audio_bytes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(prompt_id) DO NOTHING`
    ).bind(
      me.recorded_by ?? null, prompt.id, me.id, me.family_id, prompt.question_id, dayOf(prompt.day),
      fields.body || '', fields.transcript ?? null, fields.audio_key ?? null, fields.audio_type ?? null, fields.audio_bytes ?? null
    ).run();
    if (!made.meta.changes) existing = await answerFor(env, prompt.id);
  }
  if (existing) {
    const { body: text, ...rest } = fields;
    const cols = Object.keys(rest);
    if (cols.length) {
      await env.DB.prepare(`UPDATE answers SET ${cols.map((c) => c + ' = ?').join(', ')}, updated_at = datetime('now') WHERE id = ?`)
        .bind(...cols.map((c) => rest[c]), existing.id).run();
    }
    if (text !== undefined) await saveBody(env, existing, text);
  }
  const now = await answerFor(env, prompt.id);
  const answered = !!(now.body || now.audio_key);
  await env.DB.prepare('UPDATE prompts SET status = ? WHERE id = ?').bind(answered ? 'answered' : 'open', prompt.id).run();
}

function shapeAnswer(a, recordings = []) {
  const takes = recordings.filter((r) => r.answer_id === a.id);
  const earlier = takes.filter((r) => r.audio_key !== a.audio_key);
  return {
    id: a.id, day: a.day, body: a.body, hasAudio: !!a.audio_key,
    audioUrl: a.audio_key ? `/audio/${a.id}?v=${encodeURIComponent(a.audio_key.slice(-24))}` : null,
    earlier: earlier.map((r) => ({ id: r.id, url: `/audio/r/${r.id}`, at: r.created_at })),
    question: a.question, track: a.track, trackName: TRACKS[a.track] || a.track,
    photos: photoList(a.photo_ids), recordedBy: a.recorded_by_name || null,
  };
}

async function promptPayload(env, me, promptId) {
  const prompt = await env.DB.prepare('SELECT * FROM prompts WHERE id = ? AND person_id = ?').bind(promptId, me.id).first();
  if (!prompt) return { prompt: null, answer: null };
  const q = await env.DB.prepare(
    'SELECT q.id, q.track, q.text, (SELECT name FROM people WHERE id = q.asked_by) AS asked_by_name FROM questions q WHERE q.id = ?'
  ).bind(prompt.question_id).first();
  const a = await env.DB.prepare('SELECT id, day, body, audio_key, updated_at FROM answers WHERE prompt_id = ?').bind(prompt.id).first();
  const recs = a ? (await env.DB.prepare('SELECT id, answer_id, audio_key, created_at FROM recordings WHERE answer_id = ? ORDER BY id DESC').bind(a.id).all()).results : [];
  // "Another question" is offered only on today's newest question, once it has an answer, up to the daily limit.
  const day = dayOf(prompt.day);
  const today = await env.DB.prepare('SELECT COUNT(*) AS n, MAX(id) AS newest FROM prompts WHERE person_id = ? AND (day = ? OR day LIKE ?)').bind(me.id, day, day + '.%').first();
  return {
    prompt: { id: prompt.id, day, extra: String(prompt.day).length > 10, status: prompt.status, question: q.text, track: q.track, trackName: TRACKS[q.track] || q.track, askedBy: q.asked_by_name || null },
    answer: a ? shapeAnswer({ ...a, question: q.text, track: q.track }, recs) : null,
    todayCount: today.n,
    streak: await streakFor(env, me),
    canMore: !!a && today.newest === prompt.id && day === localNow(me.tz).day && today.n < MAX_PER_DAY,
  };
}

async function todayPayload(env, me) {
  const prompt = await ensurePrompt(env, me);
  if (!prompt) return { prompt: null, answer: null };
  return promptPayload(env, me, prompt.id);
}

/* ---------- audio playback ---------- */

// /audio/<answer id> is the newest recording of an answer; /audio/r/<recording id> is one particular take.
// Anyone in the same family may listen. Range requests are honoured because iPhones require them to play audio.
// A photo is shown only to the family it belongs to, and not at all once it has been taken off its story.
async function servePhoto(env, me, id) {
  const row = await env.DB.prepare('SELECT photo_key, photo_type, family_id FROM photos WHERE id = ? AND removed_at IS NULL').bind(id).first();
  if (!row || row.family_id !== me.family_id) throw new HttpError(404, 'Not found.');
  const obj = await env.AUDIO.get(row.photo_key);
  if (!obj) throw new HttpError(404, 'Not found.');
  return new Response(obj.body, { headers: { 'content-type': row.photo_type, 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff' } });
}

async function serveAudio(request, env, me, rest) {
  let row;
  if (rest.startsWith('r/')) {
    row = await env.DB.prepare('SELECT audio_key, audio_type, family_id FROM recordings WHERE id = ?').bind(Number(rest.slice(2))).first();
  } else {
    row = await env.DB.prepare('SELECT audio_key, audio_type, family_id FROM answers WHERE id = ?').bind(Number(rest)).first();
  }
  if (!row || !row.audio_key || row.family_id !== me.family_id) throw new HttpError(404, 'Recording not found.');
  const range = parseRange(request.headers.get('range'));
  const obj = await env.AUDIO.get(row.audio_key, range ? { range } : undefined);
  if (!obj) throw new HttpError(404, 'Recording not found.');
  const headers = new Headers({
    'content-type': row.audio_type || 'application/octet-stream',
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

/* ---------- taking everything out, and the daily copy ---------- */

// Everything a person may see, in one plain file: an organizer gets the whole family, anyone else their own.
// Each recording carries the address to fetch it from, so the app can pack text and audio into one download.
async function exportData(env, me, origin) {
  const whole = !!me.is_admin;
  const where = whole ? 'a.family_id = ?' : 'a.person_id = ?';
  const arg = whole ? me.family_id : me.id;
  const answers = await env.DB.prepare(
    `SELECT a.id, a.day, a.body, a.transcript, a.created_at, a.updated_at, p.id AS person_id, p.name AS person,
            q.text AS question, q.track,
            (SELECT pr.name FROM people pr WHERE pr.id = a.recorded_by) AS recorded_by,
            (SELECT pa.name FROM people pa WHERE pa.id = q.asked_by) AS asked_by
     FROM answers a JOIN people p ON p.id = a.person_id JOIN questions q ON q.id = a.question_id
     WHERE ${where} ORDER BY p.name, a.day, a.id`
  ).bind(arg).all();
  const pics = await env.DB.prepare(
    `SELECT ph.id, ph.answer_id, ph.photo_key, ph.photo_type, ph.photo_bytes, ph.created_at
     FROM photos ph JOIN answers a ON a.id = ph.answer_id WHERE ${where} AND ph.removed_at IS NULL ORDER BY ph.id`
  ).bind(arg).all();
  const recs = await env.DB.prepare(
    `SELECT r.id, r.answer_id, r.audio_key, r.audio_type, r.audio_bytes, r.transcript, r.created_at
     FROM recordings r JOIN answers a ON a.id = r.answer_id WHERE ${where} ORDER BY r.id`
  ).bind(arg).all();
  const revs = await env.DB.prepare(
    `SELECT v.answer_id, v.body, v.created_at FROM answer_revisions v JOIN answers a ON a.id = v.answer_id
     WHERE ${where} ORDER BY v.id`
  ).bind(arg).all();
  const about = await env.DB.prepare(
    `SELECT m.answer_id, s.name FROM mentions m JOIN subjects s ON s.id = m.subject_id JOIN answers a ON a.id = m.answer_id
     WHERE ${where} AND m.source != 'no' ORDER BY s.name`
  ).bind(arg).all();
  const quoted = await env.DB.prepare(
    `SELECT qt.answer_id, qt.text FROM quotes qt JOIN answers a ON a.id = qt.answer_id WHERE ${where} ORDER BY qt.id`
  ).bind(arg).all();
  // Story books belong to the whole family, so everyone's copy includes them.
  const bookRows = await env.DB.prepare('SELECT * FROM books WHERE family_id = ? ORDER BY id').bind(me.family_id).all();
  const books = [];
  for (const b of bookRows.results) {
    const full = await bookPayload(env, b);
    books.push({
      id: full.id, title: full.title, madeAt: full.made, options: full.options,
      file: `books/${String(full.id).padStart(2, '0')}-${fileSafe(full.title)}.html`,
      // Checked direct quotes are marked [[Q:answer number]]words[[/Q]]; everything else is retold.
      chapters: full.chapters.map((c) => ({ title: c.title, text: c.body })),
      sources: full.sources,
    });
  }
  return {
    app: 'Yesterlore',
    format: 1,
    exportedAt: new Date().toISOString(),
    family: me.family_name,
    scope: whole ? 'family' : 'mine',
    books,
    answers: answers.results.map((a) => ({
      id: a.id, person: a.person, day: a.day, track: TRACKS[a.track] || a.track, question: a.question,
      words: a.body, machineTranscript: a.transcript, createdAt: a.created_at, updatedAt: a.updated_at,
      about: about.results.filter((x) => x.answer_id === a.id).map((x) => x.name),
      quotes: quoted.results.filter((x) => x.answer_id === a.id).map((x) => x.text),
      earlierVersions: revs.results.filter((v) => v.answer_id === a.id).map((v) => ({ words: v.body, replacedAt: v.created_at })),
      recordings: recs.results.filter((r) => r.answer_id === a.id).map((r) => ({
        id: r.id, type: r.audio_type, bytes: r.audio_bytes, recordedAt: r.created_at, machineTranscript: r.transcript,
        file: `audio/${fileSafe(a.person)}/${a.day}-answer${a.id}-take${r.id}.${AUDIO_EXT[r.audio_type] || 'bin'}`,
        url: `${origin}/audio/r/${r.id}`,
      })),
      // Added 2026-12: who held the phone if not the teller, who in the family asked the question, and photos.
      recordedBy: a.recorded_by || null,
      askedBy: a.asked_by || null,
      photos: pics.results.filter((ph) => ph.answer_id === a.id).map((ph) => ({
        id: ph.id, type: ph.photo_type, bytes: ph.photo_bytes, addedAt: ph.created_at,
        file: `photos/${fileSafe(a.person)}/${a.day}-answer${a.id}-photo${ph.id}.${PHOTO_TYPES[ph.photo_type] || 'bin'}`,
        url: `${origin}/photo/${ph.id}`,
      })),
    })),
  };
}

function fileSafe(name) {
  return String(name).normalize('NFKD').replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'person';
}

// Once a day the whole database is written into the bucket as one dated file, so the words exist in a second
// place beside the recordings. Sign-in links, invitation codes, recovery codes and signing keys are left out:
// they can be reissued, and a backup should not be able to sign anyone in.
async function writeBackup(env) {
  const day = new Date().toISOString().slice(0, 10);
  const tables = {
    families: 'SELECT id, name, created_at, storage_cap_bytes FROM families',
    invites: 'SELECT id, note, created_at, used_at, family_id FROM invites',
    people: 'SELECT id, family_id, name, is_admin, tz, notify_hour, last_seen, removed_at, created_at FROM people',
    questions: 'SELECT * FROM questions',
    prompts: 'SELECT * FROM prompts',
    passed: 'SELECT * FROM passed',
    answers: 'SELECT * FROM answers',
    recordings: 'SELECT * FROM recordings',
    owner_actions: 'SELECT * FROM owner_actions',
    photos: 'SELECT * FROM photos',
    answer_revisions: 'SELECT * FROM answer_revisions',
    subject_revisions: 'SELECT * FROM subject_revisions',
    subjects: 'SELECT * FROM subjects',
    mentions: 'SELECT * FROM mentions',
    quotes: 'SELECT * FROM quotes',
    books: 'SELECT * FROM books',
    book_chapters: 'SELECT * FROM book_chapters',
  };
  const out = { app: 'Yesterlore', kind: 'database-backup', format: 1, writtenAt: new Date().toISOString(), tables: {} };
  for (const [name, sql] of Object.entries(tables)) out.tables[name] = (await env.DB.prepare(sql).all()).results;
  await env.AUDIO.put(`backups/yesterlore-${day}.json`, JSON.stringify(out), { httpMetadata: { contentType: 'application/json' } });
  // While we are here, confirm every recording the database knows about is really in the bucket.
  const check = { at: new Date().toISOString(), ...(await checkRecordings(env)) };
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('backup_check', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(JSON.stringify(check)).run();
  return day;
}

// Compares the recordings on record with the files in the bucket. It lists the bucket a thousand at a time
// instead of asking for each file, so it stays cheap; past 20,000 files it says the check was not complete.
async function checkRecordings(env) {
  const want = (await env.DB.prepare('SELECT audio_key FROM recordings UNION ALL SELECT photo_key FROM photos').all()).results.map((r) => r.audio_key);
  const have = new Set();
  let cursor;
  let pages = 0;
  do {
    const page = await env.AUDIO.list({ prefix: 'f', cursor, limit: 1000 });
    for (const o of page.objects) have.add(o.key);
    cursor = page.truncated ? page.cursor : undefined;
    pages++;
  } while (cursor && pages < 20);
  return { recordings: want.length, missing: want.filter((key) => !have.has(key)).length, complete: !cursor };
}

// What the owner page shows about safekeeping: read from the bucket itself, so it reports what is really there.
async function backupStatus(env) {
  const copies = [];
  let cursor;
  do {
    const page = await env.AUDIO.list({ prefix: 'backups/', cursor, limit: 1000 });
    for (const o of page.objects) copies.push({ key: o.key, bytes: o.size, at: new Date(o.uploaded).toISOString() });
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  copies.sort((a, b) => (a.at < b.at ? 1 : -1));
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'backup_check'").first();
  let check = null;
  try { check = row ? JSON.parse(row.value) : null; } catch { check = null; }
  return { copies: copies.length, latest: copies[0] ? { at: copies[0].at, bytes: copies[0].bytes } : null, check, hourUtc: BACKUP_HOUR_UTC };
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
