# Shared runtime and optional API gateway

The v1 runtime has two entrypoints over the same implementation:

- **Pi extension**: account providers and route models are used directly in the TUI or pi-web.
  No HTTP listener or extra agent session is needed.
- **Standalone command**: `pi-multi-account serve` exposes the same accounts and model runtime
  to API clients. It does not create a Pi agent, load a project's instructions, or execute tools.

The architecture was informed by [magpie](https://github.com/yetone/magpie): separate live model
catalogs, account providers, routing, and protocol transports. This is an independent TypeScript
implementation using pi-ai's provider and transcript contracts, not a copy of magpie's Go gateway.
It is not feature parity with magpie's desktop app, search, image generation, agent configuration,
privacy masking, or plugin marketplace.

## Installation and entrypoints

Install the package normally in Pi:

```sh
pi install npm:@gang-of-beads/pi-multi-account
```

Pure extension use remains unchanged. `/accounts` manages sign-ins, `/model` selects a named
account, and `/pma-models` explicitly refreshes model catalogs. `/routes` lists saved routes.

An npm installation also installs the `pi-multi-account` executable. For a Git/local checkout:

```sh
npm install
node bin/pi-multi-account.mjs --help
node bin/pi-multi-account.mjs serve
```

The standalone command carries Pi's client libraries itself, so it needs no peer packages installed; an agent directory is all it reads.
Pi's TUI, session daemon, or SDK agent session. "Standalone" therefore means an independent
process, not an independent install: no Pi runs alongside it, but pi-ai must resolve and the agent
directory must be there. Account and configuration paths follow Pi's
agent directory; `--agent-dir <path>` selects another directory for the standalone command.

## Model discovery

The shared core keeps complete model records, not just context windows:

1. An account's vendor list determines its advertised model IDs.
2. Vendor metadata wins for account-specific windows, names, input modalities and reasoning levels.
3. models.dev fills in missing metadata, including prices and output ceilings.
4. Installed pi-ai definitions are a fallback when discovery is unavailable.

Unknown models do **not** borrow a sibling's price or compatibility flags. Missing prices are
represented by zero because Pi's catalog requires numeric prices; this means **unpriced**, not
free. These figures must not be used as a monetary billing guarantee. The gateway's admission
limits are token based, not dollar based.

ChatGPT's catalog is gated by the requesting Codex version. The highest valid floor from the
plugin, environment, installed CLI and the cached npm latest (or Grok stable channel) is used.
Published Codex, Claude Code and Grok versions and models.dev metadata are refreshed at most every
six hours. Account catalogs have a 15-minute freshness window. `/pma-models` forces a refresh;
normal runtime refreshes retain the last good list on errors. `PI_OFFLINE=1` prevents discovery
network traffic.

For Anthropic, the model-list endpoint may not reveal every subscription entitlement. Only IDs the
endpoint listed are offered, with models.dev enriching their metadata: a listed model is still not a
promise that the subscription is entitled to it. A failed discovery keeps the account's last good
list (or pi's built-in catalogue, which carries the Claude extras) instead of inventing IDs from
models.dev, so nothing unconfirmed appears after a 429 or an offline start.

`pi-multi-account-catalog.json` contains non-secret snapshots, keyed by hashed account identities.
The older `pi-multi-account-codex-catalog.json` window cache remains readable; no credential
migration or rewrite is required. Re-login under the same account name does not reuse an unrelated
ChatGPT account's entitlements.

Ordinary new models using an existing protocol can be discovered without a package release.
A genuinely new protocol, capability, authentication scheme or compatibility requirement still
needs an implementation update.

## Defined providers

The four built-in providers are a closed set. A relay, a self-hosted gateway or a vendor nobody wired yet is written down instead, in `pi-multi-account-providers.json` in the agent directory (0600, written under the account store's lock and read again when it changes), and managed with `provider list|add|remove`:

```json
{
  "version": 1,
  "providers": [{
    "id": "relay",
    "api": "openai-completions",
    "baseUrl": "https://relay.example/v1",
    "auth": { "kind": "env", "env": "RELAY_KEY" },
    "headers": { "x-relay-tenant": "team-a" },
    "models": [{ "id": "relay-mini", "context": 128000, "maxTokens": 8192 }]
  }]
}
```

- `api` is a wire shape, not a vendor: `anthropic-messages`, `openai-completions` or `openai-responses`. A model may pin its own, so one definition can serve two.
- `baseUrl` follows its shape's convention: Chat and Responses append `/chat/completions` and `/responses` to it (so it usually ends in `/v1`), Messages appends `/v1/messages` to the origin. `baseUrls` overrides per shape.
- `auth` is `{ "kind": "key", "key": … }`, `{ "kind": "env", "env": … }` or `{ "kind": "none" }`. A key stored for the provider in Pi's account UI wins over both; an `env` key has to be in the environment of the process that serves the requests.
- Ids are `[a-z0-9][a-z0-9._-]*`. The four built-ins are refused, and so is the alias shape `<builtin>-<account>` (`anthropic-work`), which the account resolver owns.
- Validation is field by field: an unknown `api`, a non-http URL, an empty or duplicate model list fails the load rather than routing to the wrong endpoint. A broken file fails engine construction; a broken file found while running is reported and the previous definitions stay.

A definition is an ordinary provider to everything downstream — routes (`relay/relay-mini`), failover, `/v1/models`, Pi's model picker — with nothing special-cased. Its models are listed as they are written; nothing is discovered.

## Routes

```sh
pi-multi-account route add daily codex/gpt-6.2-sol xai/grok-4.7
# In Pi:
# /routes add daily codex/gpt-6.2-sol xai/grok-4.7
```

Select `pma/daily` in Pi. API clients use `"model": "daily"`.

Advanced routes live in `pi-multi-account-routes.json`:

```json
{
  "version": 1,
  "routes": [
    {
      "id": "daily",
      "mode": "order",
      "translate": true,
      "targets": [
        { "provider": "openai-codex", "account": "work", "model": "gpt-6.2-sol" },
        { "provider": "xai", "account": "*", "model": "grok-4.7" }
      ]
    }
  ]
}
```

An explicit account pins it; `"*"` expands all currently stored OAuth accounts of that provider.
A provider alias such as `codex-work` is also usable. The native `codex`/`xai` alias follows the
active named account. Providers registered by other trusted Pi extensions can be imported by the
Pi adapter; those extension-specific providers are not magically available in standalone mode.

A target may carry `:api` (`relay/model:openai-responses`) to be served on that shape whatever the provider speaks by default, and a definition's model may pin its own `api`. Nothing pinned keeps the client's protocol natively where the upstream speaks it and translates otherwise.

| Mode | First candidate |
| --- | --- |
| `order` | First configured target |
| `rotate` | Next target for each request |
| `weighted` | Weighted selection, with positive integer `weight` per target |
| `usage` | Target with the least tokens observed by this router instance |

There is no parallel hedging or answer blending. A successful conversation can stay on its target
for one hour to retain prompt caches, or until the route's targets are edited. HTTP clients opt into that affinity with `x-session-id`;
it is namespaced by gateway key so unrelated callers cannot share affinity. Router counters and
affinity are in-memory; the usage ledger, not the scheduling counter, is durable.

Only retryable failures before output can move to the next target: transport/setup failures,
401/402/403/404/408/429, 5xx, an unsuccessful 200 stream, or an answer that says the plan or the balance
is used up, whatever its status (Anthropic reports that as a 400). Any other 400 is not retried.
When every target fails, the gateway waits and starts the route again if the last failure may pass by itself (a 429,
a 5xx, no connection) or any target answered 429. It does so for up to 180 seconds and never past the request's own
deadline; `PI_MULTI_ACCOUNT_ROUTE_RESTART_SECONDS` changes that, and `0` turns it off. After that the caller gets
that failure's own status, or the last one's when none may pass, so an upstream 429 stays a 429 with its
`Retry-After` rather than turning into a 502.
Once content has been sent, failure ends that stream; it never silently replays on another account.
Aborts propagate upstream and release admission reservations.

Two options change how a route fails over; both are off unless set in `pi-multi-account-routes.json`:

| Option | Effect |
| --- | --- |
| `"retry429": 3` | A target that answers 429 is tried again up to that many times (0-5) before the route moves on. The wait is the vendor's `Retry-After`, capped at 15 s, otherwise 1 s, 2 s, 4 s. A burst clears; an exhausted window does not, and then the next target takes over a few seconds later. |
| `"translate": "lossy"` | Translation drops what the other protocol has no place for instead of refusing the request: a vendor's signature on its own thinking (the words stay), redacted or encrypted reasoning, vendor-only request fields such as `metadata` or extra keys inside `thinking`. Needed when the targets of one route speak different protocols and a client with thinking turned on talks to it: without it the second vendor cannot take over a conversation the first one started. Forced tool choices, native server tools, remote images and stateful Responses are still refused. |

A target that cannot take a request in its protocol (`unsupported_translation`) is passed over like a failed one: the
next target gets the request, and only when none is left does the caller get that 400.
The same holds for a translated target that answers 400, 413 or 422 itself: it refused the translation, or its own
limits (a conversation that fits the native target's context window can be too long for this one). A native target's
400 is still the caller's and ends the request, unless it says the account is used up. A Messages `system` message between turns is translated like the chat
protocol's system/developer message.

Routes are re-read for each HTTP request. Changes affect new calls; in-flight calls keep their
snapshot. Invalid configuration fails closed and is not overwritten as an empty configuration.
Legacy Anthropic `/pool-*` commands and stored pool definitions remain compatible; new cross-
provider groups use routes rather than changing the old pool file's schema.

## HTTP lifecycle

From Pi:

```text
/gateway key laptop daily
/gateway start 8787
/gateway status
/gateway stop
```

A new key is shown only in a private editor dialog, not added to the chat. A listener started by
this extension instance stops when its Pi session shuts down or reloads. Other sessions do not
silently inherit or stop that listener.

For a service independent of any chat session:

```sh
pi-multi-account key create laptop daily > /path/to/private-key-file
pi-multi-account serve --host 127.0.0.1 --port 8787
```

Protect any file you choose to redirect the secret into (`umask 077`). The command prints the
secret once; the gateway's own key database stores only its SHA-256 hash. Do not paste OAuth
credentials or caller keys into agent chats. Use your own user service supervisor for automatic
startup. Installing the extension never starts a service automatically.

A live PID owns the listener's agent directory. Another process cannot take it over because a
timestamp expired, even on another port. SIGINT/SIGTERM close a standalone listener. After a
crash, only a verifiably dead owner on this host can be replaced. Unverifiable ownership requires
manual inspection; do not remove a live owner's metadata.

Binding another explicit IP is an opt-in. There is no built-in TLS termination: use a trusted TLS
reverse proxy or private tunnel when sharing beyond loopback. Browser Origin requests and CORS
are disabled by default. Do not expose this gateway publicly without a separate security review.

## Allowances

What is left of a subscription's plan, read where the vendors' own clients read it: Anthropic's
OAuth usage endpoint (Claude Code's `/usage`) and ChatGPT's backend usage endpoint (Codex's
`/status`). Neither is an official API, so each parser tolerates missing windows and reports what
it could read.

```bash
pi-multi-account usage                 # every subscription account, both providers
pi-multi-account usage anthropic work  # one account
pi-multi-account usage --json          # the same as data
```

```
anthropic work
  seven_day: 8% left · resets 2026-12-05 10:59
  extra_usage: 100% left · $1.50 of $20.00
```

Over HTTP, `GET /v1/usage` answers the same as JSON (`{ object: "list", data: [...] }`). Allowances
belong to an account rather than to a key, so the endpoint needs an admin key. Figures are read on
request and never cached; they decide no routing on their own — a refusal still teaches the
gateway that an account is spent. `PI_OFFLINE=1` answers `offline` per account instead of calling
out. Accounts of a provider without a usage endpoint (xAI, Copilot) are not listed.

## API and caller keys

- `GET /healthz`: minimal unauthenticated health result.
- `GET /v1/models`: only model/route IDs the caller may use.
- `POST /v1/messages`: Anthropic Messages.
- `POST /v1/chat/completions`: OpenAI Chat Completions.
- `POST /v1/responses`: OpenAI Responses.
- `GET /stats`: bounded recent usage and admission state; admin key required.

Send a caller key using `Authorization: Bearer <key>` or `x-api-key: <key>`. Conflicting headers
are refused. Caller credentials are never sent to the upstream provider. Keys can be scoped to
exact model or route IDs; `"*"` explicitly grants all currently available IDs. `/v1/models` also
lists permitted direct `provider/model` IDs.

```sh
pi-multi-account key list
pi-multi-account key revoke <id>
```

Key metadata is in `pi-multi-account-gateway.json`. Optional positive integer fields are `rpm`,
`dailyTokens`, `maxConcurrent` (default 4), and `expires` (Unix milliseconds); `admin` grants stats
access, not an HTTP configuration mutation API. Edit limits locally. Revocation and scope changes
are read on each new request. Existing streams are not retroactively revoked.

Daily admission is UTC based and includes conservative reservations for in-flight calls. Usage
reported by providers replaces the reservation at completion. Unknown/failed usage is charged as
an **estimated** reservation rather than silently counted as zero. Estimates can overcount; these
are admission controls, not a precise subscription quota meter or an absolute vendor spending cap.
RPM and daily totals are restored from `pi-multi-account-usage.jsonl` on startup. Provider billing
and subscription quota windows remain the source of truth. The ledger records IDs/counts/status,
not prompts, tool arguments, provider responses or credentials.

## Protocol fidelity and limitations

A matching protocol is relayed without normalizing the conversation. Opaque thinking, native
tools and provider-specific fields can therefore survive. A subscription backend can still require
small provider-specific adjustments: Claude OAuth billing/identity, Grok's client-version header,
and Codex's streamed stateless request contract. Native passthrough is not a promise that any
arbitrary provider accepts another provider's private fields.

A cross-protocol request is decoded into pi-ai's transcript and streamed through its provider
implementation, then encoded back into the requested public protocol. Text, inline base64 image
input, function calls/results, basic reasoning effort and usage are supported. Tools are only
serialized: **the server never executes a client's tools or local shell commands**.

Set `"translate": false` on a route to require a matching wire protocol. Direct model IDs allow
translation by default. Unsupported translated requests return an explicit 400 rather than
silently losing data. In particular:

- stateful/background Responses and opaque/encrypted reasoning need native Responses;
- signed Anthropic thinking needs native Messages;
- remote image URLs and provider file IDs need a native route (the gateway will not fetch
  arbitrary client URLs);
- native server tools, forced tool choices, structured output and unsupported extra fields
  need a native route;
- translated requests are not an implementation of Responses conversation storage, WebSockets,
  Realtime, embeddings, image generation or Gemini's public HTTP API.

Messages, Chat and Responses all have streaming and non-streaming output. A stream failure after
output is signalled on that stream, never converted into a new HTTP success containing a replay.
Keep the service on a private interface until your client/protocol combination has been tested.
Subscription terms, permissions and upstream protocol changes still apply.

## Development map

- `src/core/catalog.ts`: vendor discovery, metadata, version and disk cache.
- `src/core/engine.ts`: account providers and credential-resolved model calls.
- `src/core/routes.ts`: scheduling, affinity, pre-output failover and route storage.
- `src/pi-adapter.ts`: Pi provider registration, commands, watches and optional listener ownership.
- `src/gateway/`: HTTP auth/admission, protocol decoding/encoding, native transport and listener.
- `src/cli.ts`, `bin/pi-multi-account.mjs`: independent command entrypoint.

```sh
npm run check
npm test
npm run test:gateway
```

The checked tests use temporary data directories, stub upstreams and real loopback sockets. Live
subscription checks must be run separately; passing a stubbed wire test does not establish vendor
entitlement or full compatibility with a third-party agent.
