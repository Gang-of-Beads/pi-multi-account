/**
 * Chains as providers: `<chain>/<model>` answers with the first upstream that advertises that model.
 *
 * The model list is the upstreams' union (or the chain's declared models), so a client releases no
 * new model name when an upstream adds one. Rendering and routing share this list, which is why a
 * model nobody serves is simply not offered instead of failing at request time.
 */
import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import type { ChainDefinition } from "../chains-store.ts";
import { accountProviderId } from "./account-ids.ts";
import type { PmaEngine, Target } from "./engine.ts";
import { RouteRouter, type Route } from "./routes.ts";

export const CHAIN_API = "pma-route";

/** Accounts a target may answer with: its own list, else the provider's active account, else all. */
function accountsOf(engine: PmaEngine, provider: string, listed: readonly string[] | undefined): string[] {
	if (listed !== undefined && listed.length > 0) return [...listed];
	const state = engine.store.read().providers[provider as never];
	const active = state?.active;
	if (active !== undefined && state?.accounts[active] !== undefined) return [active];
	return Object.keys(state?.accounts ?? {});
}

/** Ordered, flattened targets for `model`; anything not serving it is skipped. */
export function chainTargets(engine: PmaEngine, chain: ChainDefinition, model: string, depth = 0, seen: ReadonlySet<string> = new Set()): Target[] {
	// A loop that reached disk before the save check (hand edit) still ends: each chain once per call.
	if (depth > 8 || seen.has(chain.name)) return [];
	const visited = new Set([...seen, chain.name]);
	const targets: Target[] = [];
	for (const target of chain.targets) {
		if (target.chain !== undefined) {
			const inner = engine.chains.get(target.chain);
			if (inner === undefined) continue;
			targets.push(...chainTargets(engine, inner, model, depth + 1, visited));
			continue;
		}
		if (target.provider === undefined) continue;
		for (const account of accountsOf(engine, target.provider, target.accounts)) {
			try {
				if (engine.models.getModel(target.provider, model) !== undefined) targets.push({ provider: target.provider, account, model });
			} catch {
				/* unknown provider or model: skip */
			}
		}
	}
	return targets;
}

/** Every model the chain offers: the union its upstreams serve, or exactly what it declares. */
export function chainModels(engine: PmaEngine, chain: ChainDefinition, depth = 0, seen: ReadonlySet<string> = new Set()): Model<Api>[] {
	if (depth > 8 || seen.has(chain.name)) return [];
	const visited = new Set([...seen, chain.name]);
	const out = new Map<string, Model<Api>>();
	const offer = (model: Model<Api> | undefined): void => {
		if (model === undefined || out.has(model.id)) return;
		const held = out.get(model.id);
		if (held === undefined) out.set(model.id, model);
	};
	const declared = chain.models.length > 0 ? chain.models : undefined;
	for (const target of chain.targets) {
		if (target.chain !== undefined) {
			const inner = engine.chains.get(target.chain);
			if (inner === undefined) continue;
			for (const model of chainModels(engine, inner, depth + 1, visited)) if (declared === undefined || declared.includes(model.id)) offer(model);
			continue;
		}
		if (target.provider === undefined) continue;
		for (const account of accountsOf(engine, target.provider, target.accounts)) {
			// An account provider exists only for OAuth families; elsewhere the provider itself answers.
			const ids = [accountProviderId(target.provider, account), target.provider];
			let models: readonly Model<Api>[] = [];
			for (const id of ids) {
				try {
					models = engine.models.getModels(id) ?? [];
				} catch {
					models = [];
				}
				if (models.length > 0) break;
			}
			for (const model of models) if (declared === undefined || declared.includes(model.id)) offer(model);
		}
	}
	return [...out.values()].map((model) => ({ ...model, provider: "" }));
}

/** One provider per chain, routing through a router of its own so failover rules stay in one place. */
export function chainProvider(engine: PmaEngine, chain: ChainDefinition, onSpent?: (message: string, session: string | undefined) => void): Provider {
	const router = new RouteRouter(engine, onSpent);
	// Read on every use: PI WEB keeps the provider it was given at startup, while the chain is edited and its accounts renamed.
	const now = (): ChainDefinition => {
		engine.catchUp();
		return engine.chains.get(chain.name) ?? { ...chain, targets: [] };
	};
	const models = (): Model<Api>[] => chainModels(engine, now());
	const routeOf = (model: string): Route => ({ id: model, mode: "order", targets: chainTargets(engine, now(), model) });
	return {
		id: chain.name,
		name: `Chain ${chain.name}`,
		baseUrl: "local:",
		api: CHAIN_API as never,
		auth: { apiKey: { name: "Local chain", resolve: async () => ({ auth: { apiKey: "local-chain" } }) } },
		getModels: () =>
			models().map((model) => ({
				...model,
				provider: chain.name,
				api: CHAIN_API as never,
				baseUrl: "local:",
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			})),
		stream: (model, context, options) => router.stream(routeOf(model.id), context, options as never),
		streamSimple: (model, context, options) => router.stream(routeOf(model.id), context, options),
	} as Provider;
}
