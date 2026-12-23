// How a family's stories come together: the people the stories are about, direct quotes, and story books.
//
// Rules this file keeps:
//   - Every query is tied to the signed-in person's family.
//   - A direct quote is only ever shown as a quote if it appears word for word in the answer it came from.
//     That is checked here, in code, every time; the model's say-so is never enough.
//   - A story book uses only what the family said. Books are kept; a new one never replaces an old one.
//   - The reading and writing is done by Claude through the Anthropic API (ANTHROPIC_API_KEY, a secret in the
//     Cloudflare dashboard). With no key these features say they are switched off; nothing else is affected.

const API = 'https://api.anthropic.com/v1/messages';
// Which Claude models do the work. Either can be changed without touching the code by setting a variable of
// the same name on the Worker in the Cloudflare dashboard.
const READ_MODEL = 'claude-haiku-5-5';    // reads one answer for people and quotes
const WRITE_MODEL = 'claude-sonnet-5-6';  // plans and writes story books
const TAG_BATCH = 3;                      // answers read per request
const BOOKS_PER_DAY = 3;                  // per family
const MIN_STORIES = 3;

const LENGTHS = {
  short: { label: 'Short', chapters: 3, words: 450 },
  medium: { label: 'Medium', chapters: 6, words: 600 },
  long: { label: 'Long', chapters: 10, words: 750 },
};
const AUDIENCES = {
  family: 'the whole family, adults and older children alike',
  children: 'young children, to be read aloud: simple words, short sentences, warm and concrete',
  grandchildren: 'grandchildren who are teenagers or adults and never met some of these people',
  storytellers: 'the storytellers themselves, as a keepsake of what they said',
};

