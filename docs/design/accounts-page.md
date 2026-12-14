# The Accounts page: design

Written before any code in this round, for review (owner, 2026-12-14). Sources for the principles are
listed at the end; the numbers for the retry behaviour are read from `src/pool.ts`, not guessed.

## What the page is for

One question, three levels deep: **can a request be served right now, by whom, and what fixes it.**

The page is not a dashboard of everything the package can do. Charts, rates, routes and providers are
all *instruments*; the account and its chain are the *subject*.

## Principles

1. **Lead with the state, not with instruments.** A reader opens this page because something is wrong or
   to check that nothing is. The first line is a verdict; the chart is below the chains, because spend
   never tells you who answers the next request.
2. **Progressive disclosure.** Three levels, each one press deeper:
   L1 verdict line (`2 accounts need sign-in · personal limited until Thu`) → L2 one row per chain
   (provider id, its order, who can answer) → L3 the account itself (allowance, use, sign in, remove).
   A level shows only what the level below cannot: the top never repeats the chart, a row never repeats
   the panel.
3. **One object, one row.** `anthropic/*` and `anth/*` were two rows for one chain; aliases become a
   count on the row (`+2 aliases`), not rows of their own.
4. **Colour has one job: status.** Series colours only in a chart that has several series; a single
   series is neutral. Meters are neutral until they run low (warning) or out (danger). A heatmap uses
   one sequential ramp, never a categorical set.
5. **The smallest surface that fits the edit.** Order is arrows on the row (one value, in place);
   "add account to chain" is a picker; rates are inline per model. Nothing here needs a dialog except
   removal, which is destructive and rare.
6. **Every action closes its loop.** Each mutation says what it did on the row it did it to, the row
   re-reads, and the reverse action is next to it (Use ↔ In use, Remove → "Removed · Undo" 5 s).
   An action whose result is invisible is a bug, not minimalism.
7. **Machine-honest.** The page is about the machine that serves it. Other machines are a section, not
   a merged world: an account lives on one machine's store, and pretending otherwise is how a chain
   shows an account that cannot answer.

## The chain, and when it starts over (facts the UI must show)

- Every request starts at the **top of the chain**; the order is only rotated so that the account that
  last answered is tried first. There is no "sticky provider".
- Inside one request every member is tried in order. A second full pass happens only when the failure
  was a stream error (`MAX_PASSES = 2`).
- Across requests, after **3 consecutive requests where every member failed**, the next request waits
  before its first attempt: 1 s, 2 s, 4 s … capped at 30 s. Any answer that streams clears the streak,
  and a gap of **60 s** forgets it.
- A member whose refresh failed is skipped until its recorded backoff ends (6 h for a rejected token,
  2 min → 15 min for an endpoint outage), unless its token changed.

So: **the chain restarts at the first provider on every request**; what the governor adds is a pause
*before* the first attempt once the whole chain has failed three times running. The page states this in
one caption on the chain section, shows the current streak and pause, and offers **Retry now** (clears
the streak) — the inverse of "why is it slow".

## Charts

One control, two axes: **metric** (Tokens | Cost) × **view** (Bars | Stacked | Heatmap), over a window
(24 h | 7 d). Default: Tokens · Stacked · 24 h.

- Bars: one series selected in the breakdown; Stacked: the breakdown's series; Heatmap: a single-series
  grid (day × hour) with one sequential ramp — the only view that reads well when the question is
  "when", not "how much".
- Cost appears only when a rate is declared: the built-in card is a default, and a row can override it.
  Without any rate the Cost axis says "set a price" and opens the rates editor instead of drawing a
  guess. (Today cost comes from the card and is shown as if it were money.)
- No table under the chart: the legend is the table, and each legend entry carries its total.

## Rates

Per model, `$ / 1M input`, `$ / 1M output`, `$ / 1M cache read`, with the built-in card as inherited
default. Inline, three small fields, one row per model, "inherited" shown as the placeholder. Cost is
derived, never stored on the activity log, so changing a rate re-prices history.

## Multi-machine

Available today: `host.fleet` (machines, reachability, session boards) and **approved cross-machine
browser calls** (`/api/machine-access/requests`, CORS per approved origin). Not available: a host API
that calls a plugin operation on another machine.

Therefore, in order of value and cost:

1. **A section per other machine, read-only** — the machine's verdict line and chain names, fetched from
   that machine's own plugin after approval. Cheap, no core change, and it answers "is the phone able to
   answer right now".
2. **Act across machines** — reorder/refresh on another machine through the same approved origin.
3. **Shared chain** — one order replicated to every machine. Needs a decision: which store is
   authoritative, and what happens when a machine is offline (queue or diverge). This is where a core
   API (`callOperation(machineId)`) would earn its place over hand-rolled fetch + approval.

## What gets removed

- The duplicate `anth/*` row and the separate route group (routes fold into the chain list).
- The chart's table (legend carries the totals).
- `aggregate:` / `route,` prefixes (`route` is already a tag).
- The three-node "Other providers" note about `/accounts`: it becomes the h1 hint, once.

## Open questions for review

1. Should the verdict line count *pools*, *accounts*, or *both*? (Leaning: accounts, one sentence, no
   numbers when zero.)
2. Heatmap over 24 h × 7 d or 7 d × 24 h? (Leaning: hour × day, left to right time.)
3. Rates: per model or per account? (Leaning per model; accounts differ only by subscription price,
   which is not per-token.)
4. Cross-machine: is a read-only section worth the approval flow on every machine, or is per-machine
   navigation enough for now?

## Sources

- NN/G, *Progressive disclosure* — show few things first, the rest on request.
- Primer, *Edit* — match the surface to the scope; inline for one field, dialog for full attention.
- Datawrapper, *10 ways to use fewer colours*; Wilke, *Fundamentals of Data Visualization* — colour only
  when it does a job position cannot; ≤ 8 categories; sequential ramps for magnitudes.
- DAR, *B2B dashboard information architecture* — objects, states, paths; lead with key data.
