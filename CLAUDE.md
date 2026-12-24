# Yesterlore: notes for Claude

A family memoir app: one question a day, answered by voice or typing. Read `README.md` for how it is built.
Many families share the site, each started by an invitation from Guido, the site owner. The people using it are
families' relatives, some of them elderly, on phones. What they record cannot be recreated.

## The two rules
1. **Storage.** Nothing a person says or writes is ever thrown away. Recordings are never deleted or overwritten
   (`recordings`, unique object keys). The written words are never overwritten without the old version being filed
   first (`answer_revisions`, always through `saveBody`). "Remove" on a person stops their link and keeps their work.
   Photos on stories follow the same rule: taking one off a story sets `photos.removed_at` and hides it; the file stays.
   Do not add a delete path for answers, recordings or bucket objects without Guido asking for it in so many words.
   The database enforces this itself (migration 0012): triggers refuse any DELETE on `answers`, `recordings`,
   `answer_revisions`, `photos` and `subject_revisions`, refuse re-pointing a recording or photo at another
   file, and refuse a change to `answers.body` unless the words being replaced are already filed. `saveBody`
   files and updates in one transaction, reading the stored words at that moment. Never drop or weaken these
   triggers. The family tree has a history too: every earlier state of an entry goes to `subject_revisions`
   by trigger before it changes or is folded into another.
2. **Continuity.** A family must always be able to get back in and get everything out. Keep working: personal
   links, each family's recovery code, more than one organizer, the backup download (`/api/export` + the zip built
   in `public/app.js`), and the daily database copy in the bucket (`backups/`). If a change would break any of
   these, or change the export format, say so before making it.

## What we promise in public
- `/about` (the `PROMISES` list in `public/app.js`) tells every family how their stories are kept. Each line is a
  promise and must stay true of the code. Any change to what happens to people's words, who can see them, or
  which outside services receive them updates that page in the same pull request. Say so when asking for a go.
- A direct quote is shown as a quote only if it is word for word in the answer it cites. That check lives in
  code (`checkQuotes`, `readAnswer` in `src/together.js`). Never rely on the model for it, and never loosen it.
- Story books and quotes never change an answer. They are new rows beside the originals.
- Family words go to two outside services only: Cloudflare Workers AI (writing out recordings) and the Anthropic
  API (reading answers, suggesting follow-up questions, writing books). Adding another needs Guido's go and a line on `/about`.

## Families are separate
- Every read and write is tied to the signed-in person's `family_id`. Any new query that touches people, answers,
  recordings, prompts or audio must carry that check. Test a change with two families and confirm neither can
  see, hear, export or change the other's.
- The owner page (`/owner`, the `SETUP_CODE` secret) shows counts, sizes and organizers' names only. It has one
  power over a family, added at Guido's request (2026-12-11): making a new link for an organizer who has lost
  both their link and the recovery code (`/api/owner/people/:id/reset`). It is for organizers only, the old link
  stops working, and every use is written to `owner_actions` and shown to that family's organizers in Settings.
  `/about` says so. Never add any other way for the owner code to read or sign in to a family, never extend the
  reset to non-organizers, and never make a reset that leaves no record.
- A follow-up question is written from one person's answer and belongs to that person (`questions.person_id`).
  `pickQuestion` offers it to nobody else. Any new query over `questions` must keep shared questions
  (`person_id IS NULL`) and personal ones apart.
- Recording for someone else: on the paths in `FOR_PATHS` only, `?for=<person>` lets a signed-in relative work on
  another person's questions in the same family; the answer is theirs and `answers.recorded_by` says who held the
  phone. Never widen `FOR_PATHS` to settings, people, sign-in or export. `/photo/*` checks family on every request.
- The family tree hangs on `subjects` (born_year, died_year, birthplace, parent1_id, parent2_id, partner_id). It is
  optional, any member may add to it, and nobody is ever deleted from it. Years, places and links are not sent to
  any outside service (`/about` says so): keep them out of prompts unless Guido asks and `/about` changes with it.
- Inviting from the tree (`/api/family/tree/person/:id/invite`) makes an account for a name on the tree and
  ties the two together (`subjects.person_id`). Organizers only, like adding a person; never someone the tree
  says has died, never someone who already signs in. The link it returns is a key: shared, never logged.
  Both ways of adding a person ask before making a duplicate: Settings asks when the name matches a living,
  unlinked tree entry (`ask: 'tree'`), and the tree invite asks when someone with that name already signs in
  (`ask: 'member'`). They ask and never decide, because two relatives can share a name.
