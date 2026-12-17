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

## How the stories come together (`src/together.js`)
- **Family tab.** Everyone in a family can read and hear the whole family's stories.
- **People.** Each member has an entry, and so does anyone the family talks about (an ancestor, a neighbor). A person's page gathers every story they told and every story told about them, whoever told it. Organizers can fix a name, add a note on who someone is, and combine two entries that are the same person. The teller or an organizer can say by hand who a story is about, or that it is not about someone.
- **Direct quotes.** One or two vivid lines are lifted from each answer. A line is stored and shown as a quote only if it appears in the answer word for word; `checkQuotes` and `readAnswer` enforce this in code.
- **Story books.** An organizer chooses a length, who it is for, optionally one person and a central theme. The book is planned, then written one chapter per request so a dropped connection loses at most one chapter. Any quote the model offers that is not word for word from the answer it cites is removed. Books are kept; a new one never replaces an old one. Three new books per family per day.
- **Claude does the reading and writing** through the Anthropic API. The key is the `ANTHROPIC_API_KEY` secret in the Cloudflare dashboard (production, and separately for Previews). With no key these features say they are switched off and everything else works. Models are set at the top of `src/together.js` and can be overridden with `READ_MODEL` and `WRITE_MODEL` variables.
- **The public promises page** (`/about`, the `PROMISES` list in `public/app.js`) says in plain words how stories are kept. It must stay true of the code.
- The backup download and the daily database copy include people, who each story is about, quotes and every book.

## Families, invitations and codes
- **Starting a family is by invitation.** The site owner opens `/owner`, enters the owner code, and makes an invitation link (`/start/<code>`). It works once, for 30 days. Whoever opens it names their family and becomes its organizer.
- **The owner code** is the `SETUP_CODE` secret in the Cloudflare dashboard. With no secret set, the owner page refuses (fail closed). Eight wrong codes lock it for an hour. It makes invitations and shows an overview of families (people, answers, recording space used). It does not show any family's words or recordings and is not a recovery code. It can make a new link for an organizer who has lost both their link and the recovery code; the old link stops working and the family's organizers see a dated note in Settings (`owner_actions`). The owner page also has a Safekeeping card: when the newest daily database copy was written and how big it is (read from the bucket itself), how many copies are kept, and whether every recording on record is present in storage. **Make a copy now** writes today's copy and reruns the check.
- **Signing in.** A person's private link (`/k/<token>`) still works and is how an organizer first gets in. From any other device: the family's access code (`families.access_code`, two words and four digits), then tap your name, then your password if you have one (`people.pass_hash`, salted PBKDF2). Organizers must have a password to use the code. Wrong codes are counted per address (20 an hour), wrong passwords per person (10 an hour). Organizers can change the family code and clear a relative's password in Settings.
- **Recording for someone else.** On Today, a signed-in relative can switch to another person in the family (`?for=<person>` on the Today and answer routes only, `FOR_PATHS`). The answer and its recordings belong to that person; `answers.recorded_by` says who held the phone.
- **Asking a relative.** `POST /api/family/ask` stores a question for one person (`questions.asked_by`, source `family`); it is the next question they are given.
- **Photos.** Up to six per story, resized in the browser, stored in the bucket under `photos/`, served at `/photo/<id>` with a family check, counted toward the family's storage, included in the backup zip. Taking one off sets `photos.removed_at`; the file stays.
- **Family tree.** Optional. Hangs on `subjects` (born_year, died_year, birthplace, parent1_id, parent2_id, partner_id). Any member can add a parent, partner or child, or fill in years and places; `POST /api/family/tree/person`. Drawn in the browser, oldest at the top. Included in the family download as `tree`.
- **Streaks.** Days in a row on which a person told a story or recorded one for someone, on their own calendar (`streakFor`). Counted from answers already kept; nothing extra is stored. Shown on Today, on the Family page, in the reminder's title, and as a dot on the installed app's icon.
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
- Later: generated follow-up questions, and export of story books to Word or PDF.
