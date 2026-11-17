# Yesterlore

One question a day. Each family member answers by voice or by typing, and the answers build toward a family memoir.

One Cloudflare Worker serves the site (`public/`) and the API (`src/worker.js`), backed by a D1 database (`migrations/`), an R2 bucket for voice recordings, Workers AI for writing recordings out, and an hourly job that sends reminders. It fits the Workers Free plan and uses no outside services.

## What stage 1 does
- Sign-in by personal link (`/k/<token>`). The organizer adds family members and texts each one their link. No passwords, no email.
- One question a day per person, drawn from five starter tracks, with "ask me something else" and "skip today".
- Answers typed or recorded. The recording is kept; a transcript is written automatically and can be corrected. The untouched transcript is stored alongside the corrected words.
- "My stories": past answers with audio playback and editing.
- Daily reminder as a phone notification at an hour each person chooses. On iPhone this needs the site added to the home screen first.

## Run locally
    npm install
    npm run db:local
    npm run dev

Transcription needs Workers AI, which only runs against a Cloudflare account. Everything else works locally.

## Deploy
The repo is connected to Cloudflare, so a push to `main` deploys. The database (`yesterlore`) and bucket (`yesterlore-audio`) already exist. New migrations: `npm run db:remote`.

## First run
Open the site once. While it has no people, it asks for a family name and your name and makes you the organizer. After that, setup is closed.

## Notes
- The personal link is the key to an account. "New link" in Settings replaces it and the old one stops working.
- Removing a person stops their link; their answers and recordings are kept.
- Notification signing keys are created on first use and stored in the `settings` table, so there are no secrets to configure.
- Notifications are sent empty; the phone fetches today's question itself to show it. No story content passes through the push services.
- Recordings are private to the family: `/audio/<id>` checks the signed-in person's family on every request.
- Later stages: generated follow-up questions (stage 2), the shared family feed (stage 3), compiling chapters and export (stage 4).
