# Yesterlore: notes for Claude

A family memoir app: one question a day, answered by voice or typing. Read `README.md` for how it is built.
The people using it are Guido's relatives, some of them elderly, on phones. What they record cannot be recreated.

## The two rules
1. **Storage.** Nothing a person says or writes is ever thrown away. Recordings are never deleted or overwritten
   (`recordings`, unique object keys). The written words are never overwritten without the old version being filed
   first (`answer_revisions`, always through `saveBody`). "Remove" on a person stops their link and keeps their work.
   Do not add a delete path for answers, recordings or bucket objects without Guido asking for it in so many words.
2. **Continuity.** The family must always be able to get back in and get everything out. Keep working: personal
   links, the organizer recovery code, more than one organizer, the backup download (`/api/export` + the zip built
   in `public/app.js`), and the daily database copy in the bucket (`backups/`). If a change would break any of
   these, or change the export format, say so before making it.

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
- Docs-only changes need no deploy decision but still go through a branch.

## Safety
- Sign-in and setup fail closed. With no `SETUP_CODE` secret, setup and organizer recovery refuse. Do not add a
  fallback that opens them.
- No secrets in `wrangler.jsonc` or anywhere in the repo. `SETUP_CODE` lives in the Cloudflare dashboard.
  Do not print personal links or the setup code in chat.
- Personal links are the keys to accounts. Never log them, and keep them out of the daily backup.
- `/audio/*` checks the signed-in person's family on every request. Keep it that way.
- The site's address is permanent once relatives have it: installs, sign-ins and reminders are tied to it.
  Do not change the production domain.

## Before the first upload (done once)
- [x] Guido: repo `sleepovertrading/yesterlore` exists (2026-12-09).
- [ ] Guido: repo connected to Cloudflare with branch builds on.
- [ ] Guido: `SETUP_CODE` secret added for production and for Previews.
- [x] Claude: test database `yesterlore-test` and bucket `yesterlore-test-audio` created (2026-12-09); `previews` block in `wrangler.jsonc`.
- [x] Claude: migrations 0001 to 0003 applied to both the real and the test database (2026-12-09).
- [ ] Guido: `yesterlore.com` active in Cloudflare; then the `routes` block is uncommented.
- [ ] Together: recording, transcription and reminders tested on an iPhone before any relative gets a link.

## Checks before asking for a go
- `node --check src/worker.js public/app.js public/sw.js`
- Run locally (`README.md`) and walk through: setup with the code, record, re-record, edit the words,
  My stories, download a backup and open it, send a link, sign in with that link.
