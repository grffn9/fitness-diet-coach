# Design: Training sheet

The UI looks like the sheet a coach clips to the rack. What the coach wrote is ink. Anything a person taps or fills in is pen blue: buttons, links, the current tab, field values, ticks and the check-in panel.

References: [Hevy](https://www.hevyapp.com/) for set rows with last-time loads, and [MacroFactor](https://macrofactor.com/) for large numbers with quiet units. We borrow their approach, not their brands.

## Tokens

All colors, sizes and spaces are custom properties in `:root` at the top of `public/styles.css`, with the dark values right below. Use them instead of writing new values.

| Token                          | Use                                                            |
| ------------------------------ | -------------------------------------------------------------- |
| `--ink`, `--muted`             | Text, and secondary text                                       |
| `--bg`, `--fill`, `--line`     | Page, quiet background, thin rules                             |
| `--pen`, `--pen-strong`        | Anything interactive, and its hover state                      |
| `--pen-soft`                   | The check-in panel and selected chips                          |
| `--control`                    | Borders of fields and outlined buttons (3:1 or more on `--bg`) |
| `--good`, `--warn`, `--bad`    | Status only, never decoration                                  |
| `--warn-soft`, `--bad-soft`    | Banner backgrounds                                             |
| `--text-13` to `--text-34`     | The six type sizes                                             |
| `--space-1` to `--space-12`    | The spacing scale, in 4 px steps                               |
| `--radius`, `--tap`, `--quick` | 4 px corners, 44 px controls, 120 ms transitions               |

The font is Archivo (SIL Open Font License, see `public/fonts/OFL.txt`), one variable file with the latin characters. Other characters use the system font. The server sends it with a year-long cache, so give a new version a new file name, and list it in `STATIC_FILES` in `src/server.ts`.

## Rules for new UI

- Separate sections with a rule and space, not a box. A major section starts with a 3 px ink rule (`.band`, with `.band-head` beside `.band-body` on wide screens).
- Only the check-in panel is tinted blue, because it's the part people fill in every day.
- Use one solid button (`.primary`) per section. The rest are outlined.
- Show key numbers large and condensed (`--condensed`), with their unit smaller and muted.
- Show a status as a colored word, not a pill. Color is never the only sign.
- Write labels in sentence case, with no tracked capitals. Use no icons or emoji as decoration.
- Keep text at 4.5:1 contrast or better in both themes, controls at 44 px, and focus visible. Motion goes inside `prefers-reduced-motion: no-preference`.
- Check new screens at 360 px, 390 px and 1280 px, in light and dark. The page never scrolls sideways.
