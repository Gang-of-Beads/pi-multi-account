# pi-multi-account

A shared multi-account model runtime, a [pi](https://pi.dev) extension, and an optional subscription API gateway. Pure extension use needs no HTTP server or extra agent session.

See the [gateway and v1 architecture guide](docs/gateway.md) for standalone operation, routing, protocol compatibility and security limits.

- Manage Anthropic, ChatGPT Codex, xAI/Grok and GitHub Copilot accounts with `/accounts`.
- Discover new models from account-specific vendor catalogs; enrich metadata from models.dev and retain an offline cache.
- Share route scheduling and pre-output failover between Pi's `pma/<route>` models and the optional HTTP gateway.
- Import existing Claude Code sign-ins and expose pinned `anthropic-<name>` providers in `/model`.
- Send Claude Code-style billing metadata for Anthropic OAuth (`sk-ant-oat...`) requests.
- Shape the request body so Anthropic's payload classifier stops answering with `You're out of extra usage` or the `reasoning_extraction` refusal. See [Request shaping](#request-shaping).
- Create aggregate pools that fail over to another Anthropic account on 401/402/403/408/429/5xx errors, or on a plan or balance that is used up, before output starts.

## Accounts page in PI WEB

`/accounts` works in a terminal, and the same store is a **Go to** page in PI WEB while this package is installed there. From top to bottom:

- **The first line** says whether the next request can be answered, and whether it costs extra: an account on paid extra usage, or an API key that stands behind a subscription in the pool's order. With nothing wrong it says that.
- **How requests are served** — one row per [pool](#pools-and-failover) and route, with the accounts in the order the next request tries them and their state (`work (extra) → personal (low)`). A pool goes on with the account that answered last, also when one before it can answer again; its opened row says so, and **Start with …** sends it back to its first one. Opened, a pool's order can be changed: drag an account, move it with the arrow keys, or press **Move up**. A pool that holds every account follows the active one, and offers **Try first** instead. Fallback chains have a page of their own.
- **Spend** — the last 24 hours' tokens, turns and cost. Opened, it charts them per hour (or per day over 7 days) by account, model or provider. Every answered turn in a pi session is logged with the account that served it (`pi-multi-account-activity.jsonl`); gateway requests come from the gateway's own log.
- **Accounts per provider** — each stored account with its place in the order, its remaining allowance and its state; an account on a spent window says whether paid extra usage still serves it. Opening a row shows a bar per quota window, the remaining share over the last 7 days, its own hourly use, and **Sign in again** / **Remove** (removal asks first). Providers with nothing set up are named in one line.

OpenAI has no allowance this package may read for an OpenAI account ([openai/codex#54219](https://github.com/openai/codex/issues/54219)), so its row shows the account's own use and links to OpenAI's usage page.

The allowance is sampled every 15 minutes while PI WEB runs (`pi-multi-account-quota.jsonl`), so the 7-day line has points with the page closed. Reading it renews a lapsed token first, so an idle machine shows its allowance rather than a false "needs sign-in"; a renewal that fails is reported as such. Changes made elsewhere — `/accounts`, another device — appear on an open page within a couple of seconds; nothing here needs a restart.

**Add account** and **Sign in again** run on the page for the providers that allow it; the others are named there with a pointer to `/accounts` in a session.

## Compatibility

- v1 uses Pi `1.5.0` or newer provider/registry APIs; keep v0.8.x if you need an older Pi
- Runs directly as TypeScript through pi's `jiti` loader
- Claude Code credentials are discovered from macOS Keychain or `~/.claude/.credentials.json`

## Install

Install as a pi package so pi can manage updates:

```bash
pi install npm:@gang-of-beads/pi-multi-account
```

Choose one source for this fork. If switching from a Git or local installation, remove its existing package declaration before installing the npm distribution; do not load both copies. No account or credential migration is performed.

Restart pi or run `/reload`.

Pi-owned account, pool, settings and log paths follow `PI_CODING_AGENT_DIR` (or Pi's default agent directory). Explicit `PI_MULTI_ACCOUNT_POOLS_FILE` and `PI_MULTI_ACCOUNT_LOG_FILE` overrides still take precedence. Claude Code credentials remain in Claude Code's own locations.

> Remove any separately installed `@narumitw/pi-accounts` package first, otherwise its commands and provider logic load twice:
>
> ```bash
> pi remove npm:@narumitw/pi-accounts
> ```

## Quick start

1. Run `/sub-accounts` to see detected Claude Code accounts.
2. Run `/sub-import` and choose aliases, or pass names: `/sub-import personal work`.
3. Use `/accounts` to manage accounts and choose the native active account.
4. In `/model`, choose either `anthropic/<model>` (active account) or `anthropic-<name>/<model>` (pinned account).

The footer shows the selected account and `subscription billing` when applicable.

## API key profiles

An API key is an account too: Anthropic bills keys apart from a subscription, and both can be present at once. Add one
in `/accounts` → *Add API key profile* (it becomes active), or without the UI:

```bash
printf '%s' "$ANTHROPIC_API_KEY" | pi-multi-account account add-key personal-api
pi-multi-account account list            # kinds and key fingerprints, never the key
```

It then behaves like every other account: `anthropic-personal-api/<model>` in `/model`, a member of a pool, an account
on a route. Nothing rotates a key, so the refresh sweep leaves it alone; the built-in model list stands in for its
catalogue, and a 401 means "paste a new key" rather than "wait for a refresh".

## Pools and failover

Create a pool with an ordered account list:

```text
/pool-create team personal work
```

Then select `team/<model>` in `/model`. The pool tries one account at a time and retries the same request with the next account only before any content has streamed. An attempt is worth another account when it never answered (a timeout, a stream that threw), when it answered with a retryable status (401/402/403/408/429, 5xx), when the answer says the plan or the balance is used up whatever its status, or when it answered `200` and the stream then failed — the shape the Anthropic gateway uses for its client-fingerprint block. It has no cooldown or retry-after scheduler; a failed account is simply no longer the next starting point.

The one pace control is for the case where nothing works anywhere: after three consecutive requests in which every account failed, the next request waits before its first attempt, doubling from 1 s to a 30 s ceiling. A request that streams anything clears the streak, and a request more than a minute after the last failure does not count as part of one — coming back to a session later never makes you wait. The pool's error says so when it fires, and logs `pool.stall_pause`.

```bash
PI_MULTI_ACCOUNT_LOG=debug; tail -f ~/.pi/agent/pi-multi-account.log | grep stall
```

A pool named `anthropic` deliberately replaces the native Anthropic provider, so `anthropic/<model>` also fails over. All pools are stored in `~/.pi/agent/pi-multi-account-pools.json` and are restored at session start. A session on a pool that is deleted goes on with the first account the pool named, and says so.

When a turn fails on an account and you switch to another one, the session asks whether to try that turn again there.

## Commands

| Command | Purpose |
| --- | --- |
| `/accounts` | Add, switch, rename, re-login, replace, or remove named accounts (anthropic, codex, xai, copilot), including API key profiles; add one to a pool |
| `/sub-accounts` | List Claude Code accounts available for import |
| `/sub-import [name...]` | Import detected accounts; names accept `A-Za-z0-9._-` (max 64 chars) |
| `/anthropic-account-providers` | Re-sync `anthropic-<name>` entries in `/model` |
| `pi-multi-account provider add\|list\|remove` | Define a relay or self-hosted provider as data (CLI, not a slash command) |
| `/pools` | List legacy Anthropic aggregate pools |
| `/chain list\|new\|add\|model\|remove\|delete` | Edit fallback chains; the Fallback chains page drags the same order |
| `/pma-models` | Refresh live subscription model catalogs |
| `pi-multi-account usage [provider] [account]` | Remaining allowance of subscription accounts; `--json` for data, also `GET /v1/usage` with an admin key |
| `/routes [add <id> <provider/model>...]` | List or create shared cross-provider routes |
| `/gateway start [port]`, `stop`, `status`, `key` | Explicitly manage an optional HTTP listener and caller keys |
| `/codex-fast [on\|off\|status]` | Priority service for this session. `/fast` remains an alias. |
| `/codex-persistent [on\|off\|status]` | [Persistent mode](#codex-persistent-mode), enabled only after validating the selected OpenAI or Codex Responses connection |
| `/pool-create [name] [accounts...]` | Create a pool; omitted accounts can be chosen interactively |
| `/pool-add`, `/pool-remove`, `/pool-delete` | Change or delete a pool |

Imported credentials are read-only: this package never writes into Claude Code's own credential storage.

## Subscriptions as an API

The optional gateway serves Messages, Chat Completions and Responses using the same core as the extension. `/gateway start` starts a session-owned loopback listener; `pi-multi-account serve` runs independently. Neither starts an agent loop or executes client tools. Caller keys are mandatory, hashed at rest and can be scoped to routes/models.

Independently means an independent **process** (`node bin/pi-multi-account.mjs serve`), not an independent install: it carries the Pi client libraries itself (`@earendil-works/pi-ai`, and the agent directory holding `auth.json` and the account store), and it still does not start Pi, its session daemon or an agent session. Nothing in it speaks the extension API, so extension-only providers of *other* packages do not exist there.

Use `/routes add daily codex/gpt-6.2-sol xai/grok-4.7`, then select `pma/daily` in Pi or send `"model":"daily"` over HTTP. Advanced routes support ordered, rotating, weighted and observed-usage scheduling, explicit accounts and account groups.

Providers can also be defined as data — a relay, a self-hosted gateway, a vendor nobody wired — with `pi-multi-account provider add` (see [Defined providers](docs/gateway.md#defined-providers)). A target may also name the protocol shape it is served on, `relay/model:openai-responses` or `:anthropic-messages`, and a definition's model may pin its own (`"api"`). The client's shape decides when nothing is pinned; a pinned one wins over it, so the same upstream can be asked the shape that behaves best for it.

Read [the full guide](docs/gateway.md) before sharing subscriptions. Native protocols are preserved where possible; translation has explicit rejection boundaries and is not lossless for every vendor feature. The gateway is not started automatically.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PI_MULTI_ACCOUNT_AUTO_IMPORT` | enabled | Set to `0` to disable first-run import |
| `PI_MULTI_ACCOUNT_AUTO_IMPORT_NAMES` | unset | Comma/space-separated first-run aliases; imports without prompting |
| `PI_MULTI_ACCOUNT_ALIASES` | enabled | Set to `0` to hide named-account alias registrations in Pi |
| `PI_MULTI_ACCOUNT_FAILOVER` | enabled | Set to `0` to disable pools |
| `PI_MULTI_ACCOUNT_SHAPE` | enabled | Set to `0` to stop de-fingerprinting the request body and stripping transcribed reasoning. The billing header and the errored-tool-result fix still apply. See [Request shaping](#request-shaping) |
| `PI_MULTI_ACCOUNT_GROK_CLI_VERSION` | the pinned floor | Raises the Grok CLI version claimed on xAI requests. The proxy refuses older clients with 426; a floor, never a downgrade. The published stable Grok CLI version is also followed |
| `PI_OFFLINE` | off | Set to `1` to stop catalog discovery network traffic; cached and built-in models stay usable |
| `--host`, `--port`, `--agent-dir` | loopback, 8787 | `serve` flags only; `--agent-dir` also moves the key/route/ledger files. See [the gateway guide](docs/gateway.md) |
| `PI_MULTI_ACCOUNT_CODEX_FAST` | off | Set to `1` to send Codex Fast mode (`service_tier: priority`) on every Codex request. `/fast off` still overrides it for the session |
| `PI_MULTI_ACCOUNT_POOLS_FILE` | `~/.pi/agent/pi-multi-account-pools.json` | Pool definitions file |
| `PI_MULTI_ACCOUNT_BACKGROUND_REFRESH` | enabled | Set to `0` on a secondary install sharing the account store |
| `PI_MULTI_ACCOUNT_LOG` | `info` | `debug` enables request diagnostics; `0`/`off` disables logs |
| `PI_MULTI_ACCOUNT_LOG_FILE` | `~/.pi/agent/pi-multi-account.log` | JSONL diagnostics file |
| `ANTHROPIC_CLI_VERSION_MIN` | the highest of the pinned `2.1.353`, a local `claude --version`, and this value | Raises the version claimed in the billing header and the user-agent. It is a floor, never a downgrade: a value below the pin or below a local claude is ignored. The gateway enforces a per-model minimum (`claude_code_version_too_old`), so only a claim at or above it reaches a new model. An exact version comes from `ANTHROPIC_USER_AGENT` instead |
| `CODEX_CLIENT_VERSION_MIN` | the highest of the pinned `0.170.0`, cached npm latest, a local `codex --version`, and this value | Raises the Codex CLI version the ChatGPT `/codex/models` catalog request claims. The catalog hides newer models from older clients, and a model missing from it keeps pi's base window (272k) instead of the account's maximum. A floor, never a downgrade; a value that is not a dotted version such as `0.163.0` is ignored |
| `CLAUDE_CODE_ENTRYPOINT` | `sdk-cli` | User-agent entrypoint override |
| `ANTHROPIC_USER_AGENT` | generated | Complete user-agent override. It is the last word: the `claude-cli/<version>` it names becomes the billing header's `cc_version` too, so the two cannot disagree |

The account store remains `~/.pi/agent/pi-accounts.json`. Full, non-secret model snapshots are kept in `pi-multi-account-catalog.json`; the old Codex window cache remains readable. Bootstrap uses cached/built-in models and bounded discovery with already-live tokens; it does not rotate expiring named tokens. `PI_OFFLINE=1` disables discovery network traffic. Logs use short SHA-256 credential fingerprints, never raw tokens. Inspect them with:

```bash
tail -f ~/.pi/agent/pi-multi-account.log
```

## New models

Model IDs no longer have to wait for a pi-ai or plugin release. Codex and Grok query their account's vendor catalog; vendor metadata takes priority and models.dev fills missing facts. `/pma-models` forces a refresh. Cached catalogs remain available offline, and an older client-version claim cannot hide new Codex models when a newer CLI/npm version is known.

Thinking levels follow the account's `supported_reasoning_levels` on the same refresh. Run `/pma-models` and reopen `/thinking` to see the choices supported by the running pi version in the TUI or PI WEB. The catalog can retain newer names such as `persistent` and `ultra` before pi supports them. Discovery alone does not implement those modes or change what `max` sends.

Anthropic subscription entitlements are less discoverable: only models its endpoint listed are offered, with models.dev enriching their metadata, and a failed discovery keeps the last good or built-in catalogue instead of inventing IDs. Existing entries in `src/models.ts` remain an offline safety net, not the main update mechanism. Unknown prices are unpriced (numeric zero for Pi's required schema), not evidence that a model is free. New wire protocols or compatibility requirements can still require an update. See [model discovery and its limits](docs/gateway.md#model-discovery).

## Grok (xAI subscription)

`/accounts` can log in a SuperGrok / X Premium account (xAI's device-code flow) and it appears as `xai` and `xai-<account>` in `/model`. Two things differ from an API-key setup, both because of the subscription:

- a subscription token is refused by `api.x.ai` ("you need a Grok subscription"), so the aliases talk to the Grok CLI proxy those subscriptions are for — an `XAI_API_KEY` user keeps pi's own provider;
- that proxy refuses a request that names no recent Grok CLI (HTTP 426), so every request carries `x-grok-client-version`. The floor also follows Grok's published stable CLI version; `PI_MULTI_ACCOUNT_GROK_CLI_VERSION` can raise it explicitly.

`PI_MULTI_ACCOUNT_ALIASES=0` hides them with the other aliases; `PI_MULTI_ACCOUNT_XAI_ALIASES=0` hides only these.

## Request shaping

Anthropic's server reads the request *body* to decide what produced it — not the user-agent, headers or TLS. Two payload shapes are answered with a refusal that names neither the model nor the account:

```text
400 invalid_request_error: You're out of extra usage.
   … or …
This request was blocked as it seems to violate Anthropic's Terms of Service
restrictions on reverse engineering or duplicating model outputs.
```

The second one is Anthropic's `reasoning_extraction` category, and it fires when the model's own reasoning reaches it as **plain text**. pi does that on purpose in every summarization transcript, which is why `/compact` is the usual place to see it. Measured on `claude-opus-5-5`, a summarization request carrying `[Assistant thinking]: ` was refused 5 times out of 5; the same request with those segments removed was accepted 5 times out of 5.

So two things are shaped on OAuth requests (`src/anthropic-shape.ts`):

- pi's own prompt prose is de-fingerprinted — its verbose preamble is replaced with a neutral minimum, its `docs` section is dropped, and the tools section's "custom tools" filler paragraph goes. The prompt stays in `system[]`; nothing is relocated into a message. A custom or subagent preamble is left alone.
- `[Assistant thinking]: …` segments are removed from summarization transcripts (`/compact`, turn prefix, branch summary), and the billing header's `cch` is then computed from the text that actually ships.

One rule is not about fingerprints at all, and is not behind the switch: a **failing tool that also returned a picture** is rejected outright with

```text
400 messages.N.content.0.tool_result: all content must be type `text` if `is_error` is true
```

pi-ai encodes a tool result as a content-block array whenever it carries an image, and copies the tool's own error flag, so the two together never pass. The errored result is rewritten to text (the image becomes `(see attached image)`, pi-ai's own wording) — the text block already describes the failure, and Anthropic accepts no non-text block there.

Only requests that already carry the Claude Code identity block are touched, so API-key accounts and GitHub Copilot are unaffected. `PI_MULTI_ACCOUNT_SHAPE=0` turns off the de-fingerprinting and the reasoning strip; the billing header and the errored-tool-result fix still apply.

Shaping is attached in the runtime's `prepareRequest` patch, not only to pi's `before_provider_request` hook. That hook is driven by the agent loop and `/compact` is not part of it — it calls the provider stream directly with its own options — so a summarization request used to reach the wire with neither the billing header nor the strip (measured on pi 1.1.0). `prepareRequest` runs for every provider and every request, including compaction, and unlike a `registerProvider("anthropic", …)` it cannot take the `anthropic` id away from the pool.

A successful `/compact` therefore no longer carries the assistant's reasoning into the summary. That is the deliberate trade: the alternative is a summarization request that is refused outright.

## Codex Persistent mode

Select your existing OpenAI Responses or Codex Responses model and run `/codex-persistent on` while idle. No separate Codex login or credential migration is required. PMA keeps the mode **off** during two short synthetic requests: the model must call the local `pma_current_time` function, then continue with the returned timestamp. Both requests use Persistent wire settings and the selected connection's model registry. No project files or conversation are sent in the check. It can consume tokens; the 60-second client timeout is not a server-side generation or cost limit (ChatGPT connections may omit the requested output-token limit).

Use `/codex-persistent status` to see the latest state, `/codex-persistent on` to retry a failed check, and `/codex-persistent off` to cancel validation or stop applying the mode to subsequent requests. A bare command toggles it. Stop an in-flight task with the normal Stop control. Another model, account or address needs another check; a token the login renews by itself does not. A check cancelled by a new turn cannot enable the mode afterward. Overrides live in memory for the current session only: fork, reload and new sessions start off.

This is experimental, not a new `/thinking` level or a promise that every OpenAI account supports Persistent. Like the [Codex client](https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/protocol/src/openai_models/reasoning_effort.rs), PMA uses `disabled` instead of fixed effort on the wire and supplies time and task guidance. Your normal thinking selection is unchanged. The clock is an ordinary Pi-executed function, not a server-hosted `clock` tool. Failed validation stays off with a retry action; a later backend rejection disables the mode without replaying the task. A successful check establishes the short tool loop on that connection, not entitlement or sustained execution.

Persistent requests can use substantially more tokens. PMA gives each user task a 24-hour budget, refreshed after twelve hours of work, checked before each request and enforced by a timer. These are client-side bounds, not a guarantee of 24-hour server execution. It does not re-prompt after a final answer, run a background scheduler or grant additional permissions. Other tools and Fast mode are preserved.

## Codex Fast mode

Codex has a faster service tier, which OpenAI renamed from Priority processing to **Fast mode** (they are the same thing: the REST API accepts `service_tier: "fast"` and `"priority"`, while the ChatGPT Codex backend accepts only `"priority"` and answers `400 Unsupported service_tier: fast` for the other). Your subscription's own catalog advertises it as `priority`, "1.5x speed, increased usage", and Fast turns spend about 2.5x the subscription usage.

`/codex-fast on` sends it for this session; `PI_MULTI_ACCOUNT_CODEX_FAST=1` sets the default for all sessions. A session's `/codex-fast off` overrides that default only for its own requests. Standalone requests without a matching session ID, such as summaries, use the environment default. Measured here on `gpt-5.6-sol` with thinking off, alternating identical prompts: 10.5s / 12.8s / 10.5s without it and 2.3s / 2.7s / 3.6s with it, and 5.8s against 2.7s for a single pair on the default websocket transport. It applies to the Codex providers only (`openai-codex`, `codex`, `codex-<account>`), so `/fast status` on another model says so and nothing changes.

The extension has to do this because pi loses the field on the way: pi-ai's `openai-codex` adapter reads `options.serviceTier` and writes it to the body, but `buildBaseOptions` rebuilds the options for `streamSimple` — the path the runtime calls — without it, so a tier set on the request options never reaches the wire ([earendil-works/pi#11040](https://github.com/earendil-works/pi/issues/11040), with a fix in [#11042](https://github.com/earendil-works/pi/pull/11042)). Setting it on the payload instead survives both. Until that lands, pi's own cost figure for a Fast turn stays at 1x while the subscription spends 2.5x — the field is also set on the options, so the figure corrects itself the day pi forwards it.

## Troubleshooting

- **`anthropic` is absent from `/model`:** add or select an account in `/accounts`, then `/reload`.
- **`/sub-accounts` finds nothing:** confirm Claude Code is logged in and that Keychain or `~/.claude/.credentials.json` contains credentials.
- **`400 … all content must be type text if is_error is true`:** a failing tool returned an image; see [Request shaping](#request-shaping). This extension normalizes it on OAuth requests only — with a plain API key it is upstream pi-ai and unfixed.
- **Another installation rotates shared tokens:** set `PI_MULTI_ACCOUNT_BACKGROUND_REFRESH=0` on the passive installation.
- **Requests are blocked as "reverse engineering or duplicating model outputs":** retry once; if it persists across accounts, check that shaping is on (`PI_MULTI_ACCOUNT_SHAPE` is unset) and that pi or a tool has not reworded the prompt anchors (see the drift test in `test/anthropic-shape.test.ts`).
- **A pool error says it is waiting N seconds:** all accounts have failed several requests in a row; see [Pools and failover](#pools-and-failover).
- **A row says `invalid_grant` although the account works elsewhere:** that host's refresh token sat unused until Anthropic expired it. Re-login the account there (the stored access token keeps serving until it lapses; the token endpoint is not asked again in the meantime).
- **A pool error says it could not refresh past the token endpoint:** the network, not the accounts. The endpoint was unreachable (`getaddrinfo`, connection reset) or answered `403`/`429`/`5xx`. A stored token that still has life keeps being used through it; `/accounts` only helps once it says `invalid_grant` or `401`. Check the link, then the VPN or proxy.
- **Billing lands on "extra usage" instead of the plan:** the billing header is not reaching the wire. Confirm the account is OAuth (`sk-ant-oat…`) and that the request is `anthropic` or a pool, not a plain API-key provider.

## Security

### What Claude access here actually is

There is no official Anthropic API for subscription usage. This package takes the OAuth token of a Claude Pro/Max sign-in (`sk-ant-oat…`) and sends requests dressed as the Claude Code client: its identity block and beta/user-agent come from pi-ai, the `x-anthropic-billing-header` block is added here, and the prompt and reasoning are shaped to match (see [Request shaping](#request-shaping)). Every layer of that is a guess about Anthropic's classifier, so a change on their side can surface as `You're out of extra usage` or a `reasoning_extraction` refusal on a healthy account. API-key accounts (`sk-ant-api…`) bill normally and need none of it.

Use it only when permitted by Anthropic's terms and your subscription. Pi extensions have full local system permissions; install only code you trust.

## Development

```text
src/   extension implementation and refresh CLI
test/  runnable self-checks
```

```bash
npm install
npx tsc --noEmit
for test in test/*.test.ts; do npx jiti "$test"; done
```
The pi entrypoint is `src/index.ts`; local testing works with:

```bash
pi -e /absolute/path/to/pi-multi-account
```

## Credits

- Multi-account runtime: [`@narumitw/pi-accounts`](https://www.npmjs.com/package/@narumitw/pi-accounts)
- Billing and credential-discovery code adapted from [`pi-claude-auth`](https://github.com/pankajudhas81/pi-claude-auth) (MIT); see [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)
- Request shaping (`src/anthropic-shape.ts`) ported in spirit from [`gotgenes/pi-anthropic-auth`](https://github.com/gotgenes/pi-anthropic-auth) (MIT)
- Shared catalog/provider/gateway architecture informed by [`yetone/magpie`](https://github.com/yetone/magpie) (independently implemented here)
