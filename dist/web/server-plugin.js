// web/server-plugin.ts
import { readFileSync as readFileSync2, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { pathToFileURL } from "node:url";

// web/accountsList.ts
function windowLabel(id, windowSeconds) {
  if (windowSeconds === 18e3) return "5h";
  if (windowSeconds === 604800) return "week";
  if (windowSeconds === 86400) return "day";
  const known = { five_hour: "5h", seven_day: "7d", weekly: "week", daily: "day", monthly: "month" };
  if (known[id] !== void 0) return known[id];
  const scoped = /^seven_day_(.+)$/.exec(id);
  if (scoped !== null) return `7d ${scoped[1].replace(/_/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase())}`;
  return id.replace(/_/g, " ");
}

// src/model-costs.ts
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
var agentDirFrom = (env = process.env) => env["PI_CODING_AGENT_DIR"] ?? join(homedir(), ".pi", "agent");
var modelsConfigPath = (dir = agentDirFrom()) => join(dir, "models.json");
var priceOf = (value) => {
  if (typeof value !== "object" || value === null) return void 0;
  const number = (key) => {
    const held = Reflect.get(value, key);
    return typeof held === "number" && Number.isFinite(held) && held >= 0 ? held : void 0;
  };
  const input = number("input");
  const output = number("output");
  if (input === void 0 || output === void 0) return void 0;
  const cacheRead = number("cacheRead");
  const cacheWrite = number("cacheWrite");
  return { input, output, ...cacheRead === void 0 ? {} : { cacheRead }, ...cacheWrite === void 0 ? {} : { cacheWrite } };
};
function pricesFromModels(dir = agentDirFrom()) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(modelsConfigPath(dir), "utf8"));
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null) return {};
  const out = {};
  const providers = Reflect.get(parsed, "providers");
  if (typeof providers !== "object" || providers === null) return out;
  for (const provider of Object.values(providers)) {
    if (typeof provider !== "object" || provider === null) continue;
    const models = Reflect.get(provider, "models");
    for (const model of Array.isArray(models) ? models : []) {
      if (typeof model !== "object" || model === null) continue;
      const id = Reflect.get(model, "id");
      const price = priceOf(Reflect.get(model, "cost"));
      if (typeof id === "string" && price !== void 0) out[id] = price;
    }
    const overrides = Reflect.get(provider, "modelOverrides");
    if (typeof overrides !== "object" || overrides === null) continue;
    for (const [id, entry] of Object.entries(overrides)) {
      if (typeof entry !== "object" || entry === null) continue;
      const base = out[id];
      const price = priceOf({ ...base ?? {}, ...Reflect.get(entry, "cost") });
      if (price !== void 0) out[id] = price;
    }
  }
  return out;
}
function declaredCost(price, tokens) {
  if (price === void 0) return void 0;
  const perMillion = (count, usd) => usd === void 0 ? 0 : count / 1e6 * usd;
  return perMillion(tokens.input, price.input) + perMillion(tokens.cacheWrite, price.cacheWrite ?? price.input) + perMillion(tokens.output, price.output) + perMillion(tokens.cacheRead, price.cacheRead ?? price.input);
}

