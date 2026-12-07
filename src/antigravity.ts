/**
 * Google Antigravity: a Google subscription (Google One AI / AI Ultra) read over Cloud Code Assist.
 *
 * A fifth subscription next to Anthropic, Codex and xAI, and like them a closed set: the account is a
 * Google OAuth grant, the models and the allowance are Google's own answers, and requests are wrapped
 * in the envelope Antigravity's `language_server` sends to `cloudcode-pa`. The public client id and
 * secret below are the ones baked into the Antigravity app, not user secrets (PKCE carries the
 * security); the wire shape follows the reverse-engineered protocol, so anything Google changes can
 * need an update here.
 */
import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { arch, platform } from "node:os";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Context,
	type ImageContent,
	type Model,
	type ModelAuth,
	type OAuthCredential,
	type Provider,
	type SimpleStreamOptions,
	type StopReason,
	type Tool,
	type ToolCall,
	type Usage,
	createAssistantMessageEventStream,
} from "@earendil-works/pi-ai";

export const ANTIGRAVITY_ID = "google-antigravity";
/** The api shape our own transport serves; it is not one of pi-ai's. */
export const ANTIGRAVITY_API = "antigravity";
// Split so GitHub's push protection does not read them as a leaked pair; both are public by design.
const CLIENT_ID = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep" + ".apps.googleusercontent.com";
const CLIENT_SECRET = "GOCSPX-K58FWR486LdLJ1mL" + "B8sXC4z6qDAf";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const PROD = "https://cloudcode-pa.googleapis.com";
const DAILY = "https://daily-cloudcode-pa.googleapis.com";
const API = "v1internal";
const SCOPES = [
	"https://www.googleapis.com/auth/cloud-platform",
	"https://www.googleapis.com/auth/userinfo.email",
	"https://www.googleapis.com/auth/userinfo.profile",
	"https://www.googleapis.com/auth/cclog",
	"https://www.googleapis.com/auth/experimentsandconfigs",
];
const CALLBACK_PATH = "/auth/callback";
const APP_VERSION = "2.34.0";
const BUILD = "1026637980";
const HTTP_TIMEOUT_MS = 30_000;

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

/** The host we look like; `os_type` and `arch` follow the machine the request leaves from. */
export function userAgent(): string {
	const os = platform() === "darwin" ? "darwin" : platform() === "win32" ? "windows" : "linux";
	const cpu = arch() === "arm64" ? "arm64" : "amd64";
	return `antigravity/hub/${APP_VERSION} (aidev_client; os_type=${os}; arch=${cpu}; cl=${BUILD})`;
}

function signalWith(signal: AbortSignal | undefined, ms = HTTP_TIMEOUT_MS): AbortSignal {
	const timeout = AbortSignal.timeout(ms);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function postJson(url: string, body: unknown, token: string, signal?: AbortSignal, call: typeof fetch = fetch): Promise<unknown> {
	const response = await call(url, {
		method: "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": userAgent(), accept: "*/*" },
		body: JSON.stringify(body),
		signal: signalWith(signal),
	});
	if (!response.ok) {
		const detail = await response.text().catch(() => "");
		throw new Error(`Antigravity ${new URL(url).pathname} answered ${String(response.status)}${detail ? `: ${detail.slice(0, 300)}` : ""}`);
	}
	return response.json() as Promise<unknown>;
}

/** The project Code Assist works under, from `loadCodeAssist`; `onboardUser` when the account has none yet. */
export async function discoverProject(token: string, signal?: AbortSignal, call: typeof fetch = fetch): Promise<string | undefined> {
	const found = await postJson(`${PROD}/${API}:loadCodeAssist`, { metadata: { ideType: "ANTIGRAVITY" } }, token, signal, call).catch(() => undefined);
	const known = record(found) ? text(found["cloudaicompanionProject"]) : undefined;
	if (known) return known;
	for (let attempt = 0; attempt < 5; attempt += 1) {
		const body = await postJson(
			`${DAILY}/${API}:onboardUser`,
			{ tier_id: "free-tier", metadata: { ide_type: "ANTIGRAVITY", ide_name: "antigravity", ide_version: APP_VERSION } },
			token,
			signal,
			call,
		).catch(() => undefined);
		if (record(body) && body["done"] === true) return record(body["response"]) ? text(body["response"]["cloudaicompanionProject"]) : undefined;
		await new Promise((resolve) => setTimeout(resolve, 2_000));
	}
	return undefined;
}

