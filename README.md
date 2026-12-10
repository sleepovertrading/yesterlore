# Yesterlore

One question a day. Each family member answers by voice or by typing, and the answers build toward a family memoir. Many families share the site at https://yesterlore.com; each sees only its own.

One Cloudflare Worker serves the site (`public/`) and the API (`src/worker.js`), backed by a D1 database (`migrations/`), an R2 bucket for voice recordings, Workers AI for writing recordings out, and an hourly job. It fits the Workers Free plan and uses no outside services. Rules for working on it are in `CLAUDE.md`.

## What stage 1 does
- Sign-in by personal link (`/k/<token>`). An organizer adds family members and texts each one their link. No passwords, no email.
- One question a day per person, from five starter tracks, with "ask me something else" and "skip today". A question is used up only when it is answered, so skipped and missed ones come round again.
- Answers typed or recorded. A transcript is written automatically and can be corrected.
- "My stories": past answers with audio playback and editing.
- Daily reminder as a phone notification at an hour each person chooses. On iPhone this needs the site added to the home screen first.

## Storage: nothing is thrown away
- **Every recording is kept.** Recording again adds a take (`recordings`); earlier takes stay in the bucket and are playable. Objects are never overwritten or deleted.
- **Every version of the words is kept.** Any change to an answer files the previous text in `answer_revisions` first. Each recording's untouched machine transcript is stored with it.
- **A recording is safe before it is sent.** The phone writes it to its own storage, then uploads; if the connection fails it waits there and is sent on the next visit. Each take has an id made on the phone, so a retry is stored once. It is filed under the question it was recorded for, even if it arrives a day late.
- **Typed words are kept on the phone as they are typed** until saved, including across closing the app or a change of day.
- **A daily copy of the database** is written to the bucket at 08:00 UTC as `backups/yesterlore-YYYY-MM-DD.json`. Sign-in links and signing keys are left out of it.
- Removing a person stops their link; their answers and recordings stay.

## Continuity: always able to get in, always able to get out
- **Backup download** (Settings, "Keep a copy"): one zip with `stories.html` (readable in any browser, plays the audio), `stories.json` (the same as data, with earlier versions and transcripts) and `audio/` (every take). Organizers get the whole family; anyone else gets their own. Built on the device from `GET /api/export`.
- **Organizer recovery**: an organizer who loses their link signs back in with their family's recovery code (`POST /api/recover`). The code is shown once when the family starts, stored only as a hash, and can be replaced from Settings.
- **More than one organizer**: any organizer can make another, and no one can remove their own role, so the family always has one.
- **Sign-in renews itself**: each visit extends it another 400 days. Anyone can send their own link to themselves for a new phone.
- **One permanent address.** Home-screen installs, sign-ins and reminders belong to the address a person first opened. On the live site the Worker sends every other address (www, workers.dev) to `CANONICAL_HOST`. Never change it.

## Families, invitations and codes
- **Starting a family is by invitation.** The site owner opens `/owner`, enters the owner code, and makes an invitation link (`/start/<code>`). It works once, for 30 days. Whoever opens it names their family and becomes its organizer.
- **The owner code** is the `SETUP_CODE` secret in the Cloudflare dashboard. With no secret set, the owner page refuses (fail closed). Eight wrong codes lock it for an hour. It makes invitations and shows an overview of families (people, answers, recording space used). It does not open any family's words or recordings and is not a recovery code.
- **Each family is separate.** Every query is tied to the signed-in person's family: people, answers, recordings, exports and organizer actions.
- **Each family has a cap on recording space** (`families.storage_cap_bytes`, 2 GB by default), because all families share one bucket. A recording that would go over is refused with a plain message and stays safe on the phone.

## Run locally
    npm install
    cp .dev.vars.example .dev.vars
    npm run db:local
    npm run dev

Transcription needs Workers AI, which only runs against a Cloudflare account. Everything else works locally.

## Deploy
The repo is connected to Cloudflare: a push to `main` deploys; any other branch builds a Preview on a test database and bucket. See `CLAUDE.md` for the one shipping path and the first-upload checklist.

## Notes
- Notification signing keys are created on first use and stored in the `settings` table.
- Notifications are sent empty; the phone fetches today's question itself to show it. No story content passes through the push services.
- Recordings are private to the family: `/audio/*` checks the signed-in person's family on every request.
- The backup zip is built in the browser and holds up to about 4 GB; past that it needs splitting by year.
- Later stages: generated follow-up questions (stage 2), the shared family feed (stage 3), compiling chapters and export to Word or PDF (stage 4).
