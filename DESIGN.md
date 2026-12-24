# Design: Daily coach

White surfaces on a cool gray page, with one accent. What the coach wrote is ink. Pen blue marks only what a person can act on or has chosen: the main button, links, the current tab, selected chips and focus. The one exception is the mark in the header.

References: [Hevy](https://www.hevyapp.com/) for set rows with last-time loads, and [MacroFactor](https://macrofactor.com/) for large numbers with quiet units. We borrow their approach, not their brands.

## Tokens

All colors, sizes and spaces are custom properties in `:root` at the top of `public/styles.css`, with the dark values right below. Use them instead of writing new values.

| Token                                       | Use                                                                         |
| ------------------------------------------- | --------------------------------------------------------------------------- |
| `--ink`, `--muted`                          | Text, and secondary text                                                    |
| `--bg`, `--surface`                         | The page, and what sits on it: cards, the header, fields, buttons           |
| `--fill`, `--line`                          | Quiet background inside a card, thin rules and card edges                   |
| `--pen`, `--pen-strong`, `--on-pen`         | The accent, its hover state, and text on it                                 |
| `--pen-soft`                                | The current page, step or chip                                              |
| `--control`                                 | Borders of fields and outlined buttons (3:1 or more on `--surface`)         |
| `--brand`, `--on-brand`, `--on-brand-muted` | The dark panel beside the sign-in form, nowhere else                        |
| `--good`, `--warn`, `--bad`                 | Status only, never decoration                                               |
| `--warn-soft`, `--bad-soft`                 | Banner backgrounds                                                          |
| `--lift`                                    | The card shadow (none in dark, where the surface color does the work)       |
| `--text-13` to `--text-34`                  | The six type sizes (the phone tab bar's 12 px labels are the one exception) |
| `--space-1` to `--space-12`                 | The spacing scale, in 4 px steps                                            |
| `--radius`, `--radius-card`                 | 8 px controls, 14 px cards                                                  |
| `--tap`, `--topbar`, `--tabbar`             | 44 px controls, the header's height, the phone tab bar's height             |
| `--quick`                                   | 120 ms transitions                                                          |
| `--icon-*`                                  | The four tab icons, drawn as masks so they take the text color              |

The font is Archivo (SIL Open Font License, see `public/fonts/OFL.txt`), one variable file with the latin characters. Other characters use the system font. The server sends it with a year-long cache, so give a new version a new file name, and list it in `STATIC_FILES` in `src/server.ts`.

## Layout

- The dashboard is a header, one toolbar (where you are, the plan's status, Rebuild), the four tabs, then the tab's panel.
- From 1000 px, a panel is the plan with a 320 px side column. Below that it is one column.
- Up to 720 px, the four tabs are a fixed bar at the bottom of the screen.
- A guided workout replaces the dashboard with one 640 px card, one step at a time. While resting, the timer and its buttons come before the instructions.
- From 900 px, the profile's sections are a list beside the form. Below that they are one row that scrolls sideways.

## Rules for new UI

- Each major section is one `.card`. Never nest cards: inside one, separate parts with a thin rule, or `--fill` for a short aside.
- Use one solid button (`.primary`) per section. The rest are outlined, and buttons repeated on every row are filled with `--fill`.
- Show key numbers large and condensed (`--condensed`), with their unit smaller and muted.
- Show a status as a colored word, not a pill. Color is never the only sign.
- Write labels in sentence case, with no tracked capitals. Icons are for the main tabs, always with their label; use none, and no emoji, as decoration.
- Keep text at 4.5:1 contrast or better in both themes, controls at 44 px, and focus visible. Motion goes inside `prefers-reduced-motion: no-preference`.
- Check new screens at 360 px, 390 px, 820 px and 1280 px, in light and dark. The page never scrolls sideways.