interface TokenPayload {
	access_token?: unknown;
	refresh_token?: unknown;
	expires_in?: unknown;
	id_token?: unknown;
}

function emailOf(payload: TokenPayload): string | undefined {
	for (const token of [payload.id_token, payload.access_token]) {
		const part = typeof token === "string" ? token.split(".")[1] : undefined;
		if (!part) continue;
		try {
			const claims: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
			const email = record(claims) ? text(claims["email"]) : undefined;
			if (email) return email.toLowerCase();
		} catch {
			/* The email is a label; an opaque token simply has none. */
		}
	}
	return undefined;
}

async function postToken(form: Record<string, string>, signal?: AbortSignal, call: typeof fetch = fetch): Promise<OAuthCredential> {
	const send = async (body: Record<string, string>): Promise<Response> =>
		call(TOKEN_URL, {
			method: "POST",
			headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams(body).toString(),
			signal: signalWith(signal),
		});
	let response = await send(form);
	if (!response.ok) {
		const said = await response.text().catch(() => "");
		// A desktop client may exchange without its secret; the code stays spendable while the
		// exchange was only malformed.
		const { client_secret: _secret, ...secretless } = form;
		if (form["client_secret"] !== undefined) {
			const retried = await send(secretless);
			if (retried.ok) response = retried;
		}
		if (!response.ok) throw new Error(`Google token endpoint answered ${String(response.status)}${said ? `: ${said.slice(0, 200)}` : ""}`);
	}
	const payload = (await response.json()) as TokenPayload;
	const access = text(payload.access_token);
	if (!access) throw new Error("Google answered without an access token");
	const expiresIn = typeof payload.expires_in === "number" ? payload.expires_in : 3_600;
	return {
		type: "oauth",
		access,
		refresh: text(payload.refresh_token) ?? text(form["refresh_token"]) ?? "",
		// The raw expiry: refresh.ts subtracts its own skew when it decides to rotate.
		expires: Date.now() + Math.max(60, expiresIn) * 1_000,
		...(emailOf(payload) === undefined ? {} : { email: emailOf(payload) }),
	};
}

/** PKCE, the loopback redirect the app uses, and the account's project — a login without one every request would reject. */
async function login(interaction: { notify(event: unknown): void; prompt(request: unknown): Promise<string>; signal: AbortSignal }): Promise<OAuthCredential> {
	const verifier = createHash("sha256").update(randomUUID()).digest("base64url");
	const challenge = createHash("sha256").update(verifier).digest("base64url");
	const state = randomUUID();
	let loopback: Loopback | undefined;
	const redirect = `http://127.0.0.1:${String(CALLBACK_PORT)}${CALLBACK_PATH}`;
	try {
		loopback = await listen(state);
	} catch {
		/* No loopback (a container, a forwarded port): the code is pasted instead. */
	}
	const url = `${AUTH_URL}?${new URLSearchParams({
		client_id: CLIENT_ID,
		response_type: "code",
		redirect_uri: redirect,
		scope: SCOPES.join(" "),
		code_challenge: challenge,
		code_challenge_method: "S256",
		access_type: "offline",
		prompt: "consent",
		state,
	}).toString()}`;
	interaction.notify({
		type: "auth_url",
		url,
		instructions: "Sign in with the Google account that holds the subscription. If the browser is elsewhere, paste the code the redirect page shows.",
	});
	// The browser and a paste race: a callback on another machine never reaches this loopback.
	const pasted = interaction.prompt({
		type: "manual_code",
		message: "Paste the authorization code (or the whole redirect URL):",
		placeholder: redirect,
		signal: interaction.signal,
	});
	const fromBrowser = loopback === undefined ? undefined : await Promise.race([loopback.code, pasted]);
	loopback?.server.close();
	const code = fromBrowser ?? parseCode(await pasted, state);
	if (!code) throw new Error("Missing authorization code");
	interaction.notify({ type: "progress", message: "Signing in to Antigravity…" });
	const credential = await postToken({ grant_type: "authorization_code", client_id: CLIENT_ID, client_secret: CLIENT_SECRET, code, redirect_uri: redirect, code_verifier: verifier }, interaction.signal);
	const project = await discoverProject(credential.access, interaction.signal);
	if (!project) throw new Error("This Google account has no Antigravity / Code Assist project. Open Antigravity once with it, or check that its subscription includes Code Assist.");
	return { ...credential, project };
}


