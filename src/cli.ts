import { readFileSync } from "node:fs";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { parseArgs } from "node:util";
import { PmaEngine } from "./core/engine.ts";
import { LocklessReadAccountStore } from "./account-store.ts";
import { isApiKeyCredential, normalizeApiKeyInput, withoutAccount } from "./core/credentials.ts";
import { type AccountStore, parseAccountName } from "@narumitw/pi-accounts/src/accounts.ts";
import { SUPPORTED_PROVIDER_IDS, type AccountProviderId } from "@narumitw/pi-accounts/src/oauth.ts";
import { defineOwn, getOwnCredential } from "@narumitw/pi-accounts/src/account-store.ts";
import { isDefaultPiLoginName } from "./names.ts";
import { readRoutes, saveRoute, parseTarget } from "./core/routes.ts";
import { prioritizeAccount } from "./pools-store.ts";
import { addProviderDef, readProviderDefs, removeProviderDef } from "./core/provider-defs.ts";
import { readAccountUsage, recordQuotaSamples, USAGE_PROVIDERS, usageLines } from "./core/usage.ts";
import { patchedProviders } from "./adapters.ts";
import { backgroundRefreshEnabled, refreshAccountCredential, refreshBlockedUntil, refreshFailurePermanent } from "./refresh.ts";
import { fingerprint, readJson } from "./core/storage.ts";
import { createCallerKey, revokeCallerKey, keysPath } from "./gateway/access.ts";
import { startGateway } from "./gateway/server.ts";

/** Read a whole piped stdin; empty when the run is interactive. */
async function readStdin(): Promise<string> {
	if (process.stdin.isTTY) return "";
	return new Promise<string>((resolve) => {
		let text = "";
		process.stdin.on("data", (chunk: Buffer) => { text += chunk.toString(); });
		process.stdin.on("end", () => { resolve(text); });
	});
}


const HELP = `pi-multi-account
  serve [--host 127.0.0.1] [--port 8787]     Start the optional HTTP gateway
  models [refresh]                          List or refresh account models
  route add <id> <provider/model[:api]>...   Save an ordered route (api: anthropic-messages | openai-completions | openai-responses)
  provider list                             List user-defined providers (never keys)
  provider add [<file|->]                    Add one from JSON (file, stdin, or as the next argument)
  provider remove <id>                       Delete a definition
  route list                               List routes (edit JSON for other modes)
  key create <name> [route...] [--admin]     Print a new key once; default scope: *
  key list                                 List key metadata, never secrets
  key revoke <id>                           Revoke a key
  account add-key <name> [provider] [key]    Store a named API key profile (key: argument, or stdin)
  account activate <provider> <name> [--keep-pools]
                                             Make one account active, or "default" for pi's own login; it also
                                             leads the pools that name it, unless told to keep their order
  account list [provider]                    List accounts; key profiles are marked
  account remove <provider> <name>           Forget one account
  usage [provider] [account] [--json] [--no-renew]  Remaining allowance of subscription accounts

Shared data directory: Pi's agent dir, or --agent-dir <path>.
The gateway never executes tools or starts an agent session.
`;
/**
 * A usage read renews this long before the token lapses.
 *
 * The sampler reads every 15 minutes, so a token hits this window on the next tick rather than
 * minutes after it has already expired: a machine running only the daemon (a phone's host) kept its
 * tokens warm, instead of letting them idle out and answer `invalid_grant` days later.
 */
const USAGE_RENEW_SKEW_MS = 20 * 60_000;

/** A beat between two accounts: measured, five reads in a few seconds is what trips the 429. */
const USAGE_GAP_MS = 1_200;

/**
 * The token a usage read may send. A lapsed one is renewed first, under the per-account refresh lock
 * the runtime also takes, so a machine nobody used for a day reads its allowance instead of answering
 * "HTTP 401" for an account whose refresh token is fine. A failed renewal of a lapsed token is reported
 * as such and that dead token is not sent; a token inside the renewal window keeps its hours, is still
 * sent, and a failed attempt there is only logged and backed off. An account already under that
 * backoff is not asked again: the answer is already known and the sampler runs a fresh process per
 * tick, so the recorded failure is read back from disk. Nothing is renewed when the caller
 * says not to (`--no-renew`) or when this install opted out of refreshing
 * (`PI_MULTI_ACCOUNT_BACKGROUND_REFRESH=0`).
 */