export async function together(k, request, env, ctx, url, path, method, me) {
  const { json, HttpError, body, clean, TRACKS } = k;
  const aiOn = !!env.ANTHROPIC_API_KEY;
  let m;

  /* ---------- the family's people and stories ---------- */

  if (path === '/api/family' && method === 'GET') {
    await ensureMembers(env, me.family_id);
    const people = await env.DB.prepare(
      `SELECT s.id, s.name, s.relation, s.person_id,
              (SELECT COUNT(*) FROM answers a WHERE s.person_id IS NOT NULL AND a.person_id = s.person_id AND (a.body != '' OR a.audio_key IS NOT NULL)) AS told,
              (SELECT COUNT(*) FROM mentions m WHERE m.subject_id = s.id AND m.source != 'no') AS mentioned
       FROM subjects s WHERE s.family_id = ? ORDER BY (told + mentioned) DESC, s.name`
    ).bind(me.family_id).all();
    const recent = await stories(env, k, me.family_id, 'a.family_id = ?1', [me.family_id], 12);
    const books = await env.DB.prepare(
      `SELECT b.id, b.title, b.outline, b.created_at, (SELECT COUNT(*) FROM book_chapters c WHERE c.book_id = b.id) AS written
       FROM books b WHERE b.family_id = ? ORDER BY b.id DESC`
    ).bind(me.family_id).all();
    const pending = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM answers WHERE family_id = ? AND body != '' AND (tagged_at IS NULL OR tagged_at < updated_at)`
    ).bind(me.family_id).first();
    const quoteCount = await env.DB.prepare('SELECT COUNT(*) AS n FROM quotes WHERE family_id = ?').bind(me.family_id).first();
    // Who in the family has been telling stories day after day.
    const members = await env.DB.prepare('SELECT id, name, tz FROM people WHERE family_id = ? AND removed_at IS NULL ORDER BY name LIMIT 40').bind(me.family_id).all();
    const streaks = [];
    for (const m of members.results) {
      const st = await k.streakFor(env, m);
      if (st.days >= 1) streaks.push({ name: m.name, days: st.days, today: st.today, you: m.id === me.id });
    }
    streaks.sort((a, b) => b.days - a.days);
    // The last seven days in this family: who told stories, one checked quote, and who has not had a turn.
    // Counted from what is already stored; nothing is sent anywhere to make it.
    const since = new Date(Date.now() - 6 * 86400000).toISOString().slice(0, 10);
    const told = await env.DB.prepare(
      `SELECT a.person_id AS id, COUNT(*) AS n FROM answers a
       WHERE a.family_id = ?1 AND substr(a.day, 1, 10) >= ?2 AND (a.body != '' OR a.audio_key IS NOT NULL) GROUP BY a.person_id`
    ).bind(me.family_id, since).all();
    const toldBy = new Map(told.results.map((r) => [r.id, r.n]));
    const weekQuote = await env.DB.prepare(
      `SELECT q.text, p.name AS teller FROM quotes q JOIN answers a ON a.id = q.answer_id JOIN people p ON p.id = a.person_id
       WHERE q.family_id = ?1 AND a.family_id = ?1 AND substr(a.day, 1, 10) >= ?2 ORDER BY a.day DESC, length(q.text) DESC, q.id LIMIT 1`
    ).bind(me.family_id, since).first();
    const week = {
      since,
      stories: told.results.reduce((n, r) => n + r.n, 0),
      tellers: members.results.filter((p) => toldBy.has(p.id)).map((p) => ({ name: p.name, stories: toldBy.get(p.id), you: p.id === me.id }))
        .sort((x, y) => y.stories - x.stories),
      quiet: members.results.filter((p) => !toldBy.has(p.id)).map((p) => ({ name: p.name, you: p.id === me.id })),
      quote: weekQuote ? { text: weekQuote.text, teller: weekQuote.teller } : null,
    };
    return json({
      week,
      streaks,
      aiOn,
      canWrite: !!me.is_admin,
      pending: pending.n,
      quoteCount: quoteCount.n,
      people: people.results.map((p) => ({ id: p.id, name: p.name, relation: p.relation, member: !!p.person_id, told: p.told, mentioned: p.mentioned })),
      recent,
      books: books.results.map((b) => ({ id: b.id, title: b.title, made: b.created_at, written: b.written, chapters: safeJson(b.outline, { chapters: [] }).chapters.length })),
      lengths: Object.fromEntries(Object.entries(LENGTHS).map(([key, v]) => [key, v.label])),
    });
  }

  // One person: everything they told, everything told about them, and the quotes from both.
  m = path.match(/^\/api\/family\/people\/(\d+)$/);
  if (m && method === 'GET') {
    const person = await subject(env, k, me, Number(m[1]));
    const told = person.person_id
      ? await stories(env, k, me.family_id, 'a.family_id = ?1 AND a.person_id = ?2', [me.family_id, person.person_id], 500)
      : [];
    const about = await stories(env, k, me.family_id,
      `a.family_id = ?1 AND a.id IN (SELECT answer_id FROM mentions WHERE subject_id = ?2 AND source != 'no')`, [me.family_id, person.id], 500);
    const ids = [...told, ...about].map((s) => s.id);
    return json({
      person: { id: person.id, name: person.name, relation: person.relation, member: !!person.person_id },
      told, about,
      quotes: [...told, ...about].flatMap((s) => s.quotes.map((q) => ({ text: q, teller: s.teller, answerId: s.id, day: s.day }))).filter((q, i, all) => all.findIndex((x) => x.text === q.text) === i),
      count: ids.length,
    });
  }

  if (path === '/api/family/quotes' && method === 'GET') {
    const rows = await env.DB.prepare(
      `SELECT q.text, q.answer_id, a.day, p.name AS teller, qu.text AS question
       FROM quotes q JOIN answers a ON a.id = q.answer_id JOIN people p ON p.id = a.person_id JOIN questions qu ON qu.id = a.question_id
       WHERE q.family_id = ? ORDER BY a.day DESC, q.id DESC LIMIT 300`
    ).bind(me.family_id).all();
    return json({ quotes: rows.results.map((r) => ({ text: r.text, teller: r.teller, day: r.day, answerId: r.answer_id, question: r.question })) });
  }

  // Add someone the family talks about (an ancestor, a neighbor) who is not on Yesterlore themselves.
  /* the family tree: optional, and anyone in the family can add to it */

  if (path === '/api/family/tree' && method === 'GET') {
    await ensureMembers(env, me.family_id);
    return json({ people: await treeList(env, me.family_id) });
  }

  // Add someone to the tree, or change what the tree says about them. Send only what is changing.
  //   { id }                       change an existing person; without it a new person is made (name required)
  //   { bornYear, diedYear, birthplace, parents: [ids], partner: id | null }
  //   { link: { to: id, as: 'parent' | 'child' | 'partner' } }   place a new person next to an existing one
  if (path === '/api/family/tree/person' && method === 'POST') {
    const b = await body(request);
    await ensureMembers(env, me.family_id);
    const all = await env.DB.prepare('SELECT id, name, person_id, parent1_id, parent2_id, partner_id FROM subjects WHERE family_id = ?').bind(me.family_id).all();
    const byId = new Map(all.results.map((r) => [r.id, r]));
    const inFamily = (v) => { const n = Number(v); if (!byId.has(n)) throw new HttpError(404, 'We could not find that person in your family.'); return n; };
    const year = (v, what) => {
      if (v === null || v === '' || v === undefined) return null;
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1000 || n > new Date().getUTCFullYear()) throw new HttpError(400, `Please give the ${what} as a four-digit year, or leave it blank.`);
      return n;
    };
    let id = b.id ? inFamily(b.id) : 0;
    // Check everything that could be refused before a new person is made, so a refusal never leaves a stray entry.
    if ('bornYear' in b) year(b.bornYear, 'year they were born');
    if ('diedYear' in b) year(b.diedYear, 'year they died');
    if (b.bornYear && b.diedYear && Number(b.diedYear) < Number(b.bornYear)) throw new HttpError(400, 'The year they died is before the year they were born.');
    if ('parents' in b) (b.parents || []).filter(Boolean).forEach(inFamily);
    if (b.partner) inFamily(b.partner);
    if (b.link) {
      if (!['parent', 'child', 'partner'].includes(b.link.as)) throw new HttpError(400, 'We did not understand how they are related.');
      const there = byId.get(inFamily(b.link.to));
      if (b.link.as === 'parent' && [there.parent1_id, there.parent2_id].filter(Boolean).length >= 2) throw new HttpError(400, `${there.name} already has two parents on the tree.`);
    }
    if (!id && !clean(b.name, 60)) throw new HttpError(400, 'Please give a name.');
    const sets = [];
    const args = [];
    if (!id || 'name' in b) {
      const name = clean(b.name, 60);
      if (!name) throw new HttpError(400, 'Please give a name.');
      if (id && byId.get(id).person_id) { /* someone who signs in keeps the name they use in the family */ }
      else if (id) { sets.push('name = ?'); args.push(name); }
      else {
        // Someone the stories already mention by this exact name, and who is not on the tree yet, is the same
        // person: place them rather than making a second "Carmen". Two real people with one name can still be
        // added, because once the first is on the tree a new entry is made.
        const same = all.results.filter((r) => r.name.toLowerCase() === name.toLowerCase() && !(b.link && Number(b.link.to) === r.id));
        const onTree = (r) => r.parent1_id || r.parent2_id || r.partner_id || all.results.some((c) => c.parent1_id === r.id || c.parent2_id === r.id);
        if (same.length === 1 && !onTree(same[0])) id = same[0].id;
        else {
          const made = await env.DB.prepare('INSERT INTO subjects (family_id, name) VALUES (?, ?)').bind(me.family_id, name).run();
          id = made.meta.last_row_id;
          byId.set(id, { id, name, person_id: null, parent1_id: null, parent2_id: null, partner_id: null });
        }
      }
    }
    const self = byId.get(id);
    if ('bornYear' in b) { sets.push('born_year = ?'); args.push(year(b.bornYear, 'year they were born')); }
    if ('diedYear' in b) { sets.push('died_year = ?'); args.push(year(b.diedYear, 'year they died')); }
    if ('bornYear' in b && 'diedYear' in b && b.bornYear && b.diedYear && Number(b.diedYear) < Number(b.bornYear)) throw new HttpError(400, 'The year they died is before the year they were born.');
    if ('birthplace' in b) { sets.push('birthplace = ?'); args.push(clean(b.birthplace, 120) || null); }

    // A person cannot be their own ancestor. Walk up from a would-be parent and make sure we never meet them.
    const ancestorOf = (start, target) => {
      const seen = new Set(); const todo = [start];
      while (todo.length) {
        const cur = todo.pop();
        if (cur === target) return true;
        if (!cur || seen.has(cur)) continue;
        seen.add(cur);
        const row = byId.get(cur);
        if (row) todo.push(row.parent1_id, row.parent2_id);
      }
      return false;
    };
    const stmts = [];
    const setParents = (childId, list) => {
      const ids = [...new Set((list || []).filter(Boolean).map(inFamily))].slice(0, 2);
      for (const pid of ids) if (pid === childId || ancestorOf(pid, childId)) throw new HttpError(400, 'That would make someone their own ancestor. Check who is the parent and who is the child.');
      stmts.push(env.DB.prepare('UPDATE subjects SET parent1_id = ?, parent2_id = ? WHERE id = ? AND family_id = ?').bind(ids[0] || null, ids[1] || null, childId, me.family_id));
      const row = byId.get(childId); row.parent1_id = ids[0] || null; row.parent2_id = ids[1] || null;
    };
    // Partners point at each other. Whoever either of them was paired with before is unpaired.
    const setPartner = (a, bId) => {
      const other = bId ? inFamily(bId) : null;
      if (other === a) throw new HttpError(400, 'Pick someone else as their partner.');
      stmts.push(env.DB.prepare('UPDATE subjects SET partner_id = NULL WHERE family_id = ? AND (partner_id = ? OR (?3 IS NOT NULL AND partner_id = ?3) OR id = ?2 OR id = ?3)').bind(me.family_id, a, other));
      if (other) {
        stmts.push(env.DB.prepare('UPDATE subjects SET partner_id = ? WHERE id = ? AND family_id = ?').bind(other, a, me.family_id));
        stmts.push(env.DB.prepare('UPDATE subjects SET partner_id = ? WHERE id = ? AND family_id = ?').bind(a, other, me.family_id));
      }
    };
    if ('parents' in b) setParents(id, b.parents);
    if ('partner' in b) setPartner(id, b.partner);
    if (b.link && b.link.to) {
      const to = inFamily(b.link.to);
      const there = byId.get(to);
      if (b.link.as === 'parent') {
        const have = [there.parent1_id, there.parent2_id].filter(Boolean);
        if (have.length >= 2) throw new HttpError(400, `${there.name} already has two parents on the tree.`);
        setParents(to, [...have, id]);
        if (have.length === 1 && !byId.get(have[0]).partner_id && !self.partner_id) setPartner(id, have[0]);
      } else if (b.link.as === 'child') {
        setParents(id, [to, there.partner_id]);
      } else if (b.link.as === 'partner') {
        setPartner(id, to);
      } else throw new HttpError(400, 'We did not understand how they are related.');
    }
    if (sets.length) stmts.unshift(env.DB.prepare(`UPDATE subjects SET ${sets.join(', ')} WHERE id = ? AND family_id = ?`).bind(...args, id, me.family_id));
    if (stmts.length) await env.DB.batch(stmts);
    return json({ ok: true, id, people: await treeList(env, me.family_id) });
  }

  if (path === '/api/family/people' && method === 'POST') {
    const b = await body(request);
    const name = clean(b.name, 60);
    if (!name) throw new HttpError(400, 'Please give a name.');
    const made = await findOrMakeSubject(env, me.family_id, name, clean(b.relation, 80));
    return json({ ok: true, id: made.id });
  }

  // Organizers tidy the list: fix a name, or fold one entry into another when they are the same person.
  m = path.match(/^\/api\/family\/people\/(\d+)$/);
  if (m && method === 'POST') {
    k.requireAdmin(me);
    const person = await subject(env, k, me, Number(m[1]));
    const b = await body(request);
    if (b.into !== undefined) {
      const into = await subject(env, k, me, Number(b.into));
      if (into.id === person.id) throw new HttpError(400, 'Pick a different person to combine with.');
      if (person.person_id) throw new HttpError(400, 'A family member on Yesterlore cannot be folded into someone else. Combine the other entry into them instead.');
      await env.DB.batch([
        env.DB.prepare('INSERT OR IGNORE INTO mentions (answer_id, subject_id, source) SELECT answer_id, ?, source FROM mentions WHERE subject_id = ?').bind(into.id, person.id),
        env.DB.prepare('DELETE FROM mentions WHERE subject_id = ?').bind(person.id),
        // The tree follows the merge: the kept entry takes any year, place, parents or partner it lacked, and
        // everyone who pointed at the folded entry now points at the kept one.
        env.DB.prepare(
          `UPDATE subjects SET born_year = COALESCE(born_year, (SELECT born_year FROM subjects WHERE id = ?2)),
             died_year = COALESCE(died_year, (SELECT died_year FROM subjects WHERE id = ?2)),
             birthplace = COALESCE(birthplace, (SELECT birthplace FROM subjects WHERE id = ?2)),
             parent1_id = COALESCE(parent1_id, (SELECT NULLIF(parent1_id, ?1) FROM subjects WHERE id = ?2)),
             parent2_id = COALESCE(parent2_id, (SELECT NULLIF(parent2_id, ?1) FROM subjects WHERE id = ?2)),
             partner_id = COALESCE(partner_id, (SELECT NULLIF(partner_id, ?1) FROM subjects WHERE id = ?2))
           WHERE id = ?1`
        ).bind(into.id, person.id),
        env.DB.prepare('UPDATE subjects SET parent1_id = ?1 WHERE parent1_id = ?2 AND id != ?1').bind(into.id, person.id),
        env.DB.prepare('UPDATE subjects SET parent2_id = ?1 WHERE parent2_id = ?2 AND id != ?1').bind(into.id, person.id),
        env.DB.prepare('UPDATE subjects SET partner_id = ?1 WHERE partner_id = ?2 AND id != ?1').bind(into.id, person.id),
        env.DB.prepare('UPDATE subjects SET parent1_id = NULL WHERE parent1_id = ?').bind(person.id),
        env.DB.prepare('UPDATE subjects SET parent2_id = NULL WHERE parent2_id = ?').bind(person.id),
        env.DB.prepare('UPDATE subjects SET partner_id = NULL WHERE partner_id = ?').bind(person.id),
        env.DB.prepare('DELETE FROM subjects WHERE id = ?').bind(person.id),
      ]);
      return json({ ok: true, id: into.id });
    }
    const name = person.person_id ? person.name : clean(b.name, 60) || person.name; // a member's name is set by them
    await env.DB.prepare('UPDATE subjects SET name = ?, relation = ? WHERE id = ?')
      .bind(name, b.relation === undefined ? person.relation : clean(b.relation, 80), person.id).run();
    return json({ ok: true, id: person.id });
  }

  // Say by hand who an answer is about, or that it is not about someone. The teller or an organizer may.
  m = path.match(/^\/api\/answers\/(\d+)\/people$/);
  if (m && method === 'POST') {
    const answer = await env.DB.prepare('SELECT id, person_id FROM answers WHERE id = ? AND family_id = ?').bind(Number(m[1]), me.family_id).first();
    if (!answer) throw new HttpError(404, 'We could not find that story.');
    if (answer.person_id !== me.id && !me.is_admin) throw new HttpError(403, 'Only the person who told this story, or an organizer, can change who it is about.');
    const b = await body(request);
    const who = b.subjectId
      ? await subject(env, k, me, Number(b.subjectId))
      : await findOrMakeSubject(env, me.family_id, clean(b.name, 60), '');
    if (!who) throw new HttpError(400, 'Please give a name.');
    await env.DB.prepare(
      'INSERT INTO mentions (answer_id, subject_id, source) VALUES (?, ?, ?) ON CONFLICT(answer_id, subject_id) DO UPDATE SET source = excluded.source'
    ).bind(answer.id, who.id, b.remove ? 'no' : 'person').run();
    return json({ ok: true });
  }

  // Read a few answers that are new or changed: who they are about, and the lines worth quoting.
  if (path === '/api/family/read' && method === 'POST') {
    if (!aiOn) return json({ aiOn: false, done: 0, remaining: 0 });
    await ensureMembers(env, me.family_id);
    const stale = await env.DB.prepare(
      `SELECT a.id, a.body, a.person_id, a.updated_at, p.name AS teller, q.text AS question
       FROM answers a JOIN people p ON p.id = a.person_id JOIN questions q ON q.id = a.question_id
       WHERE a.family_id = ? AND a.body != '' AND (a.tagged_at IS NULL OR a.tagged_at < a.updated_at)
       ORDER BY a.id LIMIT ?`
    ).bind(me.family_id, TAG_BATCH + 1).all();
    let done = 0;
    for (const answer of stale.results.slice(0, TAG_BATCH)) {
      await readAnswer(env, k, me.family_id, answer);
      done++;
    }
    const left = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM answers WHERE family_id = ? AND body != '' AND (tagged_at IS NULL OR tagged_at < updated_at)`
    ).bind(me.family_id).first();
    return json({ aiOn: true, done, remaining: left.n });
  }

  /* ---------- story books ---------- */

  // Plan a book: choose the answers it draws on and lay out the chapters. Chapters are then written one at a time.
  if (path === '/api/books' && method === 'POST') {
    k.requireAdmin(me);
    if (!aiOn) throw new HttpError(503, 'Story books are not switched on yet.');
    const b = await body(request);
    const length = LENGTHS[b.length] ? b.length : 'medium';
    const audience = AUDIENCES[b.audience] ? b.audience : clean(b.audience, 120) ? 'custom' : 'family';
    const audienceText = audience === 'custom' ? clean(b.audience, 120) : AUDIENCES[audience];
    const theme = clean(b.theme, 160);
    const about = b.subjectId ? await subject(env, k, me, Number(b.subjectId)) : null;

    const today = await env.DB.prepare("SELECT COUNT(*) AS n FROM books WHERE family_id = ? AND created_at > datetime('now', '-1 day')").bind(me.family_id).first();
    if (today.n >= BOOKS_PER_DAY) throw new HttpError(429, `Your family can start ${BOOKS_PER_DAY} story books a day. Please try again tomorrow.`);

    const where = about
      ? `a.family_id = ?1 AND a.body != '' AND (a.person_id = ?2 OR a.id IN (SELECT answer_id FROM mentions WHERE subject_id = ?3 AND source != 'no'))`
      : `a.family_id = ?1 AND a.body != ''`;
    const args = about ? [me.family_id, about.person_id || 0, about.id] : [me.family_id];
    const material = await env.DB.prepare(
      `SELECT a.id, a.day, a.body, p.name AS teller, q.text AS question, q.track
       FROM answers a JOIN people p ON p.id = a.person_id JOIN questions q ON q.id = a.question_id
       WHERE ${where} ORDER BY a.day, a.id LIMIT 600`
    ).bind(...args).all();
    if (material.results.length < MIN_STORIES) {
      throw new HttpError(409, about
        ? `There are not enough stories about ${about.name} yet. A book needs at least ${MIN_STORIES}.`
        : `A book needs at least ${MIN_STORIES} written answers. Keep answering, and come back.`);
    }

    const spec = LENGTHS[length];
    const chapterCount = Math.max(1, Math.min(spec.chapters, Math.floor(material.results.length / 1) || 1, material.results.length));
    let budget = 180000;
    const listing = material.results.map((a) => {
      const text = a.body.slice(0, 1200);
      budget -= text.length;
      return budget > 0 ? `[${a.id}] ${a.teller}, ${a.day}, asked "${a.question}":\n${text}` : null;
    }).filter(Boolean).join('\n\n');

    const plan = await ask(env, k, {
      model: env.WRITE_MODEL || WRITE_MODEL,
      maxTokens: 2500,
      system: `You are planning a family story book made only from what family members said in answer to questions about their lives. You choose which answers go in which chapter. You never invent people, events or details. Reply with JSON only.`,
      user: `Plan a book of ${chapterCount} chapter${chapterCount === 1 ? '' : 's'}.
Readers: ${audienceText}.
${about ? `The book is about ${about.name}${about.relation ? ` (${about.relation})` : ''}.` : ''}
${theme ? `Central theme: ${theme}.` : 'Find the thread that ties these answers together.'}

The answers, each starting with its number in square brackets:

${listing}

Reply with JSON in exactly this shape:
{"title": "a short, specific title, not generic", "chapters": [{"title": "chapter title", "brief": "one sentence on what this chapter covers", "answers": [numbers of the answers it draws on]}]}
Every chapter must draw on at least one answer. Use an answer in more than one chapter only if it truly belongs in both. Leave out answers that do not fit the theme.`,
    });
    const valid = new Set(material.results.map((a) => a.id));
    const parsed = safeJson(extractJson(plan), null);
    const chapters = ((parsed && parsed.chapters) || [])
      .map((c) => ({ title: clean(c.title, 120), brief: clean(c.brief, 300), answers: [...new Set((c.answers || []).map(Number).filter((id) => valid.has(id)))] }))
      .filter((c) => c.title && c.answers.length)
      .slice(0, spec.chapters);
    if (!chapters.length) throw new HttpError(502, 'We could not plan that book. Please try again.');
    const title = clean(parsed.title, 120) || (about ? `Stories of ${about.name}` : `${me.family_name}: our stories`);
    const options = { length, audience, audienceText, theme, subjectId: about ? about.id : null, subjectName: about ? about.name : null, words: spec.words };
    const book = await env.DB.prepare('INSERT INTO books (family_id, created_by, title, options, outline) VALUES (?, ?, ?, ?, ?) RETURNING id')
      .bind(me.family_id, me.id, title, JSON.stringify(options), JSON.stringify({ chapters })).first();
    return json({ ok: true, id: book.id, title, chapters: chapters.length });
  }

  // Write the next chapter that has not been written yet. Called until the book is complete; safe to call again.
  m = path.match(/^\/api\/books\/(\d+)\/write$/);
  if (m && method === 'POST') {
    k.requireAdmin(me);
    if (!aiOn) throw new HttpError(503, 'Story books are not switched on yet.');
    const book = await bookFor(env, k, me, Number(m[1]));
    const outline = safeJson(book.outline, { chapters: [] });
    const options = safeJson(book.options, {});
    const written = await env.DB.prepare('SELECT n, title FROM book_chapters WHERE book_id = ? ORDER BY n').bind(book.id).all();
    const n = written.results.length + 1;
    if (n > outline.chapters.length) return json({ done: true, written: written.results.length, chapters: outline.chapters.length });
    const chapter = outline.chapters[n - 1];

    const marks = chapter.answers.map(() => '?').join(',');
    const sources = await env.DB.prepare(
      `SELECT a.id, a.day, a.body, p.name AS teller, q.text AS question
       FROM answers a JOIN people p ON p.id = a.person_id JOIN questions q ON q.id = a.question_id
       WHERE a.family_id = ? AND a.id IN (${marks}) ORDER BY a.day, a.id`
    ).bind(me.family_id, ...chapter.answers).all();
    let budget = 70000;
    const material = sources.results.map((a) => {
      const text = a.body.slice(0, Math.max(0, budget));
      budget -= text.length;
      return text ? `[${a.id}] ${a.teller}, ${a.day}, asked "${a.question}":\n${text}` : null;
    }).filter(Boolean).join('\n\n');

    const text = await ask(env, k, {
      model: env.WRITE_MODEL || WRITE_MODEL,
      maxTokens: 3000,
      system: `You write one chapter of a family story book. Your only material is what family members said, given below. Rules you never break:
1. Use only facts, names, places and events that appear in the material. Never invent or assume a detail, a date, a feeling or a line of speech.
2. When you use someone's own words, wrap them exactly like this: <q a="NUMBER">their exact words</q>, where NUMBER is the number of the answer the words come from. Inside the tags, copy the words character for character. Do not tidy, shorten or join them.
3. Outside those tags, write in your own words and in the third person, naming who told each story.
4. Write plain prose in paragraphs separated by a blank line. No headings, no lists, no title line.`,
      user: `Book: "${book.title}". Readers: ${options.audienceText || AUDIENCES.family}.
${options.subjectName ? `The book is about ${options.subjectName}.` : ''}${options.theme ? ` Central theme: ${options.theme}.` : ''}
This is chapter ${n} of ${outline.chapters.length}: "${chapter.title}". It covers: ${chapter.brief}
${written.results.length ? `Chapters already written: ${written.results.map((c) => `"${c.title}"`).join(', ')}. Do not repeat what they covered.` : 'This is the opening chapter.'}
Aim for about ${options.words || 600} words. Include several direct quotes, each a sentence or two.

The material, each answer starting with its number in square brackets:

${material}`,
    });
    const body2 = checkQuotes(text, new Map(sources.results.map((a) => [a.id, a.body])));
    await env.DB.prepare('INSERT OR IGNORE INTO book_chapters (book_id, n, title, body) VALUES (?, ?, ?, ?)').bind(book.id, n, chapter.title, body2).run();
    return json({ done: n >= outline.chapters.length, written: n, chapters: outline.chapters.length });
  }

  m = path.match(/^\/api\/books\/(\d+)$/);
  if (m && method === 'GET') {
    const book = await bookFor(env, k, me, Number(m[1]));
    const payload = await bookPayload(env, book);
    // Photos on the answers this book draws on, for the printed book. Not part of the backup's book format.
    const ids = Object.keys(payload.sources).map(Number);
    const pics = ids.length
      ? await env.DB.prepare(
          `SELECT id, answer_id FROM photos WHERE family_id = ? AND removed_at IS NULL AND answer_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`
        ).bind(me.family_id, ...ids).all()
      : { results: [] };
    payload.sourcePhotos = {};
    for (const ph of pics.results) (payload.sourcePhotos[ph.answer_id] = payload.sourcePhotos[ph.answer_id] || []).push('/photo/' + ph.id);
    return json(payload);
  }

  return null;
}

