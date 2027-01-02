## Unreleased

Everything here was found by running the extension in a real pi with several sessions in one process
(`test/pi-host.test.ts`). The other tests use a stand-in for pi that accepts any call, which is how the
first three shipped.

PI WEB 2.202701.0 and older cannot add a provider while they run. There, a pool, a chain or an account created
or renamed meanwhile can be chosen once the session daemon has restarted.

- **Chains and routes work in pi.** `<chain>/<model>` and `pma/<route>` sent the vendor pi's placeholder key
  (`local-chain`, `local-route`) instead of the account's, so every request from a session was refused. The
  HTTP gateway was not affected.
- **Named pools can be chosen.** A pool not called `anthropic` was registered in a form that lists no models:
  `/pool-create team …` succeeded and `team/<model>` did not exist.
- **A rename takes every session along (#14).** Sessions pinned to `anthropic-<old>` move to the new name with
  their thinking level, including ones opened later, and for Codex, xAI and Copilot accounts as well. Pools,
  chains, routes, gateway key scopes and pi's settings (the default, the scoped models, and what is set per
  model) are renamed too. A session in the middle of a run is not interrupted, and where it cannot move yet the
  old name goes on working.
- **A pin whose account was removed follows the active account (#16)**, as 1.9.0 said it did: that version
  called an API pi does not have and told you to add the account again. Removing the active Anthropic account
  makes the next one active at once. With no account left a session stops, in every pi that is running, instead of
  going on with the removed account's token.
- **A session opens on the model it was left on.** pi goes by the last reply, which names the vendor, so a session
  on a chain, a route or a Codex account came back on the active account or on the default model. When its model
  is no longer available, the session says so and names the one it uses instead.
- **A background subagent keeps its own model.** One that starts from a copy of its parent's conversation was put
  on the parent's account when the parent was pinned to one: the run ended with `model_verification_failed`, or was
  billed to the parent's account without a word.
- **A spent plan or balance fails over whatever status reports it (#16)**, such as Anthropic's 400
  "You're out of extra usage" or a 402, in pools, chains and routes. The session is told which account was spent
  and which one is tried next. A route that runs out of targets ends with the vendor's own words.
- **A turn that failed on an account the session has since left can be tried again (#16).** The session asks
  "Try the last turn again?", naming the account it failed on and the one in use now. Yes goes on with the turn
  without sending your message a second time; sending something else, or switching back, withdraws the question.
  A plan that runs out after the vendor has started to answer counts as well.
- **Persistent stays on when the login renews its token.** The checked connection was recognised by the access
  token itself, which OpenAI replaces every hour, so a long task lost the mode part-way. It goes by the login now:
  the issuer, the subject, the client the sign-in registered and the ChatGPT account. Measured on a real OpenAI
  login with `gpt-6.3-astra`, across a renewal: tasks on 1.10.4 dropped to "Persistent off", tasks on this version
  ran on. A model that does not support the mode is named as the reason, and choosing another model clears the
  failed check.
- **A token that ran out is renewed before the first request.** pi started after the active Anthropic account's token
  had run out sent the old one first: `pi -p` ended with a 401 each time, and in the terminal the first message
  failed. Only a pool called `anthropic` was spared, and PI WEB. With `PI_MULTI_ACCOUNT_ALIASES=0` it stays as it was:
  pi's own provider answers there.
- **The Accounts page says what the next request will do.** Its first line names the worst problem and whether the
  next request costs extra, be it a plan's extra usage or an API key behind subscriptions. Every pool is listed in the
  order the next request tries it. A pool goes on with the account that answered last, also when one before it can
  answer again; the page says so now, and **Start with …** sends it back to its first one. The order is dragged, moved
  with the arrow keys, or changed with a **Move up** button, here and on Fallback chains; in 1.10.4 moving an account
  of a pool that holds every account ended in `"anthropic" has no ordered pool`. Such a pool offers **Try first**, and
  a provider without a pool **Use**; neither changes the order of another pool any more. An account whose token ran
  out reads "renews on use" instead of "token expired", and only a renewal the vendor refused asks for a sign-in, not
  one that failed on the way. OpenAI accounts show their own use of the last 24 hours and link to OpenAI's usage
  page, which is the only place that shows their allowance. The page opens about ten times faster (490 ms to 34 ms
  on the machine it was measured on).
- Turns on an OpenAI account are counted for that account, and an account's history follows a rename.
- **A session whose pool, chain or route is deleted goes on** with the first account that one named, and is told
  once. It used to fail with `Provider is not configured: team` until you chose another model. Deleting the pool
  called `anthropic` in PI WEB no longer breaks every session on `anthropic/<model>` until the session daemon
  restarts: the active account answers.
- **A message typed while pi's terminal is still opening a session waits** for the session to be back on its model.
  A model you pick in that time stays, and `/reload` leaves the model as it is.
- **Models that only pi knows no longer disappear (#18).** The `anthropic`, `openai-codex`, `xai` and
  `github-copilot` wrappers stand on pi's own providers, with the catalogue `pi update --models` keeps, so
  a vendor list that cannot be read no longer shrinks `/model`.
- Edits to a pool, a chain, a route or a provider definition apply to the next request in PI WEB. They used to
  wait for the session daemon to restart when the entry existed at startup. A new order starts from its first
  target, where a session used to stay on the one it was using, on a chain or a route for up to an hour.
- A pool made, changed or deleted in another session or in a shell is noticed without `/reload`.
- The HTTP gateway waits for a route's caps whichever target has them. Only the last target's answer used to
  decide, so a route ending in one that could not translate the request gave up at once.
- An account renamed while it is being signed in again stays one account.
- Removing an account that is pi's default provider puts the default back on the active account. A default that
  only looks like an account's, as another extension's provider may, is left alone.
- An OpenAI account called `codex` no longer hides the Codex provider. Its own id is `openai-codex-account`.
- pi's settings are changed under pi's own lock, also when `settings.json` is a link, and a store that cannot be
  written leaves the record of renamed accounts as it was.
- A session whose model is no longer available says so until you send a message on the one it uses instead, not
  every time it is opened.
- A route in PI WEB can name a provider of another extension.
- A store change that arrived while the previous one was still being read could be missed for up to
  15 minutes.
- An active account rejected with a 401 had its token replaced again with every store change until the run ended,
  and each replacement revokes the one in use.
- An account removed while its token was being renewed came back.
- The cache of the vendors' model lists keeps the latest 50. It had one list for every token an Anthropic account ever
  had, 6.7 MB on the machine this was found on, and was written anew with each refresh.
- A change in `/accounts` from a session on pi's own Codex or Copilot login no longer breaks that login
  ("No API key found for openai-codex") for every session until pi or the session daemon restarts.
- A pool fails over on every 5xx, a proxy's 520 to 524 included.
- In PI WEB, a pool's footer and the Accounts page's history name the account that served, not the active one.
- Saving the order of a pool on the Accounts page no longer ends in "Unknown provider" when the pool is not
  called `anthropic`, and keeps a member added since the page was read.
- A router's model listed under `anthropic` (`pi.registerVirtualModel`) no longer keeps the Claude models pi does not
  know yet out of `/model`.
- A provider of your own in models.json whose id looks like an account's (`anthropic-proxy`) stays your default
  model, and its errors are not blamed on an account.
- For code that uses the core: `RouteRouter.provider()` takes no routes any more and reads the routes file.

## 1.10.4

- `/codex-persistent on` checks the OpenAI Responses or Codex Responses connection you already use, so no
  separate Codex login is needed. The mode stays off until that connection has called a local clock
  tool and answered with its result, and a changed model or credential needs a new check.
- A check that fails on a spent usage limit, or on a rate, quota or credit limit, says so instead of reading
  as missing Persistent support.
- The clock is an ordinary Pi tool, `pma_current_time`, instead of a server-hosted one. Persistent also
  no longer depends on the model catalog advertising it.
- The Accounts page says that OpenAI and ChatGPT / Codex accounts are separate, and offers to add the
  latter.

## 1.10.3

- A **Fallback chains** page in PI WEB: name a chain, drag its upstreams into order (mouse, touch or
  arrow keys), and optionally limit its models. `<chain>/<model>` is answered by the first upstream
  that carries the model and can serve; a chain may point at another chain, loops are refused, and
  deleting a chain drops the references to it. `/chain` edits the same chains from a session.
- A pool row on the Accounts page opens an **order** editor. Accounts keep only Sign in again and
  Remove; the order is no longer a per-account button.
- `gpt-6.3-astra` reports its documented limits (1,050,000 context, 128,000 output) instead of the
  stale 272k built-in window.
- A sign-in folds away once the answer is pasted and closes itself when it succeeds. Signing in a
  provider's first account makes it the active one.

## 1.10.2

- Read Anthropic's generic `limits` list, so a per-model window such as **Fable only** shows on the
  account and in the CLI instead of vanishing. A scoped limit is labelled with its model and no
  longer decides the whole account.
- Claim Claude Code **2.1.353** as the floor.

## 1.10.1

- Signing in from the Accounts page no longer needs a second press for a pasted answer: a whole
  redirect URL or `code#state` submits itself, and Paste reads the clipboard for a phone that
  landed on the dead `localhost` callback page. The daemon-side callback still finishes on its own.

## 1.10.0

- Add `/codex-persistent [on|off|status]` for Codex subscription models that advertise Persistent.
  This experimental mode uses a 24-hour task budget, enforced by a timer and renewed after 12 h of work;
  it can consume substantially more tokens.
- Add `/codex-fast [on|off|status]` and keep `/fast` as an alias. Fast overrides now apply only to
  the requesting session, even when several sessions share one PI WEB daemon. Both modes reset on reload.
- Refresh thinking-level mappings per account from the vendor catalog without a fixed PMA list.
  The TUI and PI WEB still offer only modes supported by the running pi version.
- Accounts shows a green chain when any member can serve, amber when sign-in is needed to
  restore service, red when no path is available, and gray for unknown availability.
- Fix an Accounts panel request loop that could stall PI WEB (#19). The panel reads its saved
  chart view once per activation, and a late response no longer undoes a selection or save.

## 1.9.1

The same release as 1.9.0 below: its first publish run left 1.9.0 staged and the retried run
collided with it, so the tree is tagged again under a fresh number.

## 1.9.0

The Accounts page stops being a form and becomes a picture of what the machine can do right now.

- **A verdict, then the chains**: the page opens on one sentence about the chains and the fix for it,
  spend below, accounts under the chains. `anth/*`-style duplicates fold into a count, routes join the
  same list.
- **Sign-in from the page**: re-sign-in on a refused account, add a named account, and "Other
  providers" behind one row. The flow lives in the row it was started from. The daemon runs it, so a
  phone needs no local callback.
- **Spend that reads**: stacked, bars and a 7×24 heat map, tokens or cost, one saved view (explicitly
  saved, reset by hand). Prices are declared in pi's own `models.json` and re-price the figures.
- **Allowances refresh often without tripping the endpoint**: measured five reads in a burst, then
  429 with `retry-after`; the server now answers from a 60 s per-account cache, honours that header,
  serialises reads, and the CLI spaces accounts 1.2 s apart. A page polls every 45 s.
- **The page paints the last answer first** from the browser, says when it was read, and replaces it
  when the live one lands; a second tab cannot clobber a newer snapshot.
- **Issue #16**: a switch reaches every live session's footer, a pinned session says it is pinned and
  follows the active account when its own is gone, a spent plan window is `out-of-quota`, and a turn
  that failed on an unused account says so until one succeeds.

## Unreleased

- **Sign-in works on an install without pi's peer packages.** Reported from the tablet as a red
  "Sign-in failed: Cannot find package '@earendil-works/pi-ai'": `pi-accounts` loads the built-in
  OAuth providers through a *variable* import, and `pi-ai` loads each OAuth flow module against
  `import.meta.url`. Neither is visible to the bundler, so both stayed as bare or bundle-relative
  specifiers and only resolved on a machine that happened to have pi's packages installed (npm
  `--legacy-peer-deps` installs none). The providers module is now answered by the bin itself, the
  nine flow modules ship beside it, `dist/` is packed whole, and the build fails if any bare package
  import survives into the bin. `test/packaging.test.ts` holds the shape.

- **An account no longer dies while its token still works.** Reported from the phone, again: `anthropic/work`
  answered "no credential: invalid_grant" while the same account was in use on the laptop. pma held its
  pair for a day, the account went untouched, and Anthropic expires a refresh token that is not used —
  the access token in hand had hours left and was never sent. A rejected refresh now keeps the token
  until it lapses (the account stays marked, so `/accounts` and the page still say a re-login is due),
  and the background refresh no longer lets a token idle out: the answer read renews one that is within
  20 minutes of lapsing, and PI WEB's sampler now renews instead of passing `--no-renew`.

# Changelog

## 1.8.2

- Models GitHub Copilot serves to the account now reach `/model` even before pi-ai ships them (e.g. `gpt-6.3-astra`). Copilot answers `/models` with 400 ("missing Editor-Version header for IDE auth") without its IDE headers; discovery sent only the bearer token, swallowed the failure and kept pi-ai's static list. The catalogue request now carries the headers pi-ai sends on its built-in Copilot models, and discovered Copilot models keep them, so chat on a model only the live catalogue lists is not rejected the same way.

## 1.8.1

- A git install works again. 1.7.8 made `prepare` run `build.mjs`, and npm runs `prepare` on every install, including a git install with `--omit=dev` (how pi installs extensions), where `esbuild` is absent, so `pi install` / `pi update --extensions` failed with `Cannot find package 'esbuild'`. `dist/` is committed, so an install needs no build; the build now runs on `prepublishOnly`, before `npm publish`.

## 1.8.0

The Accounts page is rebuilt around what the package is for: several accounts, their fallback order, and what each has left.

- **How requests are served**: every aggregate with its fallback order and which members can answer now (a spent window, a dead token, overage still serving), providers that use only their active account, and saved routes.
- **Allowance on every row**: all subscription accounts are read when the page opens (one CLI call) and per provider on Refresh usage; a row leads with the share left per window, its place in the fallback, and "limit reached", "on extra usage", "rate limited" or "needs sign-in" when the vendor says so.
- **Usage overview**: one line (tokens · turns · cost, 24 h) that opens to tokens per hour or per day, broken down by account, model or provider, with a table of shares.
- **Per-account panel**: a bar per quota window, the remaining share over 7 days, the account's own hourly use, and Use / Remove.
- **Activity log**: every answered turn in a pi session is appended to `pi-multi-account-activity.jsonl` with the account that served it — the pool's account, an alias's account, or a native provider's active one. Rotates at 8 MB.
- **Quota samples**: every `usage` read appends its windows to `pi-multi-account-quota.jsonl`; PI WEB samples every 15 minutes.
- `usage` renews a lapsed OAuth token (under the store lock) before asking, and reports a failed renewal as `token renewal failed` instead of whatever the vendor answers to a dead token (Anthropic answers 429).
- The browser module's file name now carries the package version, so every release is a new URL (1.7.9's fixed `v2` name did not deliver that).
- Providers with nothing set up collapse into one line; the retired Antigravity is listed only while leftovers remain.

## 1.7.9

- The page says what the read is doing instead of drawing a blank box: "Reading the accounts…", "The accounts could not be read." with the reason and Try again, or "No accounts on this machine yet". The host's own read vocabulary is used instead of being left empty.
- The browser module has the version in its file name. Pi-web hashes the module URL from the snapshot it took at start while serving the file live, so a replacement without a web restart kept the same URL with different bytes; Safari caches per URL and stayed on the old file while Chrome revalidated. A new name per build removes that trap.

## 1.7.8

- The command line no longer needs Pi's peer packages: `bin` runs a bundled CLI, so an install with peer resolution skipped (or a machine where Pi's own packages are elsewhere) still lists and changes accounts. `prepare` builds it, so a fresh clone and a publish carry it.
- The login row is there for every provider and says whether Pi holds a credential for it ("not signed in" when not), so an empty provider is no longer a bare heading and never claims to be signed in.
- Removing an account asks first on the host's own dialog, then leaves a `removed <name>` line; cancelling keeps it.
- An account added or removed elsewhere — the `/accounts` command, another device — appears or disappears on an open page within a second or two: the page polls a cheap fingerprint of the store and pi's auth file and re-reads only when it moved. The tick stops when the page is disposed.
- The empty page says where an account comes from; a filled one explains what the page does.
- Docs: the standalone command carries the Pi client libraries itself and needs no peers.

## 1.7.7

Everything in 1.7.6 never reached npm (its tag carried the previous version), so this is the first release of both rounds.

- Test-only round behind 1.7.6: a refused switch is now a real switch attempt on an enabled button, its message is asserted on that row rather than anywhere on the page, and both the refusal and the old usage answer must be gone once a switch succeeds.

## 1.7.6

- Test-only round behind 1.7.5: the stale-usage case now really switches accounts (and covers a refused switch), an empty provider is asserted to be no error, and `statusFromNote` hands its evidence back instead of the row re-deriving it with a second, case-sensitive pattern.

## 1.7.5

- Every account row opens its own management panel: using an account, reading its usage and removing it are three independent buttons, no longer one shared slot and a removal strip under each group.
- Usage is offered on subscription accounts only; a key profile gets use and remove, since the CLI's usage asks an OAuth credential.
- A usage answer now outranks the clock (`429` rate limited, `401`/`invalid_grant` needs sign-in), the plain token-expiry wording is "token expired", and a switch or removal clears the answer it described.
- The login row appears only for providers that have stored accounts, instead of marking every empty provider active.
- A host that can list but cannot draw row buttons gets "needs a newer PI WEB" instead of a silently read-only page.
- The page accepts the store's account names (including a leading dot) again.

## 1.7.4

- A stored account that happens to be named `default` keeps its removal: the page tells the builtin row apart by its kind, not by the name.
- `account activate <provider> default` is covered end to end by a CLI test (clears the active account, the stored account survives, `remove default` refuses), and the lockfile follows the package version.

## 1.7.3

Same as 1.7.2 plus the round after its tag: the `default` row back to pi's own login, a killed CLI reported as one, and the tests made able to fail (per-session registries, upstream provider list, the agent-dir argv).

## 1.7.2

- An account added or re-signed-in while PI WEB runs now appears (`anthropic-<name>` in `/model`) within a second instead of needing a daemon restart. The follower polls the account id set next to the existing file watch, so a login that lands in the window between a session's own sync and its watcher starting is still seen.
- If a registration does not stick, `provider.register_missing` is logged with the provider id; a failed `fs.watch` is logged as `watch.unavailable` instead of being swallowed. Both were silent before, which is how "the alias never showed up" reached a restart to fix.
- The poll runs every second instead of every two, and the first tick after it starts always reconciles, so a login landing between a session's own sync and the watcher is still caught.
- The follower survives a session ending: the PI WEB daemon runs every session in one process, and the first shutdown used to clear it for the rest.
- PI WEB gets an **Accounts** page in Go to: every account with its kind, remaining lifetime, the active one marked, and presses for use, usage and removal. It reads and writes the store through the CLI (`account activate` is new), so no private import enters a browser bundle. Sign-in stays in a session's `/accounts`.
- The account poll no longer spends a second full catalogue refresh per login: the branch advances the stat snapshot it is about to compare.
- An alias registers on the **session's own** model registry, not only through the process-wide API: with many PI WEB sessions in one daemon, an alias used to land in whichever session was active, so a new account stayed missing in the session on screen.
- A failed usage read says so (`usage failed: HTTP 401`) instead of reading like an empty plan.
- The page takes the agent directory the daemon's profile uses, not the instance's data directory: on this stack those differ, so the page listed a shadow store while the daemon served the real one.
- The follower counts its sessions by session id (the host hands a fresh context to every event, so a counter keyed by the object never matched its own stop) and publishes to **every** session still open, not only the last one seen.
- Every account row has its own removal; a leftover `google-antigravity` entry can be listed and removed again (the page offers it too, marked retired).
- The page carries a `default` row for pi's own login: `account activate <provider> default` clears the active account, so there is a way back from an account (the store models the built-in login as no active account).
- A CLI the kernel killed reports the signal instead of reading as success with empty output.

## 1.7.1

- An account whose token endpoint keeps failing is no longer asked again on every request. The pool reads the refresh backoff the background sweep already kept: inside it the account is skipped, its recorded reason is passed to the breakdown instead of a fresh round trip, and the request moves on to the next account. This is what an expired or revoked refresh token (`invalid_grant`, `Refresh token expired`) looks like from the pool, and one dead account used to cost a failing token call before every single request.
- Only a permanent failure gets the "re-login this account in /accounts" advice; a network or 5xx blip on the token endpoint is retried on its own and keeps the "tokens are not the problem" wording. The footer's list of accounts needing a re-login follows the same rule, and no longer names accounts a retry still fixes.
- A re-login lifts the skip by itself: the new token no longer matches the failed one.

## 1.7.0

- Google Antigravity is removed: the provider, its `/accounts` sign-in, the `antigravity` / `antigravity-<account>` models and `usage google-antigravity`. Since 1 December 2026, section 6 of the Antigravity terms forbids using Antigravity OAuth tokens in third-party software, and Google suspends the account's Antigravity access for it. Use Gemini through an AI Studio or Vertex API key instead.
- A `google-antigravity` entry left in `pi-accounts.json` by 1.6 is still read and kept without breaking the other providers; `pi-multi-account account remove google-antigravity <name>` forgets it. Revoke the grant too, at https://myaccount.google.com/permissions.

## 1.6.3

- A model whose id already ends in its thinking level (`gemini-4-hydrogen-xhigh`, `gemini-4-neon-low`) no longer offers a level picker in `/model`, and no level is sent for it: the catalogue lists each level as its own model, so the two controls were duplicates. Ids without a suffix (`gemini-3-flash`, the Claude ones) keep the picker.
- The catalogue's own fields are read for what they are: `maxTokens` is the context window and `maxOutputTokens` the answer ceiling, instead of the window being hardcoded and the context used as the ceiling.

## 1.6.2

- Antigravity's catalogue filter follows the API's own `disabled` flag instead of the `-disabled` id suffix, so a model Google marks unavailable is left out even if its id reads plainly. Gemini 4 Neon and Carbon arrive that way on an account whose tier is not served them: they are listed with `disabled: true` and no allowance bucket, and a request for one answers `404 Requested entity was not found`. Hydrogen variants are the ones such an account can run.

## 1.6.1

- Antigravity sign-in works from any browser. The flow now uses the client's own terminal redirect (`https://antigravity.google/oauth-callback`), whose page shows the code to paste; the loopback at `127.0.0.1` is unreachable whenever the browser is not the machine running pi — a phone, another host — and Google answers such a code as `invalid_grant: Malformed auth code`. The pasted text may be the code alone or the whole page address.
- A fresh access token is the only one the grant keeps: each refresh invalidates the previous one, so nothing else may mint tokens from the same refresh token in between.

## 1.6.0

- Google Antigravity is a subscription provider like the other three: `/accounts` signs in a Google account with Code Assist access (OAuth with PKCE, the Antigravity client, project discovery and onboarding), `antigravity` / `antigravity-<account>` serve the account's own catalogue — Gemini and Claude alike — through the envelope Antigravity's language server uses, and `usage google-antigravity` reports the per-model allowance.
- The wire shape follows the reverse-engineered Cloud Code protocol, so a Google change can need an update here.

## 1.5.3

- Grok allowance is readable, so `usage xai` and `GET /v1/usage` answer for it: the Grok CLI proxy's billing view (`/v1/billing?format=credits`) reports the plan's window (weekly on SuperGrok), the share spent and when it resets, plus on-demand when a cap exists. A free account answers without a period, which reads as "no allowance window" rather than an error.
- The plain `/v1/billing` shape (`monthlyLimit`, `used`) is not what a subscription reports — it stays 0 even while the plan's window is being spent, which is why Grok looked like it was running on a free quota.

## 1.5.2

- An exhausted API-key balance no longer ends the request on that account. Anthropic answers it with a 400 `invalid_request_error` ("Your credit balance is too low"), which the pool classified as a request problem and reported verbatim; an account-level 400 (also OpenAI-style `insufficient_quota`) now fails over like a 429 and marks the account as out of credit, and a bare 402 does the same. A 400 that is really about the request still stays one.
- The `anthropic` pool's explicit order was overwritten to `all` on this machine, which is why the empty key profile came before the key with balance; ordering is a config fact, the classification above is the code fix.

## 1.5.1

- An unreadable account store now says what to do: the parse error is followed by "if this host was started before the account file was last written, restart it so it loads the current schema". A host started before API key profiles were installed rejected every store that has one ("`personal-api` credential type must be oauth") and every turn failed with no way forward in the message.
- Pin both account shapes with tests: an API key profile reads beside an OAuth account, and an unknown credential shape carries the restart hint.

## 1.5.0

- `usage [provider] [account] [--json]` and `GET /v1/usage` (admin key) report what is left of a subscription's allowance and when it resets, read from Anthropic's OAuth usage endpoint and ChatGPT's backend usage endpoint — the ones Claude Code's `/usage` and Codex's `/status` read. Nothing is cached and no routing decision is taken from it.

## 1.4.1

- Regenerate the lockfile after the merge: the branch still pinned pi 1.5.0, so `npm ci` in the release job refused it.

## 1.4.0

- Named API key profiles: an account can hold `{ "type": "api_key", "key": … }` beside the OAuth ones, so an API key is
  an account like any other — `anthropic-personal-api/<model>`, a pool member, a route target, a `/model` entry — while
  an Anthropic subscription account keeps its own name. Nothing rotates a key: refresh, the background sweep,
  `refresh-cli` and the 401 notice all skip it, and the built-in model list answers for its catalogue (a key has no
  vendor catalogue of its own). `/accounts` gains "Add API key profile", "re-login" on a key profile asks for a new key,
  and `account add-key|list|remove` do the same without the UI. Requires pi-accounts 0.54.8 (store schema).
- Gateway: a route-restart wait the request's own deadline cannot cover is no longer started, so a capped route answers
  the 429 with its `retry-after` instead of being aborted mid-wait into a 504.
- Gateway: when every target of a route refuses on a 429 or a retryable error, the gateway waits (2 s, then 5 s, 10 s,
  30 s, 60 s) and starts the route again, up to `PI_MULTI_ACCOUNT_ROUTE_RESTART_SECONDS` (default 180, 0 disables), so the
  caller rides the cap out instead of failing the turn. A 429 on a translated target now rests that target like a native one.
- Gateway: `PI_MULTI_ACCOUNT_REST_MAX_SECONDS` sets how long a capped target rests before it is tried again
  (default 1800). A route with a cheap last target then retries the good ones on the operator's interval, not a fixed one.
- Routes: `aliases` let a route answer to other model names, e.g. the catalog name a client such as Letta can only
  send; `reasoning` (off … max) sets the thinking level for every request on the route, whatever the caller asked,
  so the operator tunes thinking at the gateway. A key allowed the route may use its aliases.
- Providers: a defined model may carry `compat` (pi-ai OpenAI-compatible settings), so a vLLM/SGLang server gets its
  thinking switch, e.g. `{"thinkingFormat": "chat-template", "chatTemplateKwargs": {"thinking": true, "reasoning_effort": "max"}}`.
  Without it a translated request sent only `reasoning_effort`, which such a server ignores.
- Routes: `retry429` (0-5) retries a rate-limited target before the route moves on, honouring `Retry-After` up to 15 s.
- Routes: `translate: "lossy"` lets a target of another protocol take over a conversation that carries signed thinking or
  vendor-only request fields; exact translation (`true`) is unchanged.
- Gateway: a target that cannot take a request in its protocol is skipped instead of ending the request. A Messages
  client with adaptive thinking in front of a route whose first target was Codex got a 400 for every request, though the
  second target was native and free (Letta, 2026-11-26).
- Gateway: a translated target's own 400/413/422 moves on to the next target; a native target's still ends the request.
- Translation: a Messages `system` message between turns is carried over instead of being refused as an invalid role.
- Gateway: tool ids another vendor made (`call_…|fc_…`) are rewritten to Anthropic's pattern on a native Messages request;
  the first Anthropic turn after a lossy failover was refused with a 400 on every retry.
- Gateway: a 429 with a long window (Retry-After or "try again in ~N min" over a minute) is not retried and the target
  rests (30 minutes at most, then it is tried again: a cap can be lifted early); a target still limited after `retry429` rests five minutes. Resting targets are tried last.
- Gateway: the vendor's reason for a refusal and why a target was passed over go to the service log.
- Gateway: a refused request (400/413/422) carries the vendor's own error type and message, taken only from its JSON error
  object, so a client can act on it (Letta compacts on "prompt is too long"; with a bare "HTTP 400" it failed every turn).

## 1.2.3

- A misspelt `:api` on a route target is refused instead of becoming part of the model id; two targets differing only in shape are no longer collapsed by `targetId`.
- The pool's session record is per session, so one pool's switch no longer discards another pool's entry; the session id is read once per request.
- An API key profile reads as one when a refresh meets it, instead of "was removed", and prints no `0min` expiry.

## 1.2.2

- An edited provider definition is applied: the cache is keyed by the definition's content, so an in-place edit replaces its provider instead of never taking effect.
- The reserved-id rule used the wrong alias prefixes (`openai-codex-` instead of `codex-`), so `codex-…`/`copilot-…` ids were accepted.

## 1.2.1

- Provider definitions hardened: alias-shaped ids (`anthropic-work`) and colons in model ids both work, the definitions file is watched while a daemon runs, one provider object per definition is reused, `saveProviderDefs` takes the same lock as add/remove, `baseUrls` gives a shape its own URL, and a key stored for the provider beats the definition's own source.

## 1.3.0

- Upgrade to pi 1.7.0 and pi-accounts 0.54.8. The account file, its schema and its lock are unchanged; the account menu also offers the OpenAI and Meta logins pi-accounts 0.53 added.
- Support pi-accounts' named API key profiles next to OAuth accounts: an active API key profile is applied as the runtime key, the refresh sweep and CLI skip them, and an OAuth re-login no longer carries an API key profile's key into the new credential.
- Fix pool failover and mid-session account switches continuing one account's Anthropic message thread with another account's token: a session's provider resources are dropped when its account changes, as pi-accounts does.

## 1.2.0

- A route target can choose the protocol shape it is served on (`relay/model:openai-responses`), and a definition's model may pin its own `api`; the pin wins over the client's protocol and nothing pinned behaves as before.
- Fix the catalogue refresh skipping the account in use: it walked only pinned aliases, so the active account kept the list it had when the session opened.

## 1.1.1

- Fix the abort self-check asserting a rejection that a fast runner can miss.

## 1.1.0

- Providers can be defined as data: `pi-multi-account-providers.json` in the agent directory holds an id, the api shape, a base URL, how a key reaches it and its models, all validated field by field so a typo fails the load instead of routing to the wrong endpoint. A definition registers as an ordinary provider and reaches routing, failover, the gateway and Pi's model list with no special case. `provider list|add|remove` manages the file; keys are never printed.

## 1.0.2

- README: say what "standalone" means for `serve` (an independent process that still needs the Pi peer dependencies and an agent directory, not an independent install), and state plainly what Claude access rests on: a subscription OAuth token sent as Claude Code traffic, not an official API.

## 1.0.1

- Creating a pool from the accounts menu asks again for an empty, illegal or taken name instead of dropping back to the list with only a warning.

## 1.0.0 - 2026-11-19

- **One shared runtime for the Pi extension and an optional standalone API gateway.**
  Account providers, catalog discovery and route scheduling live in `src/core`; the Pi adapter
  registers those providers and commands without creating a second agent session. Pure extension
  use opens no listener. `/gateway start` explicitly creates a session-owned listener;
  `pi-multi-account serve` runs independently under a user-chosen supervisor.
- **Discover complete live catalogs, including GPT-6.2, without a release per model.** Codex,
  Grok, Anthropic and Copilot discovery retain IDs and vendor capabilities instead of only
  overlaying context windows on pi-ai's static list. models.dev enriches metadata; a failed Anthropic
  discovery keeps the last good or built-in catalogue rather than inventing IDs. Client versions
  follow validated published releases, local CLIs and environment floors. Full catalogs are cached
  per identity, and the old Codex window cache remains readable. Unknown models never borrow
  sibling prices.
- **Shared cross-provider routes.** `pma/<route>` in Pi and the same route over HTTP support
  ordered, rotating, weighted or observed-usage scheduling, explicit accounts or all accounts,
  bounded conversation affinity, cancellation and pre-output-only failover. Legacy Anthropic
  pool commands and files remain compatible.
- **Authenticated Messages, Chat Completions and Responses APIs.** Native protocol bodies are
  preserved where possible, including Codex's header-less event streams and sealed reasoning;
  translated requests use pi-ai's transcript/provider contract. Unsupported stateful, sealed or
  vendor-specific features fail explicitly, not by silently discarding them, and an upstream 429
  keeps its own status and `Retry-After` instead of becoming a 502. Client tools are never executed
  by the gateway.
- **Private caller keys, scoped catalogs and admission accounting.** Keys are hashed at rest;
  expiry/revocation, model scopes, RPM, token reservations and concurrency limits are checked
  locally. The usage ledger contains counts and IDs, not prompts or secrets; corruption fails
  closed instead of resetting quotas. A live listener owner is never evicted by a timestamp.
- **Serialize credential rotation across processes, per account.** Concurrent due/forced
  requests share one rotation while the shared account-file write lock remains short-lived.
  Legacy pool mutation now also refuses corrupt files rather than rebuilding and overwriting
  them as an empty store.
- **Compatibility:** v1 requires Pi 1.5 or newer. No account or legacy pool migration is performed;
  installing the extension does not start an HTTP service. An interrupted `/gateway start` cannot
  leave an orphan listener after shutdown. See `docs/gateway.md` for API fidelity, unpriced models,
  token-estimate limitations, deployment security and feature exclusions.
- **Verified live** against real subscriptions: GPT-6.2 Sol over native streaming Responses, GPT-6.2
  Astra over a non-streaming Responses request, a translated Chat turn, a translated Messages tool
  call plus its result round trip, and a Grok turn. Both Claude accounts were under a provider 429
  during release, so the Claude success path rests on recorded earlier runs plus wire tests.

## 0.8.50 - 2026-11-14

- **Grok subscriptions work: `xai` and `xai-<account>` in `/model`.** The account is logged in
  through `/accounts` (xAI's device-code flow, which pi-ai already carries) and resolves its
  token from the store per request, refusals and refresh included. Two things a subscription
  needs that an API key does not: `api.x.ai` refuses the token with
  `personal-team-blocked:spending-limit`, so the aliases use the Grok CLI proxy the subscription
  is for (`cli-chat-proxy.grok.com`), and that proxy answers `426` to a request that names no
  recent Grok CLI, so `x-grok-client-version` rides every request with a pinned floor and
  `PI_MULTI_ACCOUNT_GROK_CLI_VERSION` to raise it. An `XAI_API_KEY` setup keeps pi's own
  provider, which these aliases shadow only while an account is stored.

## 0.8.49 - 2026-11-14

- The account-change notice is a plain line now, and an info instead of a warning:
  `Anthropic accounts: active account changed (none) → work.` An account switch is expected
  behaviour, not a problem, and the log path on the end did not change what the reader does.
  Routine changes (a token rotated, an account added or removed) still stay in the log only.

## 0.8.48 - 2026-11-14

- **`/accounts` can put an account into a pool.** The pool feature only had `/pool-create`
  typed by hand, so an account saved in the menu could not be aggregated without leaving it.
  The menu now offers "Add account to a pool": pick the account, pick a pool or name a new
  one. Adding to an `"all"` pool says so instead of freezing today's account list, and a
  second add of the same account is a no-op.

- The subscription-as-API design is written down in
  `docs/design/subscription-gateway.md`: routes with a fallback chain and weighted
  aggregation, caller keys, passthrough before translation, the ownership lease, and the
  phases. It also records the xAI finding — pi-ai already ships the SuperGrok / X Premium
  device-code login, so Grok needs an adapter and a provider-agnostic pool here, not a new
  login flow.

## 0.8.47 - 2026-11-14

- **A `503 credential validation failed` now says the tokens are probably fine.** That status is
  the gateway's own credential check falling over under load, not a rejected account: measured
  2026-11-13, 31 of them in a row across both accounts and everything green again 35 seconds
  later, while both stored tokens still had hours of life. The wording made it read like an auth
  problem and sent the owner to `/accounts`, so the pool error now adds "the stored tokens are
  usually fine, so retry before reaching for /accounts" for that body. Failover and the stall
  pacing are unchanged — both already treated it as the provider side.

## 0.8.46 - 2026-11-10

- The account-change notice no longer says "by another process": it reads
  `Anthropic accounts: active account changed personal → work.` and the log is still named.
  The cause was already spelled out by the sentence, and the phrase once appeared twice in
  one row. The assembled line is built by `formatForeignChange` so a test can assert it whole.

- Two store-watch defects fixed while there: a self-change announcement was matched against
  the *read* rather than the change, so a write that lost the store lock left it armed and it
  swallowed the next foreign change; and it marked every change of a read as ours, dropping an
  unrelated rotation that landed in the same sweep. The announcement is now consumed by the
  next read either way and only the announced account counts as self. The run counter behind
  the sweep was process-wide; it is per session, so one session finishing no longer releases
  a refresh another session still has in flight.

## 0.8.45 - 2026-11-10

- **Fable 5.2 reaches `/model` before the first turn, and on the alias providers too.**
  0.8.43 added the catalogue entry, but it was registered only from `turn_start`, so a session
  that had not run a turn yet — every session right after a restart — offered no
  `claude-fable-5-2`, and it was never added to the `anthropic-<account>` providers at all
  because those clone pi-ai's own list. The catalogue is now registered at `session_start` as
  well, and the alias list carries the extras, so every entry in the picker that reaches an
  account can reach the model.

## 0.8.44 - 2026-11-10

- The claimed Claude Code version moves on to `2.1.322`, the current release. 2.1.321 was
  only the floor Fable 5.2 needs; claiming the newest release is what keeps a later model or
  gateway rule reachable without another change here, and the pin is a floor either way.

## 0.8.43 - 2026-11-10

- **Claude Fable 5.2, and the version floor it needs.** `claude-fable-5-2` is in the model
  catalogue the plugin adds beyond pi-ai's data: 1M window, 128k output, $8/$40 with $0.20
  cache reads, always-on adaptive thinking — the same shape as Opus 5.5, which the list
  already carried. The claimed Claude Code version moves from `2.1.296` to `2.1.321`, the
  release that introduced the model, because the gateway refuses a model to a client below
  its minimum. Checked live that shaping survives the release's prefix rule: an edited
  system prompt followed by a stored thinking block answers `200` on two turns, and pi-ai's
  Anthropic adapter sends no `computer_20251124` tool, so the other `400` in the note does
  not apply here.

## 0.8.42 - 2026-11-05

- **A network blip no longer reads as broken accounts, and no longer drops a token that
  still had life.** Reported from a Termux install travelling abroad: `getaddrinfo
  ENOTFOUND platform.claude.com` on one request threw out of *both* accounts' refreshes,
  so the pool answered "every account in pool \"anthropic\" failed to resolve a
  credential. Check /accounts." and sent the user to re-login tokens that were fine. The
  refresh path now treats an endpoint failure — unreachable, `403 Request not allowed`,
  `429`, `5xx` — as leaving the credential alone: a stored token that still has life is
  served through it, and only an expired one fails. Real rejections (`invalid_grant`,
  `401`) still fail loudly and still ask for a re-login, so nothing hides a token that is
  actually dead. When every account fails this way the pool error names the endpoint and
  the count instead of `/accounts`, and the new `refresh.deferred` log line records what
  the endpoint said.

## 0.8.41 - 2026-11-04

- **Claude sign-in requests keep their shape on pi 1.5.** pi 1.5.0 reworded its default
  preamble, the tools section's closing sentence and the heading of its `docs` section. The
  shaping that replaces the preamble with a neutral one and drops the two pi-only blocks on
  Anthropic OAuth requests matched none of them, so pi's own text reached Anthropic. Each
  anchor now lists pi's wordings, newest first, and the shaping applies under pi 1.5 and
  under earlier pi alike: the CLI and an SDK host can load one copy of the package on
  different pi versions. Tested with pi 1.4.0 and 1.5.0.

## 0.8.40 - 2026-10-19

- **The request log keeps less of a key.** The `keyKind` field of the request log recorded the
  first 14 characters of any key that is not an Anthropic OAuth token; it now records the first
  6, which still tells key kinds apart. Lines already written keep what they hold.

## 0.8.39 - 2026-10-16

- **Codex Fast mode, `/fast on` or `PI_MULTI_ACCOUNT_CODEX_FAST=1`.** OpenAI's faster
  service tier — renamed from Priority processing, `service_tier: "priority"` on the wire —
  was unreachable from pi: pi-ai's `openai-codex` adapter reads `options.serviceTier` and
  writes it to the body, but `buildBaseOptions` rebuilds the options for `streamSimple`,
  the path the runtime calls, without that field, so a tier set on the request options
  never reached the wire ([earendil-works/pi#11040](https://github.com/earendil-works/pi/issues/11040),
  fix offered in [#11042](https://github.com/earendil-works/pi/pull/11042)). The extension
  sets the field on the payload instead, which survives both, from the same
  `prepareRequest` seam the shaping hook uses — so it covers the aliases, pi's own codex
  login and compaction alike. The backend accepts `priority` only (`fast` is answered with
  `400 Unsupported service_tier: fast`) and a Fast turn spends about 2.5x the subscription
  usage, which the command's confirmation says. Measured on `gpt-5.6-sol`, thinking off,
  identical alternating prompts: 10.5s / 12.8s / 10.5s against 2.3s / 2.7s / 3.6s. pi's own
  cost figure stays at 1x until the upstream fix lands, because that reads the option, not
  the payload; the option is set too, so the figure corrects itself the day pi forwards it.

## 0.8.38 - 2026-10-16

- Publish `@gang-of-beads/pi-multi-account` with the existing accounts library pinned to 0.52.0, without bundling another Pi SDK.
- Keep Pi-owned token, pool, auth/settings and log paths in the selected Pi agent directory, including `PI_CODING_AGENT_DIR`. Existing explicit pool/log file overrides are preserved; no credentials or account files are migrated. (Send Codex Fast mode from /fast and the payload hook)

## 0.8.37

- **The aggregate pool is back in the request path on pi-web.** v0.8.36 attached the
  shaping payload hook by registering `stream`/`streamSimple` on the `anthropic` id. That
  made the billing layer a second claimant of an id the pool already owns, and on a host
  that composes providers once (pi-web) the billing wrapper won: every request skipped
  `runPool`, so a 429 on one account stopped failing over at all — measured, pi-web went
  from 1377 pooled requests to 0, and `personal` sitting at its weekly cap surfaced as a
  bare 429 instead of moving to `work`. The hook is attached in the runtime
  `prepareRequest` patch instead, which fires for every provider and for compaction alike,
  and `registerBillingLayer` is back to registering `headers` only. A test now pins that
  registration to exactly `["headers"]`, because nothing did before.

## 0.8.36

- **Anthropic stops answering OAuth requests with "reverse engineering or duplicating
  model outputs".** That text is Anthropic's `reasoning_extraction` refusal category, it
  arrives as a `200` whose SSE stream then fails, and it fires when the model's own
  reasoning reaches the server as *plain text* — which is exactly what pi's
  summarization transcript does on purpose (`[Assistant thinking]: …`). Measured on
  `claude-opus-5-5`: a summarization request carrying the marker was refused 5/5, the
  same request with those segments removed was accepted 5/5. `[Assistant thinking]:`
  segments are now stripped from summarization payloads (`/compact`, turn prefix, branch
  summary) before the billing header is computed, so `cch` still describes what ships.

  This needed a second seam. `before_provider_request` is driven by pi's agent loop, and
  compaction is not part of it — it calls the provider stream directly with its own
  options, so every summarization request used to reach the wire with no billing header
  and no shaping at all (measured on pi 1.1.0). Shaping now also hangs off the provider
  call's `onPayload`, on the native provider, every `anthropic-<name>` alias and every
  pool; the two routes compose and the result is idempotent. Verified against a real
  `pi -p` compaction: `shape.request summary:true stripped:1`, with the account's 429 as
  the only failure and no refusal.

- **The request body is de-fingerprinted on OAuth requests.** Anthropic's verdict is
  payload-based, not header- or TLS-based: pi's verbose preamble is replaced with a
  neutral four-line prompt, its `docs` section is dropped and the tools section's
  "custom tools" filler paragraph goes. A custom or subagent preamble is left alone, and
  the prompt now stays in `system[]` instead of being relocated into the first user
  message — the layout both `gotgenes/pi-anthropic-auth` and `Sarrius/pi-multi-account`
  settled on, and the one Claude Code itself uses. Mid-conversation section updates take
  the same rules, so a later `tools` change cannot re-introduce what the leading prompt
  gave up.

  Both halves are off with `PI_MULTI_ACCOUNT_SHAPE=0`; only requests that already carry
  the Claude Code identity block are touched, so API-key and Copilot traffic is
  unaffected. The switch turns off the *shape*, never the billing header — an OAuth
  request without that header falls back to the extra-usage lane.

- **A failing tool that returned a picture no longer gets the whole request rejected.**
  Anthropic answers `400 messages.N.content.0.tool_result: all content must be type text if
  is_error is true`. pi-ai encodes a tool result as a content-block array whenever the tool
  returned an image (anthropic-messages.js `convertContentBlocks`) and copies the tool's own
  error flag, so any failing tool that also returns a screenshot — measured with
  `pi-agent-browser-native`'s `agent_browser_code` on a real session — is rejected outright,
  on the *next* request, with no account or model to blame. The errored result is now
  rewritten to text (`(see attached image)`, pi-ai's own wording) before the request goes
  out. Verified both ways against the live API: identical payload, 400 unnormalized and 200
  normalized, and end to end through a real `pi -p` run (`shape.request errorToolResults:1`).
  This one is a pi-ai bug, not a fingerprint, so it is deliberately **not** behind
  `PI_MULTI_ACCOUNT_SHAPE` — turning the switch off should not also lose the 400 fix. It
  applies to OAuth requests only, which is where this extension owns the payload.

- **A pool that is failing everywhere paces itself, and says so.** pi retries a failed
  turn on its own and every retry is a fresh pool call, so a provider condition that hits
  all accounts becomes a retry storm: the incident behind this ran 334 attempts over five
  hours, 216 of them after the pool had already run out of accounts. After three consecutive
  all-account failures the next request now waits before its first attempt, doubling from
  1 s to a 30 s ceiling; a request that streams anything clears the streak, and a request
  more than a minute later is not paced at all. The surfaced error names the wait, and the
  pause is logged as `pool.stall_pause`.

## 0.8.35

- **A session-start sync that cannot fetch keeps the cached context windows.** With
  `PI_OFFLINE` set, or when the `/codex/models` request failed, the sync re-registered the
  codex aliases with pi's base 272k windows, overriding the cached ones the load had
  registered; a host that honours re-registration (the pi TUI) then showed 272k. The sync now
  falls back to the cached catalog of the same ChatGPT account.

## 0.8.34

- **Codex models get the account's full context window, including gpt-6.1-sol.** The
  `/codex/models` catalog request claimed Codex CLI 0.154.0, and the backend hides newer
  models from older clients: gpt-6.1-sol needs 0.160 and gpt-6-sol / gpt-6-luna need 0.158,
  so they kept pi's base 272k instead of the account's 872k (reported 2026-10-13). The claim
  is now the highest of a pin at the current release (0.162.1), `CODEX_CLIENT_VERSION_MIN`, and
  a local `codex --version`, the same floor rule the Claude version uses (`cli-version.ts`).

- **The windows are right when the extension loads, not only after a session starts.** The
  catalog used to be applied by the session-start sync, which re-registers the providers; a
  host that freezes providers after load (PI WEB's session daemon) ignores that, so every
  codex model stayed at 272k there. The catalog is now cached per account and the aliases
  register with it at load, as the Anthropic aliases do with their catalogue; an account with
  no cached catalog is fetched once at load, for at most 3 s. A load never refreshes a token:
  that would rotate the shared refresh token outside the background sweep's lock, and before
  the sweep has run; an account whose token is about to expire is left to the session-start
  sync.

- `test/wiring.test.ts` clears an inherited `PI_CODING_AGENT_DIR`, which won over its
  temporary `HOME` and handed it the real account store.

## 0.8.32

- **The codex / github-copilot account bridge is part of this package now.** `codex` and
  `codex-<account>` providers used to come from a separate, unversioned extension in
  `~/.pi/agent/extensions/codex-accounts` (written 2026-09-30), kept in step with this
  package's store by hand and delivered by nothing. The three modules moved in as
  `codex-shared.ts`, `codex-catalog.ts` and `codex-aliases.ts`, wired from `index.ts`, with
  the regression moved to `test/docker/`. Same provider ids, same behaviour, one plugin.

- **A codex login now reaches /model without a /reload.** The bridge built its alias list
  only at `session_start` (and on its own command), so a login that landed while a session
  was running — the normal case, since `/accounts` usually runs in another session and the
  refresh sweep rewrites the same file — was invisible to that session: `/model` kept
  showing nothing (reported 2026-10-13, "logged in codex, no models in the list"). The
  store is watched now (directory watch, 200 ms debounce, 2 s poll belt, codex-slice
  fingerprint) and re-synced on a real change; removal and an active-account switch are
  followed too. Regression: `test/docker/run.sh`, four scenarios in a container, red with
  the watch disabled and green with it.

## 0.8.31

- **A block that hits every account now gets one more pass before the turn ends.**
  The gateway's client-fingerprint block tracks the request, not the credential: a
  live capture shows it hitting *both* pool accounts inside one request (the pool
  failed over personal to work, then the error named "work"), after which the pool
  reported and the turn ended - while a plain resend right after succeeded. After a
  full pass in which every account failed with a stream error and nothing had
  streamed, the pool walks its accounts once more, bounded at two passes. The
  exhausted breakdown still names each account once and now says how many passes it
  made, and a retry is logged as `pool.retry_pass`.

- The non-eligible path logs `pool.rejected` (status, classifier reason, whether
  anything had streamed, pool size). It logged nothing before, so "the pool refused
  to fail over" and "the pool never ran" were indistinguishable in the log.

- The diagnostic log line per provider response is now one line, not two. The pair
  was two module instances - a session daemon loads one per session, and each one
  patches the same global fetch (the two runtime ids in one pid gave it away, and
  `Symbol.for` did not share across the realms jiti evaluates them in) - so the
  guard lives on a global string key.

- `response.ok` became `response.status` in the debug log: only the status is known
  when the headers arrive, and a 2xx can still fail on the body.

## 0.8.27

- **Every Anthropic request was in the diagnostic log twice.** Two fetch wrappers
  can see the same request - the global guard and the one attached to a prepared
  request - and each logged its own line, one with `ms` and one without, so the
  log read as twice the traffic and the pair was easy to misread as two attempts.
  Logging is now keyed on the response itself: the first wrapper to see it logs
  it, the second stays quiet, and both carry `ms` so the surviving line is the
  same either way.

- The debug event for an arriving response is called `response.status`, not
  `response.ok`. Only the status is known when the headers arrive, and a 2xx can
  still fail on the body - which is exactly how the gateway delivers its
  client-fingerprint block, so "ok" was naming a state the extension had not seen
  yet. The stream outcome is logged where it happens, as `pool.failover` with a
  reason.

## 0.8.26

- **A blocked request now fails over instead of repeating the block.** The
  Anthropic gateway delivers its client-fingerprint refusal - "This request was
  blocked as it seems to violate Anthropic's Terms of Service restrictions on
  reverse engineering or duplicating model outputs" - as an `event: error`
  *inside a 200 response*. Every response that day logged `200`, so the pool's
  status check found nothing to fail over on: it reported the error verbatim and
  left the rotation on the blocked account, which is why "send a message to try
  again" hit the same account and the same block every time. The observed rate
  that day was 5 blocks in 68 requests, so a single automatic retry would usually
  have succeeded, and the second pool account was never tried at all.

  Eligibility is now a named classifier instead of a status-set membership:
  `no-status` (a timeout, or a stream that threw), `transient-status` (the old
  set), and `stream-error` (a request that resolved with a 2xx and whose stream
  then failed). Getting `stream-error` to fire needed a second fix: pi-ai pushes
  the synthetic `start` event as soon as the response *headers* arrive, before the
  body can still fail, so "nothing was streamed yet" was answering yes on a
  request that had streamed nothing but the headers. That `start` is now held
  until the attempt produces its first real event, which also means a retry looks
  like one answer to the caller instead of a start followed by a second start. A
  failure *after* real content still does not replay. The failover notice says
  `answered 200 then failed on the stream` rather than the misread `failed (200)`,
  and the pool log records which reason fired.

## 0.8.25

- **The claimed version and the user-agent can no longer disagree.** The module
  has always required them to match; `ANTHROPIC_USER_AGENT` was the one way to
  break that, because it replaced the user-agent verbatim while `cc_version`
  kept coming from the floors. The version the user-agent names now *is*
  cc_version, and a user-agent that names no `claude-cli/<version>` leaves the
  floors in charge. The version shape has one definition instead of two copies,
  so the local `claude --version` probe and the validator cannot drift apart.

- The billing test now pins what it previously took on faith: the user-agent and
  `cc_version` must name the same version, the header format has a literal
  expectation that does not depend on this machine's `claude`, the floor policy
  is asserted pure, and the pin is checked against the 2.1.280 model minimum the
  incident came from. Six mutations (each of the above, plus the idempotency
  guard and the malformed-floor filter) were confirmed to turn it red.

- **The claimed Claude Code version is the highest of three floors, and nothing
  can lower it.** The pin, `ANTHROPIC_CLI_VERSION_MIN`, and a locally installed
  `claude --version` are all floors; the highest wins, and a malformed env value
  is dropped instead of sent. `ANTHROPIC_CLI_VERSION` becomes
  `ANTHROPIC_CLI_VERSION_MIN`, narrowing its meaning from an override to a
  floor: the old var was returned as-is (so a value below the pin or a local
  `claude` won), while the new one only ever raises the claim - the old name
  did not say that. The pin moves too, to the latest published release:
  claude-opus-5-5
  answers any claim under 2.1.280 with `claude_code_version_too_old`, and the
  previous 2.1.251 was under it - only a machine with its own newer `claude`
  kept that model reachable. The billing test asserted the old literal, so it
  failed on exactly those machines.

- A request you stop ends as stopped again. The pool re-reported an abort as
  the serving account's error, with the account attached, so a Stop read as a
  provider failure (PI WEB: "The model provider returned an error") and the
  text already streamed was dropped from the saved reply. A Stop that came
  after a failover reported the earlier account's error instead. Both now end
  as pi's own "aborted".
- The abort diagnostics no longer log every abort in the process. In a PI WEB
  session daemon that was over a thousand stack-carrying lines a minute, written
  synchronously on the loop that serves every session (98% of the log, which
  then rotated every few minutes). Each abort now only remembers its caller,
  and the caller is logged when a request finds its signal already aborted
  (`abortedBy` on `diag.rt_prepare_entered` and its siblings).
- Replies stream again. The diagnostic response log read every provider reply to
  its end before handing it back, so no provider streamed in any pi that loads
  this extension: the whole reply arrived in one burst when it was finished. The
  log now reads a copy alongside the stream.
- The provider round trip during a token refresh no longer happens under the
  account-store file lock. Holding the file across an HTTP exchange starved
  every other pi process for as long as the exchange took, and those processes
  reported "Lock file is already being held" as an auth failure; the lock is
  now held only for the write, and a write that cannot take it costs a record
  rather than the turn.
- A concurrent rotation no longer fails turns with "Lock file is already being
  held": callers share one in-flight refresh per account, and a store write
  refused because another writer holds the lock answers with the credential
  that writer stored instead of reporting an auth failure.

- Correct the native Anthropic credential warning: run `/logout` and select Anthropic.

## 0.8.2

- Update Pi dependencies to 0.85.1 and `@narumitw/pi-accounts` to 0.52.0.
- Ensure native Anthropic OAuth requests receive the final Claude Code user-agent.
- Move implementation to `src/` and runnable checks to `test/`.

## 0.8.1

Fixes a stale native login taking the whole provider down, pool included.

- **The native-override pool no longer advertises OAuth auth.** pi resolves a
  provider's credential *before* it calls `stream`, and `resolveProviderAuth`
  prefers a stored credential: `if (stored.type === "oauth" &&
  provider.auth.oauth) return resolveStoredOAuth(...)`. pi-accounts normally
  shadows that with a runtime api key, but only once its session hooks have
  run. In the window before that, a stale `/login anthropic` credential is
  what pi tries — and a dead one failed every request with
  `invalid_grant: Refresh token not found or invalid` while three healthy
  pooled accounts sat unused, because resolution failed before streaming.
  Inheriting `auth.oauth` from the native provider is what made that path
  reachable; the pool resolves and refreshes its own accounts per request and
  never needed it. `/login anthropic` moves to `/accounts`.
- **A stored native credential is now called out at session start**, with
  instructions to remove it through `/logout`, because a credential pi cannot
  use still makes resolution report "not configured" in that same window.
  Nothing is deleted automatically — credentials are the user's.
- Regression test: the native-override pool's auth must expose `apiKey` and
  must not expose `oauth`.

## 0.7.0

Replaces the pool's cooldown policy with plain rotation.

- **No more cooldowns, backoff or `retry-after` bookkeeping.** A pool now uses
  one account at a time: whichever account last worked keeps serving, and an
  error rotates to the next account in the pool. Nothing is scheduled and
  nothing expires, so an account is never "parked" for minutes at a time.
- Within a single request every account is still tried before the request
  fails, so a failure means the whole pool failed.
- A 401/403 still marks that account's credential for refresh (credential
  health, not rotation policy), so it heals itself by the time the rotation
  reaches it again.
- The status footer drops the `· cooling: …` note; `/pools` drops its cooling
  column. New debug event `pool.cursor` records where the rotation moved.
- Removed: `recordPoolFailure`, `clearPoolFailure`, `coolingAccountNames`,
  `parseRetryAfterMs`.

## 0.6.2

Keeps the status footer meaningful on a pool model.

- **The footer no longer goes blank when a pool model is selected.** A pool
  picks its account per request, so before the first request of a session
  there was no "current" account and the whole status line (pool, account,
  subscription billing, cooling accounts) disappeared. It now falls back to
  the account the pool would try next, honoring cooldowns.
- **Last-used account is tracked per pool.** `lastPoolAccount(poolName)`
  keeps two pools in one process from reporting each other's account in the
  footer and in cooldown bookkeeping.

## 0.6.1

Fixes a user-agent mismatch on every Anthropic OAuth request.

- **The full Claude Code UA never reached the wire.** The provider-level
  `headers` registration (billing.ts / aliases.ts) does not participate in
  pi's request header assembly — pi builds request headers from model-level
  definitions and caller options only, and pi-ai merges its own bare
  `claude-cli/2.1.75` UA inside the SDK client afterwards. So every OAuth
  request actually went out with the bare UA, which does not match the
  billing header's `cc_version=2.1.217.*`. (Tool-name aliasing, the billing
  header injection, and plan billing itself were unaffected — Anthropic does
  not currently reject the mismatch.)
- **Fixed at the only point where the final headers exist**: the request-time
  fetch wrapper (pool.ts `captureFetch` and the alias stream delegates), which
  runs after the SDK's full header merge and is scoped to exactly the OAuth
  requests this extension authenticates. The override rewrites only UAs
  pi-ai's OAuth client itself produced (`claude-cli/*`), so API-key, Copilot
  and Codex requests pass through untouched, and it is idempotent. The
  `before_provider_headers` event was considered and rejected: it fires
  before pi-ai's merge (no UA yet) and carries no provider id.
- **Verified end-to-end**: requests now carry
  `claude-cli/2.1.217 (external, sdk-cli)` on the wire (logged as
  `request.user_agent` at debug level), matching the billing header.

## 0.6.0

Adds user-defined aggregate account pools with automatic failover.

- **Aggregate pools (`/pool-create`).** Name a provider, pick the accounts it
  may use ("every current account" or a specific ordered list), and requests
  through `<pool>/<model>` try them in order — failing over automatically on
  429/401/403/408/5xx before any content was streamed. The pool appears in
  `/model` under the name you chose; nothing is registered until you create
  one, so the default behavior is unchanged. A pool literally named
  `anthropic` overrides the native provider instead — that is the one reserved
  name, and choosing it is explicit.
- **Per-account cooldowns.** A rate-limited account cools down (honoring the
  server's `retry-after`, doubling per repeat, capped at 15 minutes); auth
  failures cool down briefly and mark the credential for refresh (the existing
  401 machinery). The footer shows which accounts are cooling.
- **Safe retries.** An attempt that failed before any content was streamed is
  retried on the next account; an error after content started is forwarded
  as-is, because retrying then could duplicate or diverge partial output.
- **Failover notifications.** Mid-stream failovers are queued (the pool runs
  where no UI context exists) and shown on the next provider response.
- **Management commands.** `/pools` lists pools and their status;
  `/pool-add`, `/pool-remove` (freezes an "all" pool into the explicit
  remainder), `/pool-delete` manage them interactively. Definitions persist
  in `~/.pi/agent/pi-multi-account-pools.json` and re-register on session
  start.
- **New env vars.** `PI_MULTI_ACCOUNT_FAILOVER=0` disables pool registration
  entirely; `PI_MULTI_ACCOUNT_POOLS_FILE` moves the definitions file.

## 0.5.2

Keeps the Claude Code request fingerprint current with Anthropic's server-side
checks, following the actively maintained proxy projects (griffinmartin/
opencode-claude-auth, ex-machina-co/opencode-anthropic-auth).

- **Bump the Claude Code client version used in the user-agent and billing
  header from `2.1.160` to `2.1.217`.** A stale version string is one of the
  client-fingerprint signals behind Anthropic's `reverse engineering or
  duplicating model outputs` blocks (see opencode-claude-auth #188 and
  opencode-anthropic-auth #80, Apr 2026, and the recurring enforcement since).
  The signing algorithm itself (billing salt, `cch`, version suffix, identity
  block) already matches the current-generation proxy implementations, so no
  other request-shape change was needed. `ANTHROPIC_CLI_VERSION` still
  overrides the version at runtime.
## 0.5.1

Fixes what the 0.5.0 log immediately exposed about itself.

- **A repeating failure is logged once, not once per attempt.** The failure was
  recorded both inside the store lock and again by the sweep that called it, so
  every failed refresh produced two identical lines.

- **Refresh backoff.** A dead refresh token (`invalid_grant`) was retried every
  60 seconds forever, because the account never stops being expired. Retries now
  back off — a minute doubling to fifteen for failures that might be transient,
  six hours for one that only a re-login can fix — and a stored credential that
  changed (someone re-logged in, here or elsewhere) is retried immediately.

- **No `/account-log` command.** The log is a file; reading it is `tail`'s job.
  The account probe went with it.

## 0.5.0

Makes credential failures diagnosable, and stops a rejected token from failing
every request until something happens to rotate it.

- **Refresh on rejection, not only on expiry.** A revoked Anthropic token dies
  *before* its stored `expires` timestamp — that is what happens when a second
  installation refreshes the same rotating credential — so the expiry-driven
  sweep had no reason to touch it and every request kept failing with the same
  401. A 401 now marks the account, and the next sweep refreshes it regardless
  of the stored expiry: the account either heals before the next turn or reports
  an honest "needs re-login". The active account is still protected while a run
  is in flight, so the fix cannot break an outstanding request.

- **Foreign writes to the account store are detected and reported.**
  `pi-accounts.json` is global mutable state with several writers: other
  sessions, containers sharing the home directory, and host applications (pi web
  among them) that switch accounts by rewriting the file. A session whose model
  is plain `anthropic/...` follows whichever account is active *at request time*,
  so a foreign write silently changes which account it bills to. Changes this
  process did not make are now logged as `origin=foreign` and surfaced in the
  session as a warning.

- **Debug log** at `~/.pi/agent/pi-multi-account.log` (JSONL): which account each
  session and each aliased request resolved, every refresh with before/after
  token fingerprints, provider rejections with request ids, and account-store
  changes. Tokens are never written — only 8-character SHA-256 fingerprints,
  which are enough to see that a token rotated, or that two installations hold
  the same one. `PI_MULTI_ACCOUNT_LOG=debug` adds per-request lines,
  `PI_MULTI_ACCOUNT_LOG=0` disables it, `PI_MULTI_ACCOUNT_LOG_FILE` moves it.

  (0.5.0 also added an `/account-log` command; 0.5.1 removed it again.)

## 0.4.9

- Add `PI_MULTI_ACCOUNT_BACKGROUND_REFRESH=0`, which makes an installation a
  passive reader of the credential file: it still uses the stored accounts, and
  pi-accounts still refreshes on demand when a token is actually needed, but it
  never runs the unprompted sweep.

  Anthropic rotates refresh tokens, so a refresh mints a new one and invalidates
  the previous one. Two installations sharing a credential file — a host install
  and a container handed a copy of it for testing — rotate each other's tokens
  away, which the API reports as `"OAuth access token has been revoked."` rather
  than as an expiry. Setting the variable on the secondary installation keeps
  the primary one the sole owner of rotation.

  The guard sits inside the refresh loop rather than at its call sites, so it
  also covers the account menu and the import commands.

## 0.4.9

Internal restructure only — no behavior change.

- Split the 1.6k-line `index.ts` into focused modules: `adapters.ts`, `refresh.ts`,
  `aliases.ts`, `accounts-menu.ts`, `subscription-import.ts`, `session-state.ts`,
  `names.ts`, `errors.ts`. `index.ts` is now wiring only (~200 lines), and
  `registerBillingLayer()` moved next to the billing code it configures.
- Remove duplicated logic and dead code: the alias-specific `refreshCredential()`
  duplicated `refreshStoredCredential()` (now one `refreshAccountCredential()`
  used by the sweep, the alias auth path, and the runtime sync), the unused
  `anthropicProvider` local is gone, provider adapters are built once per process
  instead of per session, and `sanitizeRefreshError()` no longer re-wraps an
  already sanitized error.
- The refresh-failure map is private to `refresh.ts` behind
  `accountsNeedingRelogin()`, and the in-flight run counter behind
  `markRunStarted()` / `markRunFinished()`.
- Checked with `tsc --noEmit --noUnusedLocals --noUnusedParameters`.

## 0.4.8

Aliases are now first-class, and account naming is user-owned.

- **Keep `anthropic-<account>` selected.** 0.4.3 – 0.4.7 treated the alias as a shortcut and immediately normalized the session back to `anthropic/<model>`, so `/model` and the footer lost track of which account was in use. The alias now stays selected for the whole session; `/model`, `--model`, model cycling, and a persisted `defaultProvider` alias all keep the account visible, e.g. `(anthropic-work) claude-opus-5`.
- **Fix subscription billing for alias requests.** Aliases used to resolve to a pre-built `Authorization: Bearer` header, leaving the request api key empty. pi's Anthropic adapter decides between Claude Code / OAuth mode and plain API-key mode by *inspecting the key* (`sk-ant-oat...`), so the header-only form silently took the API-key path: no Claude Code identity block, no `claude-code-20250219` / `oauth-2025-04-20` betas, no Claude Code tool names, and therefore no billing-header injection — alias traffic was billed as pay-as-you-go extra usage. Aliases now hand pi the raw access token, so they behave exactly like native `anthropic/...`.
- **Ask for the account alias on first-run import** instead of inventing `cc-max` / `cc-pro`. Interactive sessions confirm the detected Claude Code accounts and prompt for one name each (blank keeps the generated name); non-TTY runs are unchanged, and `PI_MULTI_ACCOUNT_AUTO_IMPORT_NAMES=work,personal` names them without any prompt. `/sub-import` with no arguments now prompts as well.
- **Add `/accounts` → Rename account**, so an already-imported `cc-max` can become `work`. The alias provider and a session pinned to the old alias both follow the new name.
- Footer status reports the account the session actually authenticates as (`anthropic-work · subscription billing`), instead of always reporting the stored active account.
- A persisted `defaultProvider: "anthropic-<name>"` is preserved and only rewritten to `anthropic` when that account is gone.
- Add a runnable naming check: `npx jiti ./import-names.test.ts`.

## 0.4.7

- Stop writing recurring background-refresh failures to the transcript; retain a deduplicated in-memory failure state instead
- Surface a compact native footer summary such as `2 accounts need re-login`
- Fix the missing refresh-failure bookkeeping helpers introduced during the 0.4.6 UI cleanup

## 0.4.6

- Keep `anthropic-<account>` aliases visible in `/model` even when that account's refresh token is stale by adding a side-effect-free availability check that only verifies the stored account exists
- Defer the actual refresh attempt to model use, where the shorter 0.4.5 sanitized re-login guidance is shown if the token is invalid

## 0.4.5

- Sanitize Anthropic OAuth refresh failures before rethrowing them through pi's provider auth path, so `/model` availability checks and alias token resolution no longer surface the upstream full stack trace in normal invalid-refresh-token cases
- Keep the actionable error short, e.g. `invalid_grant (refresh token not found or invalid). Re-login this account in /accounts.`

## 0.4.4

Fixes a regression introduced by the 0.4.2 background refresh.

- Leave the **active** account alone while a run is in flight. Anthropic rotates
  OAuth tokens: a refresh mints a new access token and invalidates the previous
  one, which the API reports as `"OAuth access token has been revoked."` rather
  than as an expiry. A long agentic turn resolves its credential once, at
  `before_agent_start`, so the background sweep rotating that same account
  pulled the token out from under an in-flight request and failed the run
  mid-flight. Idle accounts are still swept, which was the point of the feature.
- Refresh once per process instead of once per session. pi loads the extension
  per session, so N sessions previously meant N sweeps of one credential file
  and N chances to rotate a token another session was about to use.
- Refresh immediately after `agent_end`, when no request is outstanding, so a
  long idle stretch does not begin with a nearly expired token.

## 0.4.3

- Treat `anthropic-<account>` as a selection alias rather than the canonical persisted provider when possible: selecting one switches the active Anthropic account and normalizes the session model back to `anthropic/<model>`
- Normalize a persisted `defaultProvider` alias in `~/.pi/agent/settings.json` back to `anthropic` during extension startup while keeping the targeted account active
- Preserve the 0.4.2 re-login and background refresh behavior

## 0.4.2

- Fix Anthropic OAuth refresh handling on Node 24 by always supplying a concrete `AbortSignal`
- Add background refresh for all stored multi-account OAuth credentials before expiry
- Add explicit `/accounts` re-login support for existing accounts instead of requiring a manual same-name replace flow
- Sync the active runtime immediately after account changes so account switches take effect without waiting for another turn
- Keep PI WEB alias compatibility from 0.4.1, including bootstrap registration of `anthropic-<name>` providers and OAuth bearer auth for aliases

## 0.4.1

- Fix `anthropic-<name>` aliases in PI WEB by registering them during extension bootstrap, so sessiond captures them in the frozen provider baseline
- Fix Anthropic account aliases to authenticate with OAuth bearer headers instead of `x-api-key`, resolving `401 invalid x-api-key` failures in aliased models
- Keep alias models visible in `/model` for both terminal pi and PI WEB multi-session flows

## 0.4.0

- Re-published the repository with English-only documentation and metadata
- Keeps the installable Pi Package structure for `pi install git:...`
- Includes multi-account switching via `@narumitw/pi-accounts`
- Includes Claude Code-style subscription billing for Anthropic OAuth
- Includes subscription account import from Claude Code credentials
- Includes `anthropic-<name>` model aliases
- Cleans stale aliases on reload
- Auto-heals a missing active Anthropic account after deleting the active entry

## 0.3.0

- First GitHub-packaged release
- Supports `pi install git:...`
- Bundles multi-account switching via `@narumitw/pi-accounts`
- Adds Claude Code style subscription billing bridge for Anthropic OAuth
- Adds subscription account import from Claude Code credentials
- Adds `anthropic-<name>` model aliases
- Cleans stale aliases on reload
- Auto-heals missing active Anthropic account after deleting the active entry
## 0.8.3

- Resolve the wire client version dynamically: ANTHROPIC_CLI_VERSION env override, then a locally installed `claude --version`, then the pinned fallback (now 2.1.251). The gateway enforces a per-model minimum client version and rejected fable-5-1 from 2.1.217 with claude_code_version_too_old.
## 0.8.4

- Attribute pool errors: an exhausted pool now surfaces which accounts were tried and each one's status/detail (e.g. 'pool "team" tried 2 account(s): "personal" → 503; "work" → 503'), and a non-failover error names the account that produced it. The bare provider message alone could not answer which account, why.
## 0.8.5

- Fix pools being silently bypassed under pi-web 1.202609.18: the new provider composer only routes a model to an extension's stream when `model.api === extension.api`, and the registration carried no top-level `api` (the built-in provider object has none). Every request took the built-in stream instead — no failover, no rotation, no pool logs, and under pi-web the turn hung until the client aborted it. Both the native-override pool and alias registrations now declare `api: "anthropic-messages"`.
## 0.8.6

- Register pools via string-form registerProvider. pi-web 1.202609.18 resolves the composer's extension layer only from config-form registrations; the object form landed in a map the extension stream gate never reads, so every request bypassed the pool (no failover, no rotation, no pool logs) and hung until the client aborted the turn.
## 0.8.6

- Dual-form pool registration: pi-web 1.202609.18's composer uses object-form registrations as its composition base and only routes through them when a string-form registration marks the provider id as extension-composed. Registering both forms restores the pool under the new composer while keeping the legacy CLI path unchanged.
## 0.8.7

- Abort forensics: wraps global fetch and AbortController.abort so that when an Anthropic request dies with an undici AbortError ("This operation was aborted"), the log records the request's initiator stack, the aborter's call stack, and the abort reason. Pure instrumentation; no behavior change.
## 0.8.8

- Fetch-start diagnostics: every Anthropic request logs its initiation (with initiator stack), and aborts now record the native signal reason (TimeoutError vs client abort), so a silent turn failure identifies both the request and what killed it.
## 0.8.9

- Roll back the v0.8.5/0.8.6 registration experiments (string-form + dual-form): they chased the wrong layer. The real failure was pi-web-side - a session accumulating multiple runtimes that each send the turn's request, the losers aborted as 'This operation was aborted'. Keeps v0.8.4's error attribution and the v0.8.7/0.8.8 abort forensics.
## 0.8.10

- diag.pool_stream_entered: logs at the pool stream entry (pool, kind, model), making 'did the composer route the turn to the pool' a binary, loggable fact.
