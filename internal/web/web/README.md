# Media Link — design system

`static/css/app.css` is the single stylesheet for the Media Link web UI. It is a
dark, content-derived design system: one indigo accent, four status colors, and
a disciplined 15-token palette (6 neutral + 1 accent + 8 semantic).

## Styling pass (2026-11-18)

The previous `app.css` was a flat slate/blue theme. This pass rebuilt it as a
coherent system:

- **Tokens** — every color/radius/shadow/timing is a `:root` custom property,
  not raw hex. Palette consolidated from ~26 hex values to 15.
- **Components** — topbar, filters, cards, badges, chips, modals, stats, toasts,
  skeletons, tags table. Consistent spacing, elevation, and focus treatment.
- **Accessibility** — `::selection` on-palette, `:focus-visible` rings (outline +
  offset) on every interactive control, `prefers-reduced-motion` block, and
  compositor-only motion (`transform`/`opacity`/`filter` only; no `transition: all`).
- **Stretch** — cards use native Scroll-Driven Animations (`animation-timeline:
  view()`) so they materialize as you scroll. Zero JS, GPU-composited, and
  feature-gated behind `@supports` (browsers without it just see static cards).

## Verification

- Craft-floor audit: `npx reimagine-it audit <page>` (0 failures on the
  inlined-CSS previews; 3 advisory warnings — font names, type-scale ratio, no
  figure system — all appropriate for a data CRUD app).
- Motion is compositor-only; the animation ticker isn't engaged in this
  headless capture, but all keyframes use `transform`/`opacity`/`filter`.

## Notes for the UI (not styling)

`app.js` renders cards/stats client-side and wires the filters, modals, tags, and
toasts. The sign-in form on `/session` uses a `<form>` with `e.preventDefault()`;
labels wrap their inputs so clicking focuses the field. The `btn btn-small`
alias in `app.css` covers the markup used in `layout.html`.
