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
- Cost is priced from pi's own `models.json` (`cost` per model, `modelOverrides` winning). The page
  reads it and says where it lives; there is no second price file and no editor. A model without a
  declared price keeps the card pi recorded, and the caption names which of the two is in play.
- No table under the chart: the legend is the table, and each legend entry carries its total.

## Prices

Owner decision (2026-12-15): prices belong in pi's configuration, not on the page — `models.json`
already carries `cost` per model, with `modelOverrides` for a built-in. So the page only reads them:
one line naming the file, no editor. Cost stays derived (re-priced per read), never billed.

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

## 1. The verdict line

**The line names the worst problem; the badge says whether requests are answered all the same.** An account is named
when it is alone in its state and counted when it is not, and the other problems stand under it. Worst first:

| state | the line |
|---|---|
| an account was refused | `Anthropic work needs signing in` |
| a pool or a provider has no account that can answer | `xAI cannot answer` |
| a pool has come to a key behind its subscriptions | `chain/* is billed to the API key personal-api` |
| an account is past its plan and bills extra | `Anthropic work is on paid extra usage` |
| an account is at its limit | `Anthropic work is at its limit` |
| an account is nearly used up | `Anthropic personal is nearly used up` |
| none of these | `Every account can answer` |

The badge is `unavailable`, `needs sign-in`, `costs extra`, `still serving` or `ok`. It is `costs extra` only when the
*next* account to answer bills for what a plan would have covered: one further down the order is that account's own row,
and a key the reader put before every subscription is a choice, not news. An allowance nobody has read yet counts as enough, because the
token is known to be good; `unknown` is for an account of which not even that is known.

"Next" is where the pool really starts, with the account that answered last (`setPoolCursor` in `src/pool.ts`). It
stays there until that one fails, so a pool that fell back to an API key goes on being billed after the plan is back.
The server half of the page runs in the daemon, beside the sessions, and reads and resets it there; a pool in pi's
terminal keeps a start of its own, which the page cannot see. The line's action is the fix, **Sign in**, where there is one; `Refresh usage` belongs to the page.

## 2. Heatmap and remembering the view

**Shape**: 7 rows (weekday) × 24 columns (hour), Monday first, midnight left. Sources converge on
day × hour for "when is it busy"; 24 rows is too tall to scroll past on a phone, 7 × 24 compresses to
~12 px columns which still taps. A single sequential ramp, 5 steps, `TRACK` for "no turns" so empty is
distinguishable from the lightest step. One tab stop for the grid, arrow keys move the active cell, each
cell has a name of the form `Wed 14:00 · 1.2k tok`.

Availability: `host.settings` does not write. The daemon-side plugin has `storage` (`read`/`write`/
`remove`, host-owned) — the saved view lives there under `view`, as `{metric, view, window, dimension}`,
with the ship defaults used when it is absent.

Saving is explicit, as asked: a **Save view** button shows only when the current combination differs
from the saved one; the saved one loads on open; **Reset** clears the record. Runs of the same
combination do not re-save.

## 3. Rates — research, no design yet

What the field does:

- **Unit**: every cost map stores *per token* with separate fields for input, output and cache reads
  (LiteLLM: `input_cost_per_token`, `output_cost_per_token`, `cache_read_input_token_cost`); docs and
  dashboards show per 1M because that is the scale humans read. Per-token is needed for precision on
  small models (a cheap model can be $0.0000002/token).
- **Inheritance**: a shipped default map plus per-deployment overrides and an explicit "custom map"
  escape hatch; entries are per model, never per account.
- **Snapshot vs recompute**: billing systems snapshot the rate on the row they bill (an invoice cannot
  change); analytics tools recompute (a corrected price fixes history). Mixing them silently is the
  mistake: it makes yesterday's figure change tomorrow.
- **Subscription accounts do not bill per token at all.** A declared rate on an OAuth account is
  "what this would have cost", not spend. That is a different noun from the API-key rows, where it is
  real money.

Consequences to decide together:

1. Store per token (precision) and *show* per 1M (readability), or store what is typed?
2. Per model with inherited defaults — who supplies the default (ship a card, or read pi's own model
   metadata)?
3. Snapshot per turn, or recompute history? Recommendation: snapshot for API-key accounts (real money),
   recompute for subscription accounts (an estimate), and label the column by which it is.
4. Currency: single (USD, the card's), no FX — confirm.
5. Where the editor lives: in the chart's Cost state, or a separate Rates section? (Leaning: the Cost
   state, inline, because that is where the missing number is felt.)

## Issue #16 against the code today

Status per item, each checked in a real pi with several sessions in one process
(`test/pi-host.test.ts`):

1. **A switch, rename or removal reaches every live session.** Every store change, and every publish after
   it, re-runs `PinnedSessions.follow`, the footer and the stale-failure note for each session. A pin follows
   a rename to the new name (`pi-multi-account-renames.json` records it, so a session opened later follows it
   too) and the active account after a removal, and the session is told once. The old name keeps answering as
   an alias that lists no models, so a run under way is not cut. In PI WEB every session publishes into one
   registry, and a session that has not read the change yet can take the new alias out again for a moment, so
   a session that could not move tries again by itself. 1.9.0 claimed the follow-after-removal half, but called a
   `ctx.setModel` that pi does not have; only the tests' stand-in did.
2. **Quota is a failover trigger whatever the status.** `src/core/spent.ts` reads the vendor's words, for
   pools, chains and routes alike. A spent account is announced once in the session it happened in, or, for a
   request no open session made (a title, a compaction), in one on the same pool, chain or route; a
   routine 429 or 5xx rotation stays in the log. Failover across all accounts of a provider is a pool with
   every account, or a chain or route target with the accounts listed.
3. **A failed turn on an account that is no longer active** is named in the session's status until a turn is
   answered, and the session asks once whether to try it again (`offerRetry` in `src/session-state.ts`). Yes sends
   a message of the extension's own that starts a turn and is not shown, because pi keeps the failed reply out of the
   model's context and the reader's message is still there. Sending something, switching back or an answered turn
   withdraws the question. A session that is still working, or that pi is retrying by itself, is not asked.

A session whose pool, chain or route is deleted goes on with the first account that one named, not with the active
account: the reader chose those accounts for this conversation, and another may bill differently.

Pi may hold the provider it was first given for as long as it runs (PI WEB does), so pools, chains and
routes read their file on every use instead of keeping the definition they were registered with.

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