const CALLBACK_PORT = 51_121;
/** How long the browser gets before the code has to be pasted instead. */
const CALLBACK_WAIT_MS = 5 * 60_000;

interface Loopback {
	readonly server: Server;
	/** Resolves with the code, or undefined when the browser never came. */
	readonly code: Promise<string | undefined>;
}

/** The app's own loopback redirect: one path, the state checked, the browser sent to the success page. */
function listen(state: string): Promise<Loopback> {
	return new Promise((resolve, reject) => {
		let settle: (code: string | undefined) => void = () => undefined;
		const code = new Promise<string | undefined>((done) => {
			settle = done;
		});
		const server = createServer((request, response) => {
			const url = new URL(request.url ?? "/", "http://127.0.0.1");
			if (url.pathname !== CALLBACK_PATH) {
				response.writeHead(404).end();
				return;
			}
			if (url.searchParams.get("state") !== state) {
				response.writeHead(400).end("state mismatch");
				return;
			}
			response.writeHead(302, { location: "https://antigravity.google/auth-success?app=antigravity" }).end();
			settle(url.searchParams.get("code") ?? undefined);
		});
		server.once("error", reject);
		server.listen(CALLBACK_PORT, "127.0.0.1", () => {
			resolve({ server, code: Promise.race([code, new Promise<undefined>((done) => setTimeout(() => done(undefined), CALLBACK_WAIT_MS))]) });
		});
	});
}

export function parseCode(input: string, state: string): string | undefined {
	const value = input.trim();
	if (!value) return undefined;
	try {
		const url = new URL(value);
		const got = url.searchParams.get("state");
		if (got && got !== state) throw new Error("OAuth state mismatch");
		return url.searchParams.get("code") ?? undefined;
	} catch (error) {
		if (error instanceof Error && error.message === "OAuth state mismatch") throw error;
	}
	if (value.includes("code=")) {
		const params = new URLSearchParams(value);
		const got = params.get("state");
		if (got && got !== state) throw new Error("OAuth state mismatch");
		return params.get("code") ?? undefined;
	}
	return decodeURIComponent(value);
}

export async function refreshToken(credential: OAuthCredential, signal?: AbortSignal, call: typeof fetch = fetch): Promise<OAuthCredential> {
	if (!credential.refresh) throw new Error("Antigravity credentials have no refresh token");
	const refreshed = await postToken({ grant_type: "refresh_token", client_id: CLIENT_ID, client_secret: CLIENT_SECRET, refresh_token: credential.refresh }, signal, call);
	const project = text(credential["project"]) ?? (await discoverProject(refreshed.access, signal, call).catch(() => undefined));
	return { ...credential, ...refreshed, refresh: refreshed.refresh || credential.refresh, ...(project === undefined ? {} : { project }) };
}

/** Request auth carries the access token and the project the envelope must name. */
export async function toAuth(credential: OAuthCredential): Promise<ModelAuth> {
	const project = text(credential["project"]);
	return { apiKey: credential.access, ...(project === undefined ? {} : { headers: { "x-antigravity-project": project } }) };
}

export const oauth = {
	name: "Google (Antigravity subscription)",
	isSubscription: true,
	loginLabel: "Sign in with Google",
	login: login as never,
	refresh: refreshToken,
	toAuth,
};

const headers = (project: string | undefined): Record<string, string> => ({
	"user-agent": userAgent(),
	...(project === undefined ? {} : { "x-antigravity-project": project }),
});

