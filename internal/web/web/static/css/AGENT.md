# static/css

Contains `app.css`, the single stylesheet for the Media Link UI.

It is a warm-charcoal, mobile-first design system documented in `../../README.md`:
one amber accent (`--primary`), four status colors and a disciplined token
palette (6 neutral + 1 accent + 8 semantic). Everything is a `:root` custom
property; components cover the app shell and hamburger drawer, search bar,
filter panel and disclosure toggle, one-per-row cards with loading skeletons,
the media-type composition bar and legend, badges, chips, modals, stats grids,
toasts, and the tags table.

Accessibility conventions: `::selection` on-palette, `:focus-visible` rings, a
`prefers-reduced-motion` block, and compositor-only motion (transform/opacity/
filter). Scroll-driven card animation (`animation-timeline: view()`) is
feature-gated behind `@supports`. Keep new styles token-based and consistent with
the `.btn`, `.badge`, `.chip`, `.modal-overlay` and `.toast` classes used by the
templates and `app.js`.

The `/* ---- status menu ---- */` section styles the quick status control: the
status badge on a card is a `<button>` that opens a menu of the four statuses.
`.status-badge` keeps the `.badge` look and the per-status colour classes and
adds only the button resets and an interactive affordance; `.status-menu` is
the absolutely positioned popover (raised `--surface`, `--shadow`, matching
`.toast` and `.tag-search-list`), and `.status-menu-item` is one option per
status. The menu is hidden with the `hidden` attribute, so the section carries
an explicit `.status-menu[hidden] { display: none; }` — without it the popover
could never be hidden.

Sections are introduced by a `/* ---- name ---- */` comment. The
`.tag-suggestions` block styles the dimmed suggestion chips the tag picker
sits above: they reuse `.chip` but override the background, border and colour so
they read as secondary, and an `aria-pressed="true"` chip (one already applied to
the picker) is tinted like an active `.chip`.

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
