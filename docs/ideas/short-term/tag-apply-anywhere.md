# Apply a tag from anywhere: mouse, keyboard and touch

**Window:** Short term
**Rough size:** 1 day
**Status:** Implemented — the dropdown applies on click and on tap, the item
detail page has a tag picker, and a card's tag chip filters the list. See
[What was built](#what-was-built) at the end.

## Goal

A tag should be one click away on every surface that shows an item, and it
should work the same whether the user has a mouse, a keyboard or a thumb.

Today the tag pickers are only half-wired. The dropdown of matching tags
renders, the keyboard path applies the highlighted match — but a **click or a
tap on an option does nothing at all**. The tag has to be typed into the field
and applied with the keyboard, which is the slowest way to use the feature the
feature was built for.

Two more gaps sit alongside it:

- The **item detail page** shows the item's tags as inert chips. There is no
  way to add a tag to an item from its own page.
- The **cards in the items list** render their tags with `title="Filter by
  tag"`, but no click handler was ever written for it. The affordance is
  advertised and does nothing.

## The bug behind the bug

The dropdown options are rendered by `updateTagSearch` as:

```js
'<li class="tag-search-item" role="option" aria-selected="..."' +
  ' data-tag-search-tag="' + esc(tag.id) + '" data-tag-search-name="' + esc(tag.name) + '">'
```

The delegated click handler in `boot()` looks the option up with
`e.target.closest("[data-tag-search-tag]")` and then reads the scope off it:

```js
var scope = opt.getAttribute("data-tag-search-scope");
if (!scope) return;
```

The scope is never written onto the option — it lives on the **input**, as
`data-tag-search-scope`. So the handler finds the option and then throws it
away, and the tag is never applied.

The keyboard path works because `commitTagSearch` reads
`tagSearchState[scope].matches[index]` — the in-memory match list — instead of
going through the DOM. That is why the bug survived: the existing tests in
`tests/inbox-feed.test.js` drive the search with the keyboard only, and the
whole suite passed with the click path dead.

Two smaller defects came out of the same investigation:

- `moveTagSearch` sets `aria-activedescendant="tag-search-opt-<scope>-<index>"`,
  but the rendered options carry **no `id` at all**. Screen readers were
  pointed at an element that did not exist.
- `state.tag` was declared in the client state and never set, while
  `api.js` and the store already supported `?tag=` filtering end to end.

## Shape of the change

### The dropdown applies on click and on tap

The options carry their scope, so the delegated handler can act on them. The
options also carry the `id` that `aria-activedescendant` already referenced,
and the attribute is cleared when nothing is highlighted.

**Touch needs its own path.** A tap fires `touchstart`, `touchend`, and then
the browser synthesises `mousedown`, `mouseup` and `click`. Handling both
`touchend` and `click` would apply the tag twice — and a tag is a checkbox, so
the second apply would toggle it straight back off. The tap is therefore
handled on `touchend`, and the synthetic click that follows is suppressed.

The suppression must not call `preventDefault()` on `touchend`: the results
list scrolls (`max-height`, `overflow-y: auto`), and preventing the default
would stop the user scrolling the results with a finger. Only the duplicate
apply is suppressed.

### The list stays open after a pick

Picking a tag has to leave the dropdown open, so several tags can be added in
a row. This needs care, because `tagSearchMatches` leaves out the tags the
picker already carries: the tag that was just applied disappears from the
results, and if it was the only match the list would close on itself.

So the list is kept open across a pick, and the empty case says so plainly
rather than vanishing.

### The item detail page gets a picker

The detail page uses scope `d`, following the same convention as every other
picker: `#tag-picker-d`, `#tag-search-input-d`, `#tag-search-list-d`,
`#tag-search-prompt-d`. The item's own tags are drawn as checked chips so
they can be unticked, and a button writes a **tags-only** PATCH — the same
shape `applyInboxTags` uses for the inbox cards.

The `inbox` marker is a queue marker rather than a label, so it is not
offered here either.

### A card's tag chip filters the list

Clicking a tag chip on a card sets the tag filter and reloads the list. The
server already filters `?tag=` (AND across several tags), so this needed no
backend work — only the client wiring, a visible removable chip so the filter
can be seen and undone, and the "Clear filters" button clearing it too.

## Notes from the codebase

- The tag search is written against a **scope**: a name that identifies the
  picker, the input, the results list and the prompt. `#tag-search-input-<scope>`,
  `#tag-search-list-<scope>`, `#tag-picker-<scope>`. Adding a surface means
  adding a scope, not a copy of the code.
- The API's `tags` field takes **names**, not ids — the store looks a tag up
  by name and creates it when it is missing. The pickers work in ids, so every
  write translates with `tagNamesFromIds`.
- The `inbox` marker is hidden in the inbox scope (`tagSearchOptions`) and
  must stay hidden outside the edit modal, which is where an item is moved
  into the inbox.
- `refresh({tags: true})` is what redraws the pickers and the tag chips after
  a tag changes; `refresh({item: id})` redraws the open detail page.

## What was built

- **The dropdown applies.** The options carry `data-tag-search-scope` and the
  `id` that `aria-activedescendant` refers to. Clicking an option applies the
  tag, and so does tapping it. The tap is handled on `touchend` and the
  browser's synthetic click is suppressed, so a tag is applied exactly once
  and is never toggled back off by its own tap.
- **The list stays open** after a pick, so several tags can be applied in a
  row, and the empty case says so instead of the dropdown disappearing.
- **The item detail page has a picker** (scope `d`): the item's own tags as
  checked chips, a tag search, and an "Apply tags" button that sends a
  tags-only PATCH carrying names. The picker is the only place the item's
  tags are drawn — they are not repeated as a read-only list above it.
- **A card's tag chip filters the list** by that tag, with a visible removable
  chip in the search bar. "Clear filters" clears it as well.
- **Touch targets** were enlarged for coarse pointers: the dropdown options
  and the search field are at least 44px tall, the picker chips 40px. The
  hover states are guarded with `@media (hover: hover)`, because on a touch
  screen `:hover` sticks after a tap and leaves the option looking selected.

### Bugs found along the way

- The `data-tag-search-scope` gap described above — the click path had never
  worked.
- The dangling `aria-activedescendant` pointing at option ids that were never
  rendered.
- `state.tag` was declared but never set, and no UI exposed a tag filter even
  though the store supported `?tag=` end to end.
- The detail page never loaded the tag list, so the item's own tags would
  have been drawn under a placeholder name.
- The client cached the tag list for the whole session, so a tag created in
  another tab could not be applied. The search now reloads the list when the
  field is focused.
- The tag filter chip was first drawn inside the filter panel, which is
  collapsed by default: the badge said a filter was on without saying which
  one. It sits in the search bar now.
