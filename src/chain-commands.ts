/**
 * `/chain` — create and edit fallback chains without hand-writing JSON.
 *
 * A chain is edited by commands here and by drag in the Accounts page; both write the same store and
 * then re-sync the providers, so a change is live for the next request rather than the next process.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { checkChain, deleteChain, readChains, saveChain, type ChainTarget } from "./chains-store.ts";

const USAGE = "Use /chain list, /chain new <name>, /chain add <name> <provider[@account,…] | chain:<name>>, /chain model <name> <model>, /chain remove <name> <index>, or /chain delete <name>.";

function targetOf(raw: string): ChainTarget {
	if (raw.startsWith("chain:")) {
		const chain = raw.slice(6);
		if (chain === "") throw new Error("name the chain to add");
		return { chain };
	}
	const [provider, list] = raw.split("@");
	if (provider === undefined || !/^[A-Za-z0-9._-]+$/.test(provider)) throw new Error(`"${raw}" is not a provider`);
	const accounts = list?.split(",").filter((name) => name !== "");
	return { provider, ...(accounts === undefined || accounts.length === 0 ? {} : { accounts }) };
}

export function registerChainCommands(pi: ExtensionAPI, resync: (ctx: ExtensionContext) => Promise<void>): void {
	pi.registerCommand("chain", {
		description: "Fallback chains: /chain list|new|add|model|remove|delete …",
		handler: async (args, ctx) => {
			const [action = "list", name, ...rest] = (args ?? "").trim().split(/\s+/);
			try {
				const chains = readChains();
				if (action === "list") {
					ctx.ui.notify(
						chains.length === 0
							? "No chains yet; /chain new <name> starts one."
							: chains.map((chain) => `${chain.name}: ${chain.targets.map((target) => target.chain === undefined ? `${target.provider ?? "?"}${target.accounts === undefined ? "" : `@${target.accounts.join(",")}`}` : `chain:${target.chain}`).join(" → ")}`).join("\n"),
						"info",
					);
					return;
				}
				if (action === "new" || action === "delete") {
					if (name === undefined) throw new Error(USAGE);
					if (action === "new") {
						const problem = checkChain(name, chains);
						if (problem !== undefined) throw new Error(problem);
						await saveChain({ name, targets: [], models: [] });
					} else if (!(await deleteChain(name))) throw new Error(`no chain "${name}"`);
				} else {
					const chain = chains.find((candidate) => candidate.name === name);
					if (name === undefined || chain === undefined) throw new Error(`no chain "${String(name)}"`);
					if (action === "add") {
						if (rest[0] === undefined) throw new Error("name a provider or chain to add");
						chain.targets.push(targetOf(rest[0]));
					} else if (action === "model") {
						if (rest[0] === undefined) throw new Error("name a model");
						chain.models.push(rest[0]);
					} else if (action === "remove") {
						const index = Number(rest[0]) - 1;
						if (!Number.isInteger(index) || chain.targets[index] === undefined) throw new Error("give the 1-based target number");
						chain.targets.splice(index, 1);
					} else throw new Error(USAGE);
					await saveChain(chain);
				}
				await resync(ctx);
				ctx.ui.notify(`Chain ${action}: ${String(name)}.`, "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
			}
		},
	});
}
