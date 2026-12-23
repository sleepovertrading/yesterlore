# Yesterlore: design rules

For relatives, some elderly, on phones. The look is one quiet page that gets out of the way of a question.
These rules were set on 2026-12-17 after checking the app against the Impeccable list (impeccable.style/slop).
`public/styles.css` follows them; keep it that way.

- **One page colour.** Aubergine `--bg`, warm cream `--fg`. No gradients, no glow, no blur, no shadows.
- **Content sits on the page.** A section is a heading, its content and space, with a hairline between
  sections. No outlined boxes, and never a box inside a box. The one filled container is the callout
  (`.card.quiet`): a single thing being offered or filled in right now.
- **Two typefaces, each with one job.** Instrument Serif, upright only, for headings, questions and quotes.
  Instrument Sans for everything read at length or pressed. No italics. No small label above a heading:
  the heading leads, and the date or topic sits under it as a plain line.
- **Type sizes.** Display: 38 page title, 34 question, 26 section, 22 sub-heading. Text: 18, with 16 for
  secondary lines. Nothing under 16px.
- **Blush means the main action.** One filled blush button per screen. Other buttons are a quiet fill.
  The current tab is cream and bold, not blush. Coral is recording and errors, nothing else.
- **Two corner radii.** 10px for anything pressed or typed in, 16px for the callout.
- **Spacing steps.** 8, 12, 20, 32, 56. Tight inside a group, wide between sections; not the same gap everywhere.
- **Motion only answers a touch.** Nothing pulses or loops. Reduced-motion is respected.
- **Tap targets** are at least 44px; main ones 52px.
- **Words.** Plain sentences, sentence case, no numbering unless the order matters, no em dashes.