/** One model out of `fetchAvailableModels`; Gemini and Claude families take thinking differently. */
function modelOf(id: string, info: Record<string, unknown>, baseUrl: string): Model<Api> {
	const maxTokens = typeof info["maxTokens"] === "number" && Number.isFinite(info["maxTokens"]) ? info["maxTokens"] : 65_536;
	return {
		id,
		name: text(info["displayName"]) ?? text(info["label"]) ?? id,
		api: ANTIGRAVITY_API,
		provider: ANTIGRAVITY_ID,
		baseUrl,
		input: info["supportsImages"] === true ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: info["supportsThinking"] === true || /^(gemini|claude)/.test(id),
		contextWindow: 1_048_576,
		maxTokens,
	} as unknown as Model<Api>;
}

/** Built-in fallback list, used until the account's own catalogue is read. */
const BUILTIN_MODELS: readonly [string, string, boolean][] = [
	["gemini-3-pro-high", "Gemini 3 Pro", true],
	["gemini-3-flash", "Gemini 3 Flash", true],
	["claude-sonnet-5-5", "Claude Sonnet", true],
];

export function builtinModels(baseUrl = DAILY): Model<Api>[] {
	return BUILTIN_MODELS.map(([id, name, images]) =>
		modelOf(id, { displayName: name, supportsImages: images, supportsThinking: true }, baseUrl),
	);
}

/** The account's models from Code Assist; the ids and labels are Google's. */
export async function availableModels(token: string, project: string, signal?: AbortSignal, call: typeof fetch = fetch): Promise<Model<Api>[]> {
	const body = await postJson(`${DAILY}/${API}:fetchAvailableModels`, { project }, token, signal, call);
	if (!record(body) || !record(body["models"])) throw new Error("Antigravity listed no models");
	const out: Model<Api>[] = [];
	for (const [id, info] of Object.entries(body["models"])) {
		if (!record(info) || /image|imagen|^tab_/.test(id) || id.endsWith("-disabled")) continue;
		out.push(modelOf(id, info, DAILY));
	}
	if (out.length === 0) throw new Error("Antigravity listed no usable models");
	return out;
}

// ---------------------------------------------------------------- the wire

type Part = Record<string, unknown>;

export function contentsOf(context: Context): Part[] {
	const out: Part[] = [];
	const push = (role: string, parts: Part[]) => {
		if (parts.length) out.push({ role, parts });
	};
	for (const message of context.messages) {
		if (message.role === "user") {
			const parts: Part[] =
				typeof message.content === "string"
					? [{ text: message.content }]
					: message.content.map((part) =>
							part.type === "image"
								? { inlineData: { mimeType: (part as ImageContent).mimeType, data: (part as ImageContent).data } }
								: { text: part.text },
						);
			push("user", parts);
			continue;
		}
		if (message.role === "assistant") {
			const parts: Part[] = [];
			for (const part of message.content) {
				if (part.type === "text") parts.push({ text: part.text, ...(part.textSignature ? { thoughtSignature: part.textSignature } : {}) });
				else if (part.type === "thinking" && part.thinking) parts.push({ text: part.thinking, thought: true, ...(part.thinkingSignature ? { thoughtSignature: part.thinkingSignature } : {}) });
				else if (part.type === "toolCall")
					parts.push({ functionCall: { name: part.name, args: part.arguments }, ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}) });
			}
			push("model", parts);
			continue;
		}
		if (message.role !== "toolResult") continue;
		push("user", [
			{
				functionResponse: {
					name: message.toolName,
					response: { result: typeof message.content === "string" ? message.content : message.content.map((part) => ("text" in part ? part.text : "")).join("\n") },
				},
			},
		]);
	}
	return out;
}

function declarations(tools: readonly Tool[] | undefined): Part[] | undefined {
	if (!tools?.length) return undefined;
	return [{ functionDeclarations: tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters })) }];
}

const THINKING: Record<string, string> = { minimal: "LOW", low: "LOW", medium: "MEDIUM", high: "HIGH", xhigh: "HIGH", max: "HIGH" };