/* ---------- helpers ---------- */

function safeJson(text, fallback) {
  try { const v = JSON.parse(text); return v == null ? fallback : v; } catch { return fallback; }
}

// The model is asked for JSON only, but may wrap it in a sentence or a code fence.
function extractJson(text) {
  const a = text.indexOf('{');
  const b = text.lastIndexOf('}');
  return a >= 0 && b > a ? text.slice(a, b + 1) : text;
}

// For comparing a quote with its source: curly quotes and runs of spaces are the only differences forgiven.
const flat = (s) => String(s).replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();

// Keeps <q a="N">words</q> only where the words appear in answer N exactly. Anything else offered as a quote
// is taken out of the chapter altogether, so a line the family never said is neither shown as a quotation
// nor left behind as if it were part of the story.
export function checkQuotes(text, bodies) {
  return String(text).replace(/<q a="?(\d+)"?>([\s\S]*?)<\/q>/g, (whole, id, words) => {
    const source = bodies.get(Number(id));
    const said = flat(words).replace(/^["']+|["']+$/g, '');
    if (source && said.length >= 8 && flat(source).includes(said)) return `[[Q:${Number(id)}]]${said}[[/Q]]`;
    return '';
  }).replace(/<\/?q[^>]*>/g, '').replace(/\r\n/g, '\n').replace(/[ \t]{2,}/g, ' ').replace(/ +([.,;:!?])/g, '$1')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

async function ask(env, k, { model, system, user, maxTokens }) {
  let res;
  try {
    res = await fetch(API, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }] }),
    });
  } catch (err) {
    console.error('claude unreachable', err && err.message);
    throw new k.HttpError(502, 'The writing service could not be reached. Please try again in a moment.');
  }
  if (!res.ok) {
    console.error('claude refused', res.status, (await res.text()).slice(0, 300));
    throw new k.HttpError(502, res.status === 429 || res.status === 529
      ? 'The writing service is busy. Please try again in a minute.'
      : 'The writing service had a problem. Please try again in a moment.');
  }
  const data = await res.json();
  return (data.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
}

