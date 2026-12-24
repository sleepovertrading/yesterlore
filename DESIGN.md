# Yesterlore: design rules

For relatives, some elderly, on phones. The app should read like a page from the family's own book, not like
software. These rules were reset on 2026-12-23 at Guido's request ("nothing that looks AI"; buttons are fine if they are distinct), checked
against the Impeccable list (impeccable.style/slop). `public/styles.css` follows them; keep it that way.

- **One page colour.** Aubergine `--bg`, warm cream `--fg`. No gradients, glow, blur or shadows.
- **No boxes, fills or rounded corners for content** (`--r` is 0). Content sits on the page with space and a
  hairline between sections. The callout (`.card.quiet`) is set apart by a rule above and below, not a fill.
- **Buttons are bookplates.** Square, a double rule (one rule, a gap, a fainter rule), the label in the book
  face. The one main action on a screen is filled blush. Record is filled coral with a dot. Never rounded,
  never a shadow. Lesser actions (links, the chips under a story, names on the tree) are underlined words.
- **What you type in is a ruled line.** Fields have a bottom rule only; the answer box has a rule above and
  below. Labels are always visible above the field. Focus turns the rule blush.
- **Coral means recording** or something gone wrong, nothing else. Nothing pulses.
- **Two typefaces, each with one job.** Literata, a book face, for headings, questions, quotes, and people's
  own words (stories, books, the answer box). Atkinson Hyperlegible Next, drawn for readers with low vision,
  for everything read as interface. Upright only: no italics. No small label above a heading.
- **Type sizes.** Display 33 page title, 29 question, 26 section, 22 sub-heading. Reading text 19 to 20.
  Interface 18, with 16 to 17 for secondary lines. Nothing under 16px.
- **Spacing steps.** 8, 12, 20, 32, 56. Tight inside a group, wide between sections.
- **Motion only answers a touch.** Reduced-motion is respected.
- **The two exceptions,** because they have to work: the code to scan is black on a white square, and the
  passing notice at the top is a cream bar.
- **Words.** Plain sentences, sentence case, no numbering unless the order matters, no em dashes.