- The Family page's "This week" note is counted from that family's own stored answers and checked quotes
  (`week` in `/api/family`). It makes no call to any outside service; keep it that way.
- The code to scan in Settings is the family link drawn as a square. It is a key like the link itself. It is
  drawn on the phone by `public/vendor/qrcode.js` (qrcode-generator 1.4.4, MIT, unmodified); never send the
  link to a service to draw it, and never log it.
- The printed book (`bookPrint` in `public/app.js`) is laid out on the device and reads only what the book
  already holds, plus photos on the answers it cites (`sourcePhotos`, family-checked). The downloaded book and
  the backup (`bookFile`, `/api/export`) are a separate format: do not change them without saying so first.
- Starting a family is by single-use invitation. Do not add open sign-up without Guido asking for it; it needs
  a privacy page, terms, abuse protection and a deletion path first.

## Scope
- This repo is only Yesterlore. Do not touch Guido's other repos or their Cloudflare resources
  (`tonights-performance`, `shelf-and-bin`, the Sleepover Trading site) from a Yesterlore session.
- Cloudflare resources that belong to Yesterlore: Worker `yesterlore`, D1 `yesterlore`, R2 `yesterlore-audio`,
  and the test pair used only by Previews.

## Shipping (one path)
- `main` is what is live. Cloudflare Workers Builds deploys every push to `main`.
- Work on a branch. Every other branch builds a Preview wired to the test database and bucket.
- Branch, pull request, test at iPhone width (390x844), Guido says go, merge. Never push to `main` without his go.
- Database changes are new numbered files in `migrations/`, applied to the test database first and to the real
  one only with Guido's go, through the Cloudflare connector. Never edit a migration that has been applied.
  Migrations only add; they never drop or rewrite a column that holds people's words.
- The shared question list beyond the first 112 lives in `src/question-bank.js`; the Worker adds new lines to
  the database itself (`ensureBank`). Add lines there; never edit or remove one. Retire a question with
  `active = 0` in a new migration.
- Docs-only changes need no deploy decision but still go through a branch.

## Safety
- Sign-in and the owner page fail closed. With no `SETUP_CODE` secret, the owner page refuses, so no invitations
  can be made. Do not add a fallback that opens it.
- No secrets in `wrangler.jsonc` or anywhere in the repo. `SETUP_CODE` and `ANTHROPIC_API_KEY` live in the Cloudflare dashboard.
  Do not print personal links, invitation links, recovery codes or the owner code in chat.
- Personal links, invitation codes, recovery codes and family access codes are keys. Never log them, never print
  them in chat, and keep them out of the daily backup. Recovery codes are stored only as hashes, and passwords
  only as salted PBKDF2 hashes (`people.pass_hash`).
- The family link (`/f/<code>`) is the family code in a link: it opens sign-in at "tap your name". Treat it exactly
  as the code: a key, never logged, never printed in chat.
- The family code gets a relative to their family's list of names. Organizers cannot sign in that way without a
  password; do not relax that. Wrong codes are counted per address and wrong passwords per person.
- `/audio/*` checks the signed-in person's family on every request. Keep it that way.
- The site's address is permanent once relatives have it: installs, sign-ins and reminders are tied to it.
  Do not change the production domain.

## Before the first upload (done once)
- [x] Guido: repo `sleepovertrading/yesterlore` exists (2026-12-09).
- [x] Guido: repo connected to Cloudflare (2026-12-09).
- [x] Guido: `SETUP_CODE` secret added (2026-12-09). It is now the site owner's code; a long phrase unrelated to the app is recommended.
- [x] Claude: test database `yesterlore-test` and bucket `yesterlore-test-audio` created (2026-12-09); `previews` block in `wrangler.jsonc`.
- [x] Claude: migrations 0001 to 0003 applied to both the real and the test database (2026-12-09).
- [x] Guido: `yesterlore.com` active in Cloudflare (2026-12-10). `routes` and `CANONICAL_HOST` set in `wrangler.jsonc`.
- [ ] Guido: first family started from an invitation made at `/owner`.
- [ ] Together: recording, transcription and reminders tested on an iPhone before any relative gets a link.

## Checks before asking for a go
- `node --check src/worker.js public/app.js public/sw.js`
- Run locally (`README.md`) and walk through: make an invitation at `/owner`, start a family from it, save the
  recovery code, record, re-record, edit the words, My stories, download a backup and open it, send a link,
  sign in with that link, recover with the recovery code. Then repeat with a second family and check isolation.