// Every member of the family on Yesterlore has an entry among the family's people, kept in step with their name.
// Everyone a family has named, with what the tree knows about them. Nothing here is required.
export async function treeList(env, familyId) {
  const rows = await env.DB.prepare(
    `SELECT s.id, s.name, s.relation, s.person_id, s.born_year, s.died_year, s.birthplace, s.parent1_id, s.parent2_id, s.partner_id
     FROM subjects s WHERE s.family_id = ? ORDER BY s.born_year IS NULL, s.born_year, s.name`
  ).bind(familyId).all();
  return rows.results.map((r) => ({
    id: r.id, name: r.name, relation: r.relation, member: !!r.person_id,
    bornYear: r.born_year, diedYear: r.died_year, birthplace: r.birthplace || '',
    parents: [r.parent1_id, r.parent2_id].filter(Boolean), partner: r.partner_id || null,
  }));
}

async function ensureMembers(env, familyId) {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO subjects (family_id, name, person_id)
       SELECT p.family_id, p.name, p.id FROM people p
       WHERE p.family_id = ?1 AND NOT EXISTS (SELECT 1 FROM subjects s WHERE s.person_id = p.id)`
    ).bind(familyId),
    env.DB.prepare(
      `UPDATE subjects SET name = (SELECT p.name FROM people p WHERE p.id = subjects.person_id)
       WHERE family_id = ?1 AND person_id IS NOT NULL
         AND name != (SELECT p.name FROM people p WHERE p.id = subjects.person_id)`
    ).bind(familyId),
  ]);
}

async function subject(env, k, me, id) {
  const row = await env.DB.prepare('SELECT * FROM subjects WHERE id = ? AND family_id = ?').bind(id, me.family_id).first();
  if (!row) throw new k.HttpError(404, 'We could not find that person.');
  return row;
}

async function findOrMakeSubject(env, familyId, name, relation) {
  if (!name) return null;
  const found = await env.DB.prepare('SELECT * FROM subjects WHERE family_id = ? AND name = ? COLLATE NOCASE ORDER BY id LIMIT 1').bind(familyId, name).first();
  if (found) return found;
  return env.DB.prepare('INSERT INTO subjects (family_id, name, relation) VALUES (?, ?, ?) RETURNING *').bind(familyId, name, relation || '').first();
}

async function bookFor(env, k, me, id) {
  const book = await env.DB.prepare('SELECT * FROM books WHERE id = ? AND family_id = ?').bind(id, me.family_id).first();
  if (!book) throw new k.HttpError(404, 'We could not find that book.');
  return book;
}

export async function bookPayload(env, book) {
  const outline = safeJson(book.outline, { chapters: [] });
  const chapters = await env.DB.prepare('SELECT n, title, body FROM book_chapters WHERE book_id = ? ORDER BY n').bind(book.id).all();
  const ids = [...new Set(outline.chapters.flatMap((c) => c.answers))];
  const sources = ids.length
    ? await env.DB.prepare(
        `SELECT a.id, a.day, p.name AS teller FROM answers a JOIN people p ON p.id = a.person_id
         WHERE a.family_id = ? AND a.id IN (${ids.map(() => '?').join(',')})`
      ).bind(book.family_id, ...ids).all()
    : { results: [] };
  return {
    id: book.id, title: book.title, made: book.created_at, options: safeJson(book.options, {}),
    planned: outline.chapters.map((c) => c.title),
    chapters: chapters.results,
    sources: Object.fromEntries(sources.results.map((s) => [s.id, { teller: s.teller, day: s.day }])),
  };
}

// Stories as the family sees them: who told it, who it is about, and its quotes.
async function stories(env, k, familyId, where, args, limit) {
  const rows = await env.DB.prepare(
    `SELECT a.id, a.day, a.body, a.audio_key, a.person_id, p.name AS teller, q.text AS question, q.track,
            (SELECT s.id FROM subjects s WHERE s.person_id = a.person_id) AS teller_subject,
            (SELECT group_concat(ph.id) FROM photos ph WHERE ph.answer_id = a.id AND ph.removed_at IS NULL) AS photo_ids,
            (SELECT pr.name FROM people pr WHERE pr.id = a.recorded_by) AS recorded_by_name
     FROM answers a JOIN people p ON p.id = a.person_id JOIN questions q ON q.id = a.question_id
     WHERE ${where} AND (a.body != '' OR a.audio_key IS NOT NULL)
     ORDER BY a.day DESC, a.id DESC LIMIT ${Number(limit)}`
  ).bind(...args).all();
  if (!rows.results.length) return [];
  const ids = rows.results.map((r) => r.id);
  const marks = ids.map(() => '?').join(',');
  const who = await env.DB.prepare(
    `SELECT m.answer_id, s.id, s.name FROM mentions m JOIN subjects s ON s.id = m.subject_id
     WHERE s.family_id = ? AND m.source != 'no' AND m.answer_id IN (${marks})`
  ).bind(familyId, ...ids).all();
  const said = await env.DB.prepare(`SELECT answer_id, text FROM quotes WHERE family_id = ? AND answer_id IN (${marks}) ORDER BY id`).bind(familyId, ...ids).all();
  return rows.results.map((a) => ({
    photos: String(a.photo_ids || '').split(',').filter(Boolean).map((id) => ({ id: Number(id), url: '/photo/' + id })),
    recordedBy: a.recorded_by_name || null,
    id: a.id, day: a.day, body: a.body, teller: a.teller, tellerId: a.teller_subject, personId: a.person_id,
    question: a.question, trackName: k.TRACKS[a.track] || a.track,
    audioUrl: a.audio_key ? `/audio/${a.id}?v=${encodeURIComponent(a.audio_key.slice(-24))}` : null,
    people: who.results.filter((w) => w.answer_id === a.id).map((w) => ({ id: w.id, name: w.name })),
    quotes: said.results.filter((s) => s.answer_id === a.id).map((s) => s.text),
  }));
}

// Reads one answer: who it is about, and one or two lines worth quoting. Quotes are kept only if they
// appear in the answer word for word.
// A person never has more than this many follow-ups waiting to be asked.
const FOLLOWUP_POOL = 30;

async function readAnswer(env, k, familyId, answer) {
  const known = await env.DB.prepare('SELECT id, name, relation, person_id FROM subjects WHERE family_id = ? ORDER BY id').bind(familyId).all();
  const text = await ask(env, k, {
    model: env.READ_MODEL || READ_MODEL,
    maxTokens: 900,
    system: `You read one answer from a family member about their life and report three things: which people it is about, the one or two most vivid sentences in it, and up to two follow-up questions worth asking them another day. Reply with JSON only. Never put anything in people or quotes that is not in the answer.`,
    user: `${answer.teller} was asked: "${answer.question}"

Their answer:
"""
${answer.body.slice(0, 8000)}
"""

People this family already has on record (number, name, note):
${known.results.map((s) => `${s.id}. ${s.name}${s.relation ? ` (${s.relation})` : ''}`).join('\n') || '(none yet)'}

Reply with JSON in exactly this shape:
{"people": [{"id": number from the list above or null, "name": "their name as given, or a description such as ${answer.teller}'s mother when no name is given", "relation": "who they are to ${answer.teller}, in a few words"}], "quotes": ["a sentence copied exactly from the answer"], "followups": ["a question to ask ${answer.teller} another day"]}
List only real people the answer is about, not ${answer.teller} themself, and not groups, places or pets. At most 8 people and at most 2 quotes. Quotes must be copied character for character.
Follow-up questions: at most 2, and none at all if the answer is short or gives you nothing to pick up. Each one takes a single person, place, object or moment that ${answer.teller} named and asks for a memory of it, speaking to them as "you". Be specific and never vague. Keep it personal: ask what they saw, did, said, ate, wore, heard or carried, not what they think about life. Leave room for more than one memory. No yes-or-no questions, nothing they have already told you, no invented names or facts, under 30 words, plain words, ending in a question mark.`,
  });
  const out = safeJson(extractJson(text), { people: [], quotes: [] });
  const stmts = [
    env.DB.prepare("DELETE FROM mentions WHERE answer_id = ? AND source = 'ai'").bind(answer.id),
    env.DB.prepare('DELETE FROM quotes WHERE answer_id = ?').bind(answer.id),
  ];
  const byId = new Map(known.results.map((s) => [s.id, s]));
  const seen = new Set();
  for (const p of (Array.isArray(out.people) ? out.people : []).slice(0, 8)) {
    const name = k.clean(p && p.name, 60);
    let who = p && byId.get(Number(p.id));
    if (!who && name) who = await findOrMakeSubject(env, familyId, name, k.clean(p.relation, 80));
    if (!who || who.person_id === answer.person_id || seen.has(who.id)) continue;
    seen.add(who.id);
    // Leaves alone anything a person set by hand, including "this is not about them".
    stmts.push(env.DB.prepare("INSERT OR IGNORE INTO mentions (answer_id, subject_id, source) VALUES (?, ?, 'ai')").bind(answer.id, who.id));
  }
  const source = flat(answer.body);
  for (const q of (Array.isArray(out.quotes) ? out.quotes : []).slice(0, 2)) {
    const said = flat(q).replace(/^["']+|["']+$/g, '');
    if (said.length >= 12 && said.length <= 400 && source.includes(said)) {
      stmts.push(env.DB.prepare('INSERT INTO quotes (answer_id, family_id, text) VALUES (?, ?, ?)').bind(answer.id, familyId, said));
    }
  }
  // Follow-up questions for this person alone, written once per answer and only while their waiting list is short.
  const already = await env.DB.prepare('SELECT COUNT(*) AS n FROM questions WHERE from_answer_id = ?').bind(answer.id).first();
  const waiting = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM questions q WHERE q.person_id = ?1 AND q.active = 1 AND q.id NOT IN (SELECT question_id FROM prompts WHERE person_id = ?1)'
  ).bind(answer.person_id).first();
  if (!already.n && waiting.n < FOLLOWUP_POOL) {
    const asked = new Set([String(answer.question || '').trim().toLowerCase()]);
    for (const f of (Array.isArray(out.followups) ? out.followups : []).slice(0, 2)) {
      const text = k.clean(f, 260);
      if (text.length < 25 || text.length > 240 || !text.endsWith('?') || asked.has(text.toLowerCase())) continue;
      asked.add(text.toLowerCase());
      stmts.push(env.DB.prepare(
        "INSERT INTO questions (track, text, source, person_id, from_answer_id, created_at) VALUES ('thread', ?, 'followup', ?, ?, datetime('now'))"
      ).bind(text, answer.person_id, answer.id));
    }
  }
  // Stamped with the time the answer had when it was read, so an edit made meanwhile is read again.
  stmts.push(env.DB.prepare("UPDATE answers SET tagged_at = datetime('now') WHERE id = ? AND updated_at = ?").bind(answer.id, answer.updated_at));
  await env.DB.batch(stmts);
}
