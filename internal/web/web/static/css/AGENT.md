# static/css

Contains `app.css`, the single stylesheet for the Media Link UI (1173 lines).

It is a dark, content-derived design system documented in `../../README.md`:
one indigo accent (`--primary`), four status colors and a disciplined token
palette (6 neutral + 1 accent + 8 semantic). Everything is a `:root` custom
property; components cover topbar, search bar, filter panel and disclosure toggle, cards, badges, chips, modals, stats
grids, toasts, skeletons, the tags table, and the media-type composition bar.

Accessibility conventions: `::selection` on-palette, `:focus-visible` rings, a
`prefers-reduced-motion` block, and compositor-only motion (transform/opacity/
filter). Scroll-driven card animation (`animation-timeline: view()`) is
feature-gated behind `@supports`. Keep new styles token-based and consistent with
the `.btn`, `.badge`, `.chip`, `.modal-overlay` and `.toast` classes used by the
templates and `app.js`.