// web/history.ts
var HOUR = 36e5;
function parseLines(text) {
  return text.split("\n").flatMap((line) => {
    if (line.trim() === "") return [];
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}
var num = (value) => typeof value === "number" && Number.isFinite(value) ? value : 0;
var str = (value) => typeof value === "string" && value !== "" ? value : void 0;
var get = (value, key) => typeof value === "object" && value !== null ? Reflect.get(value, key) : void 0;
function turnsOf(activity, gateway, rates = {}) {
  const turns = [];
  for (const line of parseLines(activity)) {
    const provider = str(get(line, "provider"));
    if (provider === void 0) continue;
    const account = str(get(line, "account"));
    const split = {
      input: num(get(line, "input")),
      output: num(get(line, "output")),
      cacheWrite: num(get(line, "cacheWrite")),
      cacheRead: num(get(line, "cacheRead"))
    };
    const model = str(get(line, "model")) ?? "unknown";
    const declared = declaredCost(rates[model], split);
    turns.push({
      at: num(get(line, "at")),
      key: account === void 0 ? provider : `${provider}/${account}`,
      provider,
      model,
      tokens: split.input + split.output + split.cacheWrite,
      cacheRead: split.cacheRead,
      cost: declared ?? num(get(line, "cost")),
      ...declared === void 0 ? {} : { declared: true, split }
    });
  }
  for (const line of parseLines(gateway)) {
    const target = str(get(line, "target"));
    if (target === void 0 || num(get(line, "status")) >= 400) continue;
    const [provider = "", account = "", ...rest] = target.split("/");
    if (provider === "") continue;
    const model = rest.join("/").replace(/:(anthropic-messages|openai-completions|openai-responses)$/, "") || "unknown";
    const estimated = get(line, "estimated") === true;
    const cacheRead = num(get(line, "cacheRead"));
    turns.push({
      at: num(get(line, "at")),
      key: account === "" ? provider : `${provider}/${account}`,
      provider,
      model,
      tokens: estimated ? 0 : Math.max(0, num(get(line, "input")) - cacheRead) + num(get(line, "output")),
      cacheRead: estimated ? 0 : cacheRead,
      cost: 0
    });
  }
  return turns;
}
function buckets(turns, end, count, size) {
  const first = end - count * size;
  const out = Array.from({ length: count }, (_, index) => ({ start: first + index * size, accounts: {}, models: {}, providers: {} }));
  const add = (into, key, turn) => {
    const spend = into[key] ??= { tokens: 0, cacheRead: 0, cost: 0, turns: 0 };
    spend.tokens += turn.tokens;
    spend.cacheRead += turn.cacheRead;
    spend.cost += turn.cost;
    spend.turns += 1;
  };
  for (const turn of turns) {
    if (turn.at < first || turn.at >= end) continue;
    const bucket = out[Math.floor((turn.at - first) / size)];
    add(bucket.accounts, turn.key, turn);
    add(bucket.models, turn.model, turn);
    add(bucket.providers, turn.provider, turn);
  }
  return out;
}
function quotaOf(text, now) {
  const since = now - 7 * 24 * HOUR;
  const byHour = /* @__PURE__ */ new Map();
  for (const line of parseLines(text)) {
    const at = num(get(line, "at"));
    const provider = str(get(line, "provider"));
    const account = str(get(line, "account"));
    const windows = get(line, "windows");
    if (at < since || provider === void 0 || account === void 0 || !Array.isArray(windows)) continue;
    for (const window of windows) {
      const raw = str(get(window, "id"));
      const used = get(window, "used");
      if (raw === void 0 || typeof used !== "number") continue;
      const seconds = get(window, "seconds");
      const id = windowLabel(raw, typeof seconds === "number" ? seconds : void 0);
      const series = `${provider}/${account}\0${id}`;
      const points = byHour.get(series) ?? /* @__PURE__ */ new Map();
      points.set(Math.floor(at / HOUR), { at, left: Math.max(0, Math.min(100, Math.round(100 - used))) });
      byHour.set(series, points);
    }
  }
  const quota = {};
  for (const [series, points] of byHour) {
    const [key, id] = series.split("\0");
    (quota[key] ??= {})[id] = [...points.values()].sort((a, b) => a.at - b.at);
  }
  return quota;
}
function historyOf(texts, now) {
  const rates = pricesFromModels();
  const turns = turnsOf(texts.activity, texts.gateway, rates);
  const end = (Math.floor(now / HOUR) + 1) * HOUR;
  return { now, hours: buckets(turns, end, 24, HOUR), days: buckets(turns, end, 7, 24 * HOUR), week: buckets(turns, end, 7 * 24, HOUR), quota: quotaOf(texts.quota, now) };
}

// web/server-plugin.ts
import { join as join2 } from "node:path";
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
function piLogins(agentDir) {
  try {
    const auth = JSON.parse(readFileSync2(join2(agentDir, "auth.json"), "utf8"));
    return new Set(Object.keys(auth));
  } catch {
    return /* @__PURE__ */ new Set();
  }
}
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
var USAGE_TIMEOUT_MS = 75e3;
async function accountsOf(run, provider, signal) {
  const { stdout, code, stderr } = await run(["account", "list", provider], signal);
  if (code !== 0) throw new Error(stderr.trim() || `account list ${provider} failed`);
  const answer = JSON.parse(stdout);
  const accounts = Array.isArray(answer.accounts) ? answer.accounts : [];
  return { ...typeof answer.active === "string" ? { active: answer.active } : {}, accounts };
}
function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync2(path, "utf8"));
  } catch {
    return void 0;
  }
}
function routingOf(agentDir, anthropic) {
  const stored = (anthropic?.accounts ?? []).map((account) => account.name);
  const pools = [];
  const poolsFile = readJsonFile(process.env["PI_MULTI_ACCOUNT_POOLS_FILE"] ?? join2(agentDir, "pi-multi-account-pools.json"));
  const poolList = typeof poolsFile === "object" && poolsFile !== null ? Reflect.get(poolsFile, "pools") : void 0;
  if (Array.isArray(poolList))
    for (const pool of poolList) {
      const name = stringField(pool, "name");
      const accounts = typeof pool === "object" && pool !== null ? Reflect.get(pool, "accounts") : void 0;
      if (name === void 0) continue;
      const active = anthropic?.active;
      const order = accounts === "all" ? active !== void 0 && stored.includes(active) ? [active, ...stored.filter((n) => n !== active)] : [...stored] : Array.isArray(accounts) ? accounts.filter((n) => typeof n === "string" && stored.includes(n)) : [];
      pools.push({ name, provider: "anthropic", order });
    }
  const routesFile = readJsonFile(join2(agentDir, "pi-multi-account-routes.json"));
  const routeList = typeof routesFile === "object" && routesFile !== null ? Reflect.get(routesFile, "routes") : void 0;
  const routes = Array.isArray(routeList) ? routeList.flatMap((route) => {
    const id = stringField(route, "id");
    const targets = typeof route === "object" && route !== null ? Reflect.get(route, "targets") : void 0;
    if (id === void 0 || !Array.isArray(targets)) return [];
    return [{
      id,
      mode: stringField(route, "mode") ?? "order",
      targets: targets.flatMap((target) => {
        const provider = stringField(target, "provider");
        const model = stringField(target, "model");
        const account = stringField(target, "account");
        return provider === void 0 || model === void 0 ? [] : [`${provider}${account === void 0 ? "" : `@${account}`}/${model}`];
      })
    }];
  }) : [];
  return { pools, routes };
}
async function list(run, agentDir, signal) {
  const now = Date.now();
  const signedIn = piLogins(agentDir);
  const states = /* @__PURE__ */ new Map();
  const families = await Promise.all(
    PROVIDERS.map(async (provider) => {
      try {
        const state = await accountsOf(run, provider, signal);
        states.set(provider, state);
        return {
          provider,
          label: LABELS[provider] ?? provider,
          active: state.active ?? null,
          // pi's own login is "no active account" in the store: it is the row that leads back from an
          // account. It says whether pi is signed in at all, so it is never a claim without a credential.
          accounts: [
            { name: "default", kind: "builtin", active: state.active === void 0, state: "builtin", signedIn: signedIn.has(provider) },
            ...state.accounts.map((account) => ({
              name: account.name,
              kind: account.kind,
              active: account.name === state.active,
              // Health is what the page colours by: an API key does not expire, an OAuth token does.
              state: account.kind === "api_key" ? "key" : account.expires === void 0 ? "unknown" : account.expires <= now ? "expired" : account.expires <= now + 15 * 6e4 ? "expiring" : "ok",
              ...account.expires === void 0 ? {} : { expiresAt: account.expires },
              ...account.key === void 0 ? {} : { key: account.key }
            }))
          ]
        };
      } catch (error) {
        return { provider, label: LABELS[provider] ?? provider, active: null, accounts: [], error: error instanceof Error ? error.message : String(error) };
      }
    })
  );
  return { families, routing: routingOf(agentDir, states.get("anthropic")), at: now };
}
function agentDirOf(env) {
  return env["PI_WEB_AGENT_DIR"] ?? agentDirFrom(env);
}
function cliPath(context) {
  return join2(context.packageRoot, "bin", "pi-multi-account.mjs");
}
function runnerFor(context) {
  return async (args, signal, timeoutMs = 2e4) => {
    const answer = await context.execFile({
      // The daemon runs Node itself; `process.execPath` is that same binary, so no PATH is assumed.
      file: process.execPath,
      args: [cliPath(context), ...args, "--agent-dir", agentDirOf(process.env)],
      signal,
      timeoutMs
    });
    if (answer.exitCode === null) throw new Error(answer.signal === null ? "the CLI ended without an exit code" : `the CLI was killed by ${answer.signal}`);
    return { stdout: answer.stdout, stderr: answer.stderr, code: answer.exitCode ?? 0 };
  };
}
function operationsFor(run, agentDir = agentDirOf({}), login = () => Promise.reject(new Error("sign-in is not available on this host")), storage = void 0) {
  const idOf = (input) => {
    const id = stringField(input, "id");
    if (id === void 0 || !/^login-\d+-\d+$/.test(id)) throw new Error("a sign-in id is needed");
    return id;
  };
  const write = (args) => async (input, { signal }) => {
    const { stdout, stderr, code } = await run(args(input), signal);
    if (code !== 0) throw new Error(stderr.trim() || "the change was refused");
    return { ok: true, message: stdout.trim() };
  };
  return {
    "accounts.list": async (_input, { signal }) => await list(run, agentDir, signal),
    // A cheap fingerprint: the page polls this and only reads the full list when it moved. The
    // store alone is not enough, since the login row's status is read from pi's own auth file.
    "accounts.revision": async () => {
      const stamp = (file) => {
        try {
          const stat = statSync(join2(agentDir, file));
          return `${String(stat.mtimeMs)}:${String(stat.size)}`;
        } catch {
          return "none";
        }
      };
      return { at: `${stamp("pi-accounts.json")}|${stamp("auth.json")}` };
    },
    // The charts: hourly and daily spend per account, and the allowance over the last week.
    "accounts.history": async () => {
      const tail = async (path) => {
        try {
          const handle = await open(path, "r");
          try {
            const { size } = await handle.stat();
            const length = Math.min(size, 8 * 1024 * 1024);
            const buffer = Buffer.alloc(length);
            await handle.read(buffer, 0, length, size - length);
            const text = buffer.toString("utf8");
            return length < size ? text.slice(text.indexOf("\n") + 1) : text;
          } finally {
            await handle.close();
          }
        } catch {
          return "";
        }
      };
      const both = async (file) => `${await tail(join2(agentDir, `${file}.1`))}
${await tail(join2(agentDir, file))}`;
      return historyOf(
        { activity: await both("pi-multi-account-activity.jsonl"), gateway: await tail(join2(agentDir, "pi-multi-account-usage.jsonl")), quota: await both("pi-multi-account-quota.jsonl") },
        Date.now()
      );
    },
    // Sign-in runs in the daemon; the page starts it, reads where it stands, answers, or cancels.
    "accounts.login.start": async (input) => {
      const mode = stringField(input, "mode");
      if (mode !== "add" && mode !== "renew") throw new Error('mode is "add" or "renew"');
      return await (await login()).startLogin({ provider: providerOf(input), name: nameOf(input), mode, agentDir });
    },
    "accounts.login.state": async (input) => (await login()).loginState(idOf(input)),
    "accounts.login.answer": async (input) => {
      const text = stringField(input, "text");
      if (text === void 0 || text.length > 8192) throw new Error("an answer is needed");
      return (await login()).answerLogin(idOf(input), text);
    },
    "accounts.login.cancel": async (input) => (await login()).cancelLogin(idOf(input)),
    // The saved chart view. Explicit saves only: a page opened elsewhere must not change the view
    // this one loads with.
    "accounts.view.read": async () => await storage?.read("view") ?? null,
    "accounts.view.save": async (input) => {
      const view = savedViewOf(input);
      await storage?.write("view", view);
      return view;
    },
    "accounts.view.reset": async () => {
      await storage?.remove("view");
      return null;
    },
    // Declared prices come from pi's own models.json, so the page only reads them.
    "accounts.rates.read": async () => pricesFromModels(agentDir),
    "accounts.activate": write((input) => ["account", "activate", providerOf(input), nameOf(input)]),
    "accounts.remove": async (input, { signal }) => {
      const provider = providerOf(input);
      const name = nameOf(input);
      const answer = await write((value) => ["account", "remove", providerOf(value), nameOf(value)])(input, { signal });
      const key = usageKey(agentDir, provider, name);
      usageCache.delete(key);
      usageRetryAfter.delete(key);
      return answer;
    },
    // Every subscription at once (no provider), one provider's, or one account's.
    "accounts.usage": async (input, { signal }) => {
      const provider = stringField(input, "provider") === void 0 ? void 0 : providerOf(input);
      const name = provider === void 0 || stringField(input, "name") === void 0 ? void 0 : nameOf(input);
      const answer = await readUsage(run, agentDir, provider, name, signal);
      if (answer === void 0) return [];
      const entries = Array.isArray(answer) ? answer : [answer];
      const failed = entries.filter((entry) => typeof entry === "object" && entry !== null && Reflect.get(entry, "error") !== void 0 && Reflect.get(entry, "windows")?.length === 0);
      if (entries.length > 0 && failed.length === entries.length) throw new Error(String(Reflect.get(failed[0], "error")));
      return answer;
    }
  };
}
var VIEWS = ["bars", "stacked", "heatmap"];
var METRICS = ["tokens", "cost"];
var SCALES = ["hours", "days", "week"];
var DIMENSIONS = ["accounts", "models", "providers"];
function savedViewOf(input) {
  const value = input ?? {};
  const pick = (field, options, fallback) => options.includes(value[field]) ? value[field] : fallback;
  return {
    view: pick("view", VIEWS, "stacked"),
    metric: pick("metric", METRICS, "tokens"),
    scale: pick("scale", SCALES, "hours"),
    dimension: pick("dimension", DIMENSIONS, "accounts")
  };
}
var USAGE_FRESH_MS = 6e4;
var USAGE_BLIND_BACKOFF_MS = 5 * 6e4;
var usageCache = /* @__PURE__ */ new Map();
var usageRetryAfter = /* @__PURE__ */ new Map();
var usageQueue = Promise.resolve();
var usageKey = (agentDir, provider, account) => `${agentDir}\0${provider}\0${account}`;
function resetUsageCacheForTesting() {
  usageCache.clear();
  usageRetryAfter.clear();
}
async function readUsage(run, agentDir, provider, name, signal) {
  const queued = (task) => {
    const next = usageQueue.then(task, task);
    usageQueue = next.catch(() => void 0);
    return next;
  };
  if (provider === void 0 || name === void 0) return await queued(() => invokeUsage(run, agentDir, provider, name, signal));
  return await queued(async () => {
    const key = usageKey(agentDir, provider, name);
    const cached = usageCache.get(key);
    const retryAt = usageRetryAfter.get(key);
    if (retryAt !== void 0 && Date.now() < retryAt) {
      const wait = `${String(Math.ceil((retryAt - Date.now()) / 1e3))}s`;
      if (cached !== void 0) {
        const previous = cached.value;
        return [{ ...cached.value, ...previous.error === void 0 ? {} : { error: `${previous.error}, retry in ${wait}` } }];
      }
      return [{ provider, account: name, windows: [], error: `HTTP 429, retry in ${wait}` }];
    }
    if (cached !== void 0 && Date.now() - cached.at < USAGE_FRESH_MS) return [cached.value];
    const answer = await invokeUsage(run, agentDir, provider, name, signal);
    if (answer === void 0) return void 0;
    const single = Array.isArray(answer) ? answer[0] : void 0;
    if (single !== void 0 && typeof single === "object" && single !== null) {
      const waitS = Number(Reflect.get(single, "retryAfterS"));
      if (Number.isFinite(waitS) && waitS > 0) usageRetryAfter.set(key, Date.now() + waitS * 1e3);
      else usageRetryAfter.delete(key);
      usageCache.set(key, { at: Date.now(), value: single });
    }
    return answer;
  });
}
async function invokeUsage(run, agentDir, provider, name, signal) {
  const { stdout, stderr, code } = await run(["usage", ...provider === void 0 ? [] : [provider], ...name === void 0 ? [] : [name], "--json"], signal, USAGE_TIMEOUT_MS);
  if (code !== 0 && /no OAuth account/.test(stderr)) return void 0;
  if (code !== 0) {
    const rate = /HTTP 429/u.test(stderr);
    return [{
      provider: provider ?? "",
      account: name ?? "",
      windows: [],
      error: stderr.trim() || "usage could not be read",
      ...rate ? { retryAfterS: USAGE_BLIND_BACKOFF_MS / 1e3 } : {}
    }];
  }
  return JSON.parse(stdout);
}
var SAMPLE_EVERY_MS = 15 * 6e4;
var sampler;
function startQuotaSampler(run, agentDir) {
  if (sampler !== void 0) clearInterval(sampler);
  sampler = setInterval(() => {
    const controller = new AbortController();
    void readUsage(run, agentDir, void 0, void 0, controller.signal).catch(() => void 0);
  }, SAMPLE_EVERY_MS);
  sampler.unref?.();
}
var plugin = {
  apiVersion: 1,
  name: "Account manager",
  activate: (context) => {
    const run = runnerFor(context);
    startQuotaSampler(run, agentDirOf(process.env));
    let loaded;
    const login = () => loaded ??= import(pathToFileURL(join2(context.packageRoot, "dist", "cli.js")).href).catch((error) => {
      loaded = void 0;
      throw error;
    });
    return { operations: operationsFor(run, agentDirOf(process.env), login, context.storage) };
  }
};
var server_plugin_default = plugin;
export {
  PROVIDERS,
  SAMPLE_EVERY_MS,
  USAGE_FRESH_MS,
  USAGE_TIMEOUT_MS,
  agentDirOf,
  server_plugin_default as default,
  operationsFor,
  resetUsageCacheForTesting,
  routingOf,
  savedViewOf
};