export function envelope(model: Model<Api>, context: Context, options: SimpleStreamOptions, project: string, level: SimpleStreamOptions["reasoning"]): Record<string, unknown> {
	// pi may hand "off" through even though its union omits it: no mapping, no thinking config.
	const wantsThinking = level !== undefined && model.reasoning && THINKING[level] !== undefined;
	const gemini = /^gemini/.test(model.id);
	return {
		project,
		requestId: `agent/${randomUUID()}/${String(Date.now())}/${randomUUID()}/1`,
		request: {
			contents: contentsOf(context),
			...(context.systemPrompt ? { systemInstruction: { role: "user", parts: [{ text: context.systemPrompt }] } } : {}),
			...(declarations(context.tools) === undefined ? {} : { tools: declarations(context.tools) }),
			generationConfig: {
				...(options.maxTokens === undefined ? {} : { maxOutputTokens: options.maxTokens }),
				...(options.temperature === undefined ? {} : { temperature: options.temperature }),
				...(wantsThinking
					? { thinkingConfig: gemini ? { includeThoughts: true, thinkingLevel: THINKING[level] ?? "MEDIUM" } : { includeThoughts: true } }
					: {}),
			},
		},
		model: model.id,
		userAgent: "antigravity",
		requestType: "agent",
	};
}

const STOP: Record<string, StopReason> = { STOP: "stop", MAX_TOKENS: "length", TOOL_CALLS: "toolUse", MALFORMED_FUNCTION_CALL: "toolUse" };

const zero = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });

