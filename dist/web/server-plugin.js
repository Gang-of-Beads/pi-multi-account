// web/server-plugin.ts
import { homedir } from "node:os";
import { join } from "node:path";
var PROVIDERS = ["anthropic", "openai-codex", "xai", "github-copilot", "kimi-coding", "meta", "openai", "openrouter", "radius", "google-antigravity"];
var LABELS = {
  anthropic: "Anthropic",
  "openai-codex": "ChatGPT / Codex",
  xai: "xAI",
  "github-copilot": "GitHub Copilot",
  openai: "OpenAI",
  openrouter: "OpenRouter",
  "kimi-coding": "Kimi Coding",
  meta: "Meta",
  radius: "Radius",
  "google-antigravity": "Google Antigravity (retired)"
};
var NAME = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/;
function stringField(input, key) {
  const value = typeof input === "object" && input !== null ? Reflect.get(input, key) : void 0;
  return typeof value === "string" ? value : void 0;
}
function providerOf(input) {
  const provider = stringField(input, "provider") ?? "";
  if (!PROVIDERS.includes(provider)) throw new Error(`unknown provider "${provider}"`);
  return provider;
}
function nameOf(input) {
  const name = stringField(input, "name") ?? "";
  if (!NAME.test(name)) throw new Error("an account name is needed");
  return name;
}
async function accountsOf(run, provider, signal) {
  const { stdout, code, stderr } = await run(["account", "list", provider], signal);
  if (code !== 0) throw new Error(stderr.trim() || `account list ${provider} failed`);
  const answer = JSON.parse(stdout);
  const accounts = Array.isArray(answer.accounts) ? answer.accounts : [];
  return { ...typeof answer.active === "string" ? { active: answer.active } : {}, accounts };
}
async function list(run, signal) {
  const now = Date.now();
  const families = await Promise.all(
    PROVIDERS.map(async (provider) => {
      try {
        const state = await accountsOf(run, provider, signal);
        return {
          provider,
          label: LABELS[provider] ?? provider,
          active: state.active ?? null,
          // pi's own login is "no active account" in the store: it belongs in the row list as the
          // way back from an account, and only where there is an account to come back from.
          accounts: (state.accounts.length === 0 ? [] : [{ name: "default", kind: "builtin", active: state.active === void 0, state: "builtin" }]).concat(state.accounts.map((account) => ({
            name: account.name,
            kind: account.kind,
            active: account.name === state.active,
            // Health is what the page colours by: an API key does not expire, an OAuth token does.
            state: account.kind === "api_key" ? "key" : account.expires === void 0 ? "unknown" : account.expires <= now ? "expired" : account.expires <= now + 15 * 6e4 ? "expiring" : "ok",
            ...account.expires === void 0 ? {} : { expiresAt: account.expires },
            ...account.key === void 0 ? {} : { key: account.key }
          })))
        };
      } catch (error) {
        return { provider, label: LABELS[provider] ?? provider, active: null, accounts: [], error: error instanceof Error ? error.message : String(error) };
      }
    })
  );
  return { families, at: now };
}
function agentDirOf(env) {
  if (env["PI_CODING_AGENT_DIR"]) return env["PI_CODING_AGENT_DIR"];
  if (env["PI_WEB_AGENT_DIR"]) return env["PI_WEB_AGENT_DIR"];
  return join(homedir(), ".pi", "agent");
}
function cliPath(context) {
  return join(context.packageRoot, "bin", "pi-multi-account.mjs");
}
function runnerFor(context) {
  return async (args, signal) => {
    const answer = await context.execFile({
      // The daemon runs Node itself; `process.execPath` is that same binary, so no PATH is assumed.
      file: process.execPath,
      args: [cliPath(context), ...args, "--agent-dir", agentDirOf(process.env)],
      signal,
      timeoutMs: 2e4
    });
    if (answer.exitCode === null) throw new Error(answer.signal === null ? "the CLI ended without an exit code" : `the CLI was killed by ${answer.signal}`);
    return { stdout: answer.stdout, stderr: answer.stderr, code: answer.exitCode ?? 0 };
  };
}
function operationsFor(run) {
  const write = (args) => async (input, { signal }) => {
    const { stdout, stderr, code } = await run(args(input), signal);
    if (code !== 0) throw new Error(stderr.trim() || "the change was refused");
    return { ok: true, message: stdout.trim() };
  };
  return {
    "accounts.list": async (_input, { signal }) => await list(run, signal),
    "accounts.activate": write((input) => ["account", "activate", providerOf(input), nameOf(input)]),
    "accounts.remove": write((input) => ["account", "remove", providerOf(input), nameOf(input)]),
    "accounts.usage": async (input, { signal }) => {
      const provider = providerOf(input);
      const name = nameOf(input);
      const { stdout, stderr, code } = await run(["usage", provider, name, "--json"], signal);
      if (code !== 0) throw new Error(stderr.trim() || "usage could not be read");
      return JSON.parse(stdout);
    }
  };
}
var plugin = {
  apiVersion: 1,
  name: "Account manager",
  activate: (context) => ({ operations: operationsFor(runnerFor(context)) })
};
var server_plugin_default = plugin;
export {
  PROVIDERS,
  agentDirOf,
  server_plugin_default as default,
  operationsFor
};