export async function liveToken(
	store: AccountStore,
	provider: string,
	name: string,
	credential: { access: string; expires?: number; type: "oauth" },
	renew: boolean,
	adapter = patchedProviders().find((candidate) => candidate.id === provider),
): Promise<{ token: string; renewal?: string }> {
	if (!renew || !backgroundRefreshEnabled() || credential.expires === undefined || credential.expires > Date.now() + USAGE_RENEW_SKEW_MS) return { token: credential.access };
	if (adapter === undefined) return { token: credential.access };
	// The marker separates a dead refresh token from an outage, by the same rule the pool uses.
	const renewalFailed = (permanent: boolean) => `token renewal failed${permanent ? " (invalid_grant)" : ""}`;
	// A recorded backoff is the answer the pool and the sweep already take: the account keeps the token
	// it could not renew and the read is reported as failed rather than paying for the dead endpoint.
	if (refreshBlockedUntil(provider, name, credential, Date.now()) !== undefined) {
		// The token still has minutes: the pool serves it through the same backoff (src/pool.ts), so the
		// read is attempted with it instead of being reported as failed.
		if (credential.expires > Date.now()) return { token: credential.access };
		return { token: credential.access, renewal: renewalFailed(refreshFailurePermanent(provider, name, credential)) };
	}
	try {
		return { token: (await refreshAccountCredential(store, adapter, name, credential as never, undefined, { force: true })).access };
	} catch (error) {
		// What the vendor says to a dead token varies (401, or 429 from Anthropic); the failed renewal
		// is the fact that matters, so it is reported instead.
		return { token: credential.access, renewal: renewalFailed(refreshFailurePermanent(provider, name, credential)) };
	}
}