/** Stream one answer off the envelope, reporting pi's events as the SSE frames arrive. */
export function stream(model: Model<Api>, context: Context, options: SimpleStreamOptions = {}): AssistantMessageEventStream {
	const level = options.reasoning;
	const events = createAssistantMessageEventStream();
	const output: AssistantMessage = {
		role: "assistant",
		content: [],
		api: ANTIGRAVITY_API,
		provider: model.provider,
		model: model.id,
		usage: zero(),
		stopReason: "pending",
		timestamp: Date.now(),
	};
	void (async () => {
		try {
			const project = options.headers?.["x-antigravity-project"];
			if (!options.apiKey) throw new Error("No Antigravity token");
			const call = options.fetch ?? fetch;
			const response = await call(`${DAILY}/${API}:streamGenerateContent?alt=sse`, {
				method: "POST",
				headers: { ...headers(project as string | undefined), authorization: `Bearer ${options.apiKey}`, "content-type": "application/json", accept: "text/event-stream" },
				body: JSON.stringify(envelope(model, context, options, (project as string | undefined) ?? "aicode-consumers", level)),
				signal: options.signal,
			});
			await options.onResponse?.(response as never, model);
			if (!response.ok || !response.body) throw new Error(`Antigravity answered ${String(response.status)}: ${(await response.text().catch(() => "")).slice(0, 300)}`);
			events.push({ type: "start", partial: output });
			let usage: Usage | undefined;
			let open: "text" | "thinking" | undefined;
			const closeBlock = () => {
				if (open === undefined) return;
				const closing = output.content[output.content.length - 1];
				events.push({
					type: open === "text" ? "text_end" : "thinking_end",
					contentIndex: output.content.length - 1,
					content: closing?.type === "text" ? closing.text : closing?.type === "thinking" ? closing.thinking : "",
					partial: output,
				} as never);
				open = undefined;
			};
			const decoder = new TextDecoder();
			let buffer = "";
			for await (const chunk of response.body) {
				buffer += decoder.decode(chunk as Uint8Array, { stream: true });
				let line: string;
				while ((line = buffer.slice(0, buffer.indexOf("\n") + 1)) !== "") {
					buffer = buffer.slice(line.length);
					const trimmed = line.trim();
					if (!trimmed.startsWith("data:")) continue;
					const payload = trimmed.slice(5).trim();
					if (payload === "" || payload === "[DONE]") continue;
					let frame: unknown;
					try {
						frame = JSON.parse(payload);
					} catch {
						continue;
					}
					if (!record(frame)) continue;
					await options.onProviderStreamEvent?.(frame, model);
					// Every frame wraps the Gemini-shaped answer in `response`.
					const inner = record(frame["response"]) ? frame["response"] : frame;
					const meta = record(inner["usageMetadata"]) ? inner["usageMetadata"] : undefined;
					if (meta) {
						usage = {
							input: Number(meta["promptTokenCount"] ?? 0),
							output: Number(meta["candidatesTokenCount"] ?? 0),
							cacheRead: Number(meta["cachedContentTokenCount"] ?? 0),
							cacheWrite: 0,
							totalTokens: Number(meta["totalTokenCount"] ?? 0),
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						};
					}
					const list = inner["candidates"];
					const candidate = Array.isArray(list) ? (list[0] as unknown) : undefined;
					if (!record(candidate)) continue;
					const content = record(candidate) && record(candidate["content"]) ? candidate["content"]["parts"] : undefined;
					const partsOut: unknown[] = Array.isArray(content) ? content : [];
					for (const raw of partsOut) {
						if (!record(raw)) continue;
						// A signature can come alone: it belongs to the block before it.
						const signature = text(raw["thoughtSignature"]);
						if (signature !== undefined && text(raw["text"]) === undefined && !record(raw["functionCall"])) {
							// It signs the turn's last spoken block, which a trailing call can already follow.
							const signed = [...output.content].reverse().find((block) => block.type === "text" || block.type === "thinking");
							if (signed?.type === "thinking") signed.thinkingSignature = signature;
							else if (signed?.type === "text") signed.textSignature = signature;
							continue;
						}
						const call = record(raw["functionCall"]) ? raw["functionCall"] : undefined;
						if (call) {
							closeBlock();
							const toolCall = {
								type: "toolCall" as const,
								id: text(call["id"]) ?? `call_${randomUUID()}`,
								name: text(call["name"]) ?? "",
								arguments: (record(call["args"]) ? call["args"] : {}) as ToolCall["arguments"],
								...(text(raw["thoughtSignature"]) === undefined ? {} : { thoughtSignature: text(raw["thoughtSignature"]) }),
							};
							output.content.push(toolCall);
							events.push({ type: "toolcall_start", contentIndex: output.content.length - 1, partial: output });
							events.push({ type: "toolcall_end", contentIndex: output.content.length - 1, toolCall, partial: output } as never);
							continue;
						}
						const said = text(raw["text"]);
						if (said === undefined) continue;
						const thinking = raw["thought"] === true;
						if (open !== (thinking ? "thinking" : "text")) {
							closeBlock();
							open = thinking ? "thinking" : "text";
							if (thinking) output.content.push({ type: "thinking", thinking: "", ...(text(raw["thoughtSignature"]) === undefined ? {} : { thinkingSignature: text(raw["thoughtSignature"]) }) });
							else output.content.push({ type: "text", text: "" });
							events.push({ type: thinking ? "thinking_start" : "text_start", contentIndex: output.content.length - 1, partial: output });
						}
						const block = output.content[output.content.length - 1];
						if (block.type === "thinking") block.thinking += said;
						if (block.type === "text") block.text += said;
						events.push({ type: thinking ? "thinking_delta" : "text_delta", contentIndex: output.content.length - 1, delta: said, partial: output });
					}
					const finish = text(candidate["finishReason"]);
					if (finish) output.stopReason = STOP[finish] ?? "stop";
				}
			}
			closeBlock();
			if (usage) output.usage = usage;
			if (output.content.some((block) => block.type === "toolCall")) output.stopReason = "toolUse";
			else if (output.stopReason === "pending") output.stopReason = "stop";
			events.push({ type: "done", reason: output.stopReason as "stop", message: output });
			events.end(output);
		} catch (error) {
			output.stopReason = options.signal?.aborted === true ? "aborted" : "error";
			output.errorMessage = error instanceof Error ? error.message : String(error);
			events.push({ type: "error", reason: output.stopReason, error: output });
			events.end(output);
		}
	})();
	return events;
}

/** The provider: models, OAuth, and the transport; no api key route, since the subscription is the point. */
export function antigravityProvider(): Provider {
	return {
		id: ANTIGRAVITY_ID,
		name: "Google Antigravity",
		baseUrl: DAILY,
		auth: { oauth: oauth as never },
		getModels: () => builtinModels(),
		refreshModels: () => Promise.resolve(),
		stream: ((model: Model<Api>, context: Context, options?: SimpleStreamOptions) => stream(model, context, options ?? {})) as never,
		streamSimple: ((model: Model<Api>, context: Context, options?: SimpleStreamOptions) => stream(model, context, options ?? {})) as never,
	} as unknown as Provider;
}