export async function main(argv: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			host: { type: "string" },
			port: { type: "string" },
			"agent-dir": { type: "string" },
			admin: { type: "boolean" },
			json: { type: "boolean" },
			"no-renew": { type: "boolean" },
			"keep-pools": { type: "boolean" },
			help: { type: "boolean" },
		},
	});
	const [command, action, ...rest] = positionals;
	if (values["agent-dir"]) process.env.PI_CODING_AGENT_DIR = values["agent-dir"];
	const dir = getAgentDir();
	if (!command || values.help) {
		process.stdout.write(HELP);
		return;
	}
	if (command === "usage") {
		const [only, account] = positionals.slice(1);
		const state = readJson<{ providers: Record<string, { active?: string; accounts: Record<string, { type?: string; access?: string; expires?: number }> }> }>(
			`${dir}/pi-accounts.json`,
			{ providers: {} },
		);
		const store: AccountStore = new LocklessReadAccountStore();
		const wanted: { provider: string; account: string; credential: never }[] = [];
		for (const provider of only === undefined ? [...USAGE_PROVIDERS] : [only]) {
			const accounts = state.providers[provider]?.accounts ?? {};
			for (const [name, credential] of Object.entries(accounts))
				if (credential.type === "oauth" && credential.access && (account === undefined || name === account))
					wanted.push({ provider, account: name, credential: credential as never });
		}
		// In parallel: renewals one after another could outlast the caller's patience and be killed mid-rotation.
		const targets = await Promise.all(
			wanted.map(async (target) => ({ provider: target.provider, account: target.account, ...(await liveToken(store, target.provider, target.account, target.credential, values["no-renew"] !== true)) })),
		);
		if (targets.length === 0) throw new Error(`no OAuth account to ask${only ? ` for ${only}` : ""}`);
		// One request at a time with a beat between: the endpoint answers a burst with 429, and the
		// accounts are independent so the extra wall time buys a complete read.
		const usages: Awaited<ReturnType<typeof readAccountUsage>>[] = [];
		for (const [index, target] of targets.entries()) {
			// A beat between accounts, before the next one is asked.
			if (index > 0) await new Promise((resolve) => setTimeout(resolve, USAGE_GAP_MS));
			const usage = target.renewal === undefined
				? await readAccountUsage(target.provider, target.account, target.token)
				: { provider: target.provider, account: target.account, windows: [], error: target.renewal };
			usages.push(usage);
		}
		await recordQuotaSamples(dir, usages);
		if (values.json) process.stdout.write(`${JSON.stringify(usages, null, 2)}\n`);
		else process.stdout.write(`${usageLines(usages).join("\n")}\n`);
		return;
	}
	if (command === "key") {
		if (action === "create") {
			const [name, ...routes] = rest;
			const { secret } = await createCallerKey(dir, name ?? "client", { routes: routes.length ? routes : ["*"], admin: values.admin });
			process.stdout.write(`${secret}\n`);
		} else if (action === "revoke" && rest[0]) await revokeCallerKey(dir, rest[0]);
		else if (action === "list") {
			const file = readJson<{ keys: { id: string; name: string; routes: string[]; expires?: number }[] }>(keysPath(dir), { keys: [] });
			process.stdout.write(
				`${JSON.stringify(
					file.keys.map(({ id, name, routes, expires }) => ({ id, name, routes, expires })),
					null,
					2,
				)}\n`,
			);
		} else throw new Error("Use key create <name> [route...], key list, or key revoke <id>");
		return;
	}
	if (command === "account") {
		const store: AccountStore = new LocklessReadAccountStore();
		// list/activate/remove also take Google Antigravity: 1.6 could sign in, 1.7 no longer serves it,
		// but a leftover entry must stay readable and removable.
		const providerOf = (value: string | undefined, leftover = false): AccountProviderId => {
			const id = (value ?? "anthropic") as AccountProviderId;
			if (!SUPPORTED_PROVIDER_IDS.includes(id) && !(leftover && (id as string) === "google-antigravity")) throw new Error(`Unknown provider "${id}"`);
			return id;
		};
		if (action === "list") {
			// Listing a leftover provider too: without it you cannot even read the name to remove.
			const id = providerOf(rest[0], true);
			const state = await store.readProviderAsync(id);
			process.stdout.write(
				`${JSON.stringify(
					{
						provider: id,
						active: state.active,
						accounts: Object.entries(state.accounts).map(([name, credential]) => ({
							name,
							kind: isApiKeyCredential(credential) ? "api_key" : "oauth",
							...(isApiKeyCredential(credential)
								? { key: fingerprint(credential.key) }
								: { expires: credential.expires }),
						})),
					},
					null,
					2,
				)}
`,
			);
		} else if (action === "remove") {
			const [provider, name] = rest;
			if (!name) throw new Error("Use account remove <provider> <name>");
			const id = providerOf(provider, true);
			let removed = false;
			await store.updateProvider(id, (current) => {
				if (!getOwnCredential(current.accounts, name)) return current;
				removed = true;
				return withoutAccount(id, current, name);
			});
			if (!removed) throw new Error(`no ${id} account "${name}"`);
			process.stdout.write(`removed ${id} ${name}\n`);
		} else if (action === "activate") {
			const [provider, name] = rest;
			if (!provider || !name) throw new Error("Use account activate <provider> <name>");
			const id = providerOf(provider, true);
			// "default" is pi's own login, which the store models as no active account at all.
			if (isDefaultPiLoginName(name)) {
				await store.updateProvider(id, (current) => ({ ...current, active: undefined }));
				process.stdout.write(`active ${id} default\n`);
				return;
			}
			let done = false;
			await store.updateProvider(id, (current) => {
				if (!getOwnCredential(current.accounts, name)) return current;
				done = true;
				return { ...current, active: name };
			});
			if (!done) throw new Error(`no ${id} account "${name}"`);
			// Precedence, not exclusivity: the account that is tried first also leads its pools.
			if (id === "anthropic" && values["keep-pools"] !== true) prioritizeAccount(name);
			process.stdout.write(`active ${id} ${name}\n`);
		} else if (action === "add-key") {
			const [nameArg, providerArg, keyArg] = rest;
			if (!nameArg) throw new Error("Use account add-key <name> [provider] [key]");
			const parsed = parseAccountName(nameArg);
			if (!parsed.ok) throw new Error(parsed.error);
			if (isDefaultPiLoginName(parsed.name)) throw new Error('"default" is reserved for Pi\'s built-in login.');
			const id = providerOf(providerArg);
			if (id === "openai-codex") throw new Error("openai-codex accounts need OAuth; only a JWT works there.");
			const key = normalizeApiKeyInput(keyArg ?? (await readStdin()));
			await store.updateProvider(id, (current) => ({
				active: parsed.name,
				accounts: defineOwn(current.accounts, parsed.name, key),
			}));
			process.stdout.write(`saved ${id} api key profile ${parsed.name} (active) ${fingerprint(key.key)}\n`);
		} else throw new Error("Use account activate <provider> <name>, account add-key <name> [provider] [key], account list, or account remove <provider> <name>");
		return;
	}
	if (command === "provider") {
		if (action === "list") {
			const file = readProviderDefs(dir);
			process.stdout.write(
				`${JSON.stringify(
					file.providers.map(({ id, name, api, baseUrl, models, auth }) => ({ id, name, api, baseUrl, models: models.length, auth: auth.kind })),
					null,
					2,
				)}\n`,
			);
		} else if (action === "remove" && rest[0]) {
			if (!(await removeProviderDef(dir, rest[0]))) throw new Error(`no provider "${rest[0]}"`);
			process.stdout.write(`removed ${rest[0]}\n`);
		} else if (action === "add") {
			// From a file, stdin (`-`), or the argument itself: the definition is JSON, pasted whole when inline.
			const input = rest.join(" ");
			const text = (input === "-" || input === "" ? await readStdin() : input.startsWith("{") ? input : readFileSync(input, "utf8")).trim();
			if (!text) throw new Error("provider add needs a definition: a file path, - for stdin, or the JSON itself");
			const added = await addProviderDef(dir, JSON.parse(text) as unknown);
			process.stdout.write(`added ${added.id} (${added.api}, ${added.models.length} models)\n`);
		} else throw new Error("Use provider list, provider add <file|->, or provider remove <id>");
		return;
	}
	if (command === "route") {
		if (action === "add") {
			const [id, ...inputs] = rest;
			const targets = inputs.map(parseTarget);
			await saveRoute(dir, { id, mode: "order", targets, translate: true });
		} else if (action !== "list") throw new Error("Use route add <id> <provider[@account]/model[:api]>... or route list");
		process.stdout.write(`${JSON.stringify(readRoutes(dir), null, 2)}\n`);
		return;
	}
	const engine = new PmaEngine(dir);
	await engine.initialize({ network: command === "serve" || action === "refresh", timeoutMs: 8000 });
	if (command === "models") {
		const models = await engine.models.getAvailable();
		process.stdout.write(`${models.map((m) => `${m.provider}/${m.id}`).join("\n")}\n`);
		return;
	}
	if (command !== "serve") throw new Error(`Unknown command: ${command}`);
	readRoutes(dir); // A malformed route table must not silently expose another set of routes.
	const handle = await startGateway(engine, { host: values.host, port: values.port === undefined ? undefined : Number(values.port) });
	process.stdout.write(`pi-multi-account gateway listening on ${handle.url}\n`);
	let refreshing = false;
	const interval = setInterval(() => {
		if (!refreshing) {
			refreshing = true;
			void engine
				.syncAccounts()
				.then(() => engine.refresh())
				.catch(() => undefined)
				.finally(() => {
					refreshing = false;
				});
		}
	}, 15 * 60_000);
	await new Promise<void>((resolve) => {
		const done = () => {
			process.off("SIGTERM", done);
			process.off("SIGINT", done);
			resolve();
		};
		process.once("SIGTERM", done);
		process.once("SIGINT", done);
	});
	clearInterval(interval);
	await handle.close();
}
