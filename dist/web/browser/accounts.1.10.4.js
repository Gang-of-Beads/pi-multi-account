// src/core/account-ids.ts
var ACTIVE = { anthropic: "anthropic", "openai-codex": "codex", xai: "xai", "github-copilot": "copilot" };
var activeProviderId = (provider) => ACTIVE[provider] ?? provider;
var accountProviderId = (provider, account) => {
  const id = `${activeProviderId(provider)}-${account}`;
  return id === "openai-codex" ? "openai-codex-account" : id;
};

// web/accountsList.ts
var CHANNELS = {
  list: "accounts.list",
  activate: "accounts.activate",
  remove: "accounts.remove",
  usage: "accounts.usage",
  loginStart: "accounts.login.start",
  loginState: "accounts.login.state",
  loginAnswer: "accounts.login.answer",
  loginCancel: "accounts.login.cancel",
  /** Hourly and daily spend per account, and the allowance over the last week. */
  history: "accounts.history",
  /** A fingerprint of the store, so an open page notices a change made elsewhere. */
  revision: "accounts.revision",
  /** The saved chart view: read once, saved and reset by the reader. */
  viewRead: "accounts.view.read",
  viewSave: "accounts.view.save",
  viewReset: "accounts.view.reset",
  ratesRead: "accounts.rates.read",
  reorder: "accounts.reorder",
  /** Let a pool begin with the first account of its order again. */
  restart: "accounts.restart"
  /** Prices are read from pi's models.json; the page no longer writes them. */
};
var SIGNIN_PROVIDERS = /* @__PURE__ */ new Set(["anthropic", "openai-codex", "xai", "github-copilot", "kimi-coding", "meta", "openai", "openrouter"]);
var USAGE_PROVIDERS = /* @__PURE__ */ new Set(["anthropic", "openai-codex", "xai"]);
var RETIRED = /* @__PURE__ */ new Set(["google-antigravity"]);
function windowKind(id) {
  if (/^(extra_usage|on_demand)$/.test(id)) return "overage";
  if (/^seven_day_.+/.test(id)) return "model";
  return "account";
}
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
function resetWords(now, resetAt) {
  const minutes = Math.max(0, Math.round((resetAt * 1e3 - now) / 6e4));
  if (minutes < 60) return `resets in ${String(minutes)} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `resets in ${String(hours)} h`;
  return `resets in ${String(Math.round(hours / 24))} d`;
}
function usageWords(now, usage) {
  if (usage === void 0) return void 0;
  if (usage.kind === "loading") return "reading usage\u2026";
  if (usage.kind === "failed") return /invalid_grant/.test(usage.error) ? "refresh refused" : usage.error;
  if (usage.windows.length === 0) return "no allowance reported";
  const rank = { account: 0, model: 1, overage: 2 };
  const said = /* @__PURE__ */ new Map();
  for (const { label, leftPercent, resetAt } of [...usage.windows].sort((a, b) => rank[a.kind ?? "account"] - rank[b.kind ?? "account"])) {
    const state = leftPercent > 0 ? `${String(leftPercent)}% left` : `used up${resetAt === void 0 ? "" : `, ${resetWords(now, resetAt)}`}`;
    const key = leftPercent > 0 ? `${label} ${state}` : state;
    said.set(key, [...said.get(key) ?? [], ...leftPercent > 0 ? [] : [label]]);
  }
  return [...said].map(([state, spent]) => spent.length === 0 ? state : `${spent.join(" and ")} ${state}`).join(" \xB7 ");
}
var CONDITIONS = {
  ready: { label: "ready", tone: "good", serves: "good" },
  low: { label: "nearly used up", tone: "attention", tag: "low", serves: "good" },
  paid: { label: "on extra usage", tone: "attention", tag: "extra", serves: "good" },
  spent: { label: "limit reached", tone: "attention", tag: "limit", serves: "problem" },
  // A 429 from the allowance endpoint does not prove that inference is blocked.
  throttled: { label: "rate limited", tone: "attention", tag: "rate-limited", serves: "neutral" },
  // Signing in is the whole repair, whatever the refusal looked like.
  refused: { label: "needs sign-in", tone: "problem", tag: "sign-in", serves: "attention" },
  // OpenAI's tokens last an hour, and the next request renews one that ran out.
  lapsed: { label: "renews on use", tone: "neutral", serves: "good" },
  unread: { label: "unknown", tone: "neutral", tag: "unknown", serves: "neutral" },
  key: { label: "API key", tone: "neutral", serves: "good" },
  login: { label: "pi login", tone: "neutral", serves: "good" },
  signedOut: { label: "not signed in", tone: "attention", tag: "not signed in", serves: "attention" }
};
var LOW_PERCENT = 10;
function conditionFromUsage(usage) {
  if (usage === void 0 || usage.kind === "loading") return void 0;
  if (usage.kind === "failed") return /invalid_grant|HTTP 40[13]/i.test(usage.error) ? "refused" : /HTTP 429/i.test(usage.error) ? "throttled" : void 0;
  const left = Math.min(...usage.windows.filter((window) => (window.kind ?? "account") === "account").map((window) => window.leftPercent));
  if (left === 0) return usage.windows.some((window) => window.kind === "overage" && window.leftPercent > 0) ? "paid" : "spent";
  return left <= LOW_PERCENT ? "low" : void 0;
}
function conditionOf(account, usage) {
  if (account.kind === "builtin") return account.signedIn === true ? "login" : "signedOut";
  if (account.kind === "api_key") return "key";
  return conditionFromUsage(usage) ?? (account.state === "refused" ? "refused" : account.state === "expired" ? "lapsed" : account.state === "unknown" ? "unread" : "ready");
}
function statusOf(condition) {
  const { label, tone } = CONDITIONS[condition];
  return { label, tone };
}
function placeWords(n) {
  if (n === 1) return "tried first";
  const tail = n % 10 === 1 && n % 100 !== 11 ? "st" : n % 10 === 2 && n % 100 !== 12 ? "nd" : n % 10 === 3 && n % 100 !== 13 ? "rd" : "th";
  return `${String(n)}${tail} in fallback`;
}
var CHATGPT_USAGE = "https://chatgpt.com/settings/usage";
function accountRow(provider, account, now, controls, place, canUse) {
  const key = `${provider}/${account.name}`;
  const usage = account.kind === "oauth" ? controls.usage(provider, account.name) : void 0;
  const condition = conditionOf(account, usage);
  const detail = [
    place,
    usageWords(now, usage) ?? controls.activity(provider, account.name),
    account.key === void 0 ? void 0 : `key ${account.key}`,
    controls.note(provider, account.name)
  ].filter((part) => part !== void 0 && part !== "").join(" \xB7 ");
  const busy = controls.busy(key);
  const off = busy ? { disabled: true } : {};
  const signsIn = account.kind === "oauth" && SIGNIN_PROVIDERS.has(provider);
  const buttons = [
    ...canUse ? [{ id: "use", label: "Use", primary: true, ...off, run: () => {
      controls.activate(provider, account.name);
    } }] : [],
    // The way back for a refused credential, kept under the same name and place in the fallback.
    ...signsIn ? [{ id: "signin", label: "Sign in again", primary: condition === "refused", ...off, run: () => {
      controls.signIn(provider, account.name);
    } }] : [],
    ...provider === "openai" && account.kind === "oauth" ? [{ id: "usage", label: "Usage on ChatGPT", run: { href: CHATGPT_USAGE } }, { id: "codex-signin", label: "Add ChatGPT / Codex account", run: () => {
      controls.signIn("openai-codex");
    } }] : [],
    // pi's own login has no stored entry to forget.
    ...account.kind === "builtin" ? [] : [{ id: "remove", label: "Remove", tone: "danger", ...off, run: () => {
      controls.remove(provider, account.name);
    } }]
  ];
  const signing = controls.login();
  const mine = signing !== void 0 && signing.mode === "renew" && signing.provider === provider && signing.name === account.name && account.kind !== "builtin";
  return {
    id: key,
    title: `${account.kind === "builtin" ? "pi login" : account.name}`,
    status: mine ? signing.status : busy ? { label: "working\u2026", tone: "neutral" } : statusOf(condition),
    ...detail === "" ? {} : { detail },
    expansion: {
      expanded: mine || controls.expanded(key),
      onToggle: () => {
        controls.toggle(key);
      },
      body: () => mine ? controls.loginBody() : controls.body(key, provider, account.name, buttons)
    }
  };
}
function looksLikeOAuthAnswer(value) {
  const text = value.trim();
  if (/^https?:\/\/\S+[?&#]code=[^\s&#]+/i.test(text)) return true;
  return /^[^\s#]{4,}[#?][^\s#]{2,}$/.test(text);
}
function availability(tones) {
  if (tones.includes("good")) return "good";
  if (tones.includes("attention")) return "attention";
  return tones.includes("problem") || tones.length === 0 ? "problem" : "neutral";
}
var storedOf = (family) => (family?.accounts ?? []).filter((account) => account.kind !== "builtin");
function billedTo(tried, order) {
  const next = tried.find(({ serves }) => serves === "good" || serves === "neutral");
  if (next?.condition === "paid") return next;
  const before = next?.condition === "key" ? order.slice(0, order.indexOf(next.name)) : [];
  return tried.some(({ name, condition }) => condition !== "key" && before.includes(name)) ? next : void 0;
}
function routingRows(families, routing, controls) {
  const rows = [];
  const serving = [];
  const pools = [...routing.pools].sort((a, b) => Number(b.name === b.provider) - Number(a.name === a.provider));
  const signatureOf = (pool) => pool.all !== true && controls.expanded(`order:${pool.name}`) ? pool.name : [pool.provider, pool.all === true ? "all" : "", ...pool.order, "", ...pool.tried ?? []].join("\0");
  const drawn = /* @__PURE__ */ new Set();
  for (const pool of pools) {
    const signature = signatureOf(pool);
    if (pool.order.length > 0 && drawn.has(signature)) continue;
    drawn.add(signature);
    const family = families.find((candidate) => candidate.provider === pool.provider);
    const members = (pool.tried ?? pool.order).map((name) => {
      const account = storedOf(family).find((candidate) => candidate.name === name);
      const condition = account && conditionOf(account, controls.usage(pool.provider, name));
      return { name, condition, ...condition === void 0 ? { serves: "problem", tag: void 0 } : CONDITIONS[condition] };
    });
    const tone = availability(members.map(({ serves }) => serves));
    const ready = members.filter(({ serves }) => serves === "good").length;
    const aliases = pool.order.length === 0 ? [] : pools.filter((other) => other !== pool && signatureOf(other) === signature).map((other) => other.name);
    const note = controls.note("order", pool.name);
    serving.push({ names: [pool.name, ...aliases].map((name) => `${name}/*`), tone, billed: billedTo(members, pool.order) });
    rows.push({
      id: `pool:${pool.name}`,
      title: `${pool.name}/*`,
      detail: [
        // Each member says what keeps it from answering, or that it costs money, so the chain is readable without opening rows.
        pool.order.length === 0 ? "no account to try" : members.map(({ name, tag }) => tag === void 0 ? name : `${name} (${tag})`).join(" \u2192 "),
        ...aliases.length === 0 ? [] : [`also ${aliases.map((name) => `${name}/*`).join(", ")}`],
        ...note === void 0 ? [] : [note]
      ].join(" \xB7 "),
      expansion: {
        expanded: controls.expanded(`order:${pool.name}`),
        onToggle: () => {
          controls.toggle(`order:${pool.name}`);
        },
        body: () => controls.orderBody(pool, [pool.name, ...aliases])
      },
      status: {
        tone,
        label: pool.order.length === 0 ? "empty" : tone === "neutral" ? "unknown" : ready === 0 ? tone === "attention" ? "sign-in to serve" : "none usable" : ready < pool.order.length ? `${String(ready)} of ${String(pool.order.length)} usable` : pool.order.length === 1 ? "1 account, no fallback" : `${String(pool.order.length)} accounts, fails over`
      }
    });
  }
  for (const family of families) {
    const stored = storedOf(family);
    if (stored.length === 0 || RETIRED.has(family.provider) || routing.pools.some((pool) => pool.name === family.provider)) continue;
    const answers = stored.find((account) => account.active) ?? family.accounts.find((account) => account.kind === "builtin") ?? stored[0];
    const condition = conditionOf(answers, controls.usage(family.provider, answers.name));
    const { serves } = CONDITIONS[condition];
    serving.push({ names: [family.label], tone: serves, ...condition === "paid" ? { billed: { name: answers.name, condition, serves } } : {} });
  }
  for (const route of routing.routes)
    rows.push({
      id: `route:${route.id}`,
      title: `pma/${route.id}`,
      detail: route.targets.join(" \u2192 "),
      value: route.mode === "order" ? "route" : route.mode
    });
  return { rows, serving };
}
var VERDICTS = [
  ["refused", "needs signing in", "need signing in"],
  ["paid", "is on paid extra usage", "are on paid extra usage"],
  ["spent", "is at its limit", "are at their limit"],
  ["low", "is nearly used up", "are nearly used up"]
];
function verdictRow(families, serving, controls) {
  const overall = availability(serving.map(({ tone }) => tone));
  const stored = families.flatMap((family) => storedOf(family).map((account) => ({
    provider: family.provider,
    account: account.name,
    name: `${family.label} ${account.name}`,
    condition: conditionOf(account, controls.usage(family.provider, account.name))
  })));
  const lines = VERDICTS.flatMap(([condition, one, many]) => {
    const which = stored.filter((account) => account.condition === condition);
    return which.length === 0 ? [] : [which.length === 1 ? `${which[0].name} ${one}` : `${String(which.length)} accounts ${many}`];
  });
  const refused = stored.find(({ condition }) => condition === "refused");
  const blocked = serving.filter(({ tone }) => tone === "problem" || tone === "attention" && refused === void 0).flatMap(({ names }) => names);
  const keyed = serving.filter(({ billed }) => billed?.condition === "key");
  const onKey = keyed.flatMap(({ names }) => names);
  lines.splice(
    refused === void 0 ? 0 : 1,
    0,
    ...blocked.length === 0 ? [] : [blocked.length === 1 ? `${blocked[0]} cannot answer` : `${String(blocked.length)} providers cannot answer`],
    ...onKey.length === 0 ? [] : [`${onKey.join(" and ")} ${onKey.length === 1 ? "is" : "are"} billed to the API key ${[...new Set(keyed.map(({ billed }) => billed.name))].join(" and ")}`]
  );
  return {
    id: "verdict:line",
    title: lines[0] ?? (overall === "problem" ? "No account can answer" : serving.some(({ tone }) => tone === "neutral") ? "Availability unknown" : "Every account can answer"),
    ...lines.length < 2 ? {} : { detail: lines.slice(1).join(" \xB7 ") },
    status: overall === "problem" ? { tone: overall, label: "unavailable" } : overall === "attention" ? { tone: overall, label: "needs sign-in" } : overall === "neutral" ? { tone: overall, label: "unknown" } : serving.some(({ billed }) => billed !== void 0) ? { tone: "attention", label: "costs extra" } : { tone: overall, label: lines.length > 0 ? "still serving" : "ok" },
    ...refused === void 0 ? {} : { action: { label: "Sign in", primary: true, run: () => {
      controls.signIn(refused.provider, refused.account);
    } } }
  };
}
function accountsListModel(families, now, controls, readState = { reading: false, failed: false }, routing = { pools: [], routes: [] }) {
  const groups = [];
  const signing = controls.login();
  const anyStored = families.some((family) => storedOf(family).length > 0);
  const { rows: routes, serving } = routingRows(families, routing, controls);
  if (anyStored)
    groups.push({
      id: "verdict",
      heading: "Accounts",
      // One refresh for every allowance on the page: they are read in one call anyway.
      headingAction: { id: "usage:refresh", label: controls.readingUsage() ? "Reading\u2026" : "Refresh usage", disabled: controls.readingUsage(), run: () => {
        controls.refreshUsage();
      } },
      rows: [verdictRow(families, serving, controls)]
    });
  if (routes.length > 0) groups.push({ id: "routing", heading: "How requests are served", rows: routes });
  if (anyStored) {
    const summary = controls.spendSummary();
    groups.push({
      id: "usage",
      heading: "Spend",
      rows: [{
        id: "usage:chart",
        title: summary === void 0 ? "Usage" : `Last ${summary.window}`,
        detail: summary?.line ?? "reading\u2026",
        expansion: { expanded: controls.expanded("usage:chart"), onToggle: () => {
          controls.toggle("usage:chart");
        }, body: () => controls.spendChart() }
      }]
    });
  }
  const loginsOnly = [];
  const notSetUp = [];
  const canAdd = [];
  const offers = [];
  for (const family of families) {
    const stored = storedOf(family);
    const login = family.accounts.find((account) => account.kind === "builtin");
    if (stored.length === 0) {
      const flow = signing !== void 0 && signing.provider === family.provider ? { status: signing.status, expansion: { expanded: true, onToggle: () => void 0, body: () => controls.loginBody() } } : void 0;
      const add = flow ?? (SIGNIN_PROVIDERS.has(family.provider) ? { action: { label: "Add account", run: () => {
        controls.signIn(family.provider);
      } } } : {});
      if (login?.signedIn === true) loginsOnly.push({ id: `${family.provider}/default`, title: family.label, status: { label: "pi login", tone: "neutral" }, ...add });
      else if (RETIRED.has(family.provider)) continue;
      else if (flow !== void 0 || family.provider === "openai-codex") canAdd.push({ id: `${family.provider}/add`, title: family.label, ...family.provider === "openai-codex" ? { detail: "Separate from OpenAI; existing accounts are kept." } : {}, ...add });
      else if ("action" in add) offers.push({ provider: family.provider, label: family.label });
      else notSetUp.push(family.label);
      continue;
    }
    const pool = routing.pools.find((candidate) => candidate.name === family.provider);
    const order = pool?.order ?? [];
    const tried = pool?.tried ?? order;
    const sorted = [...stored].sort((a, b) => {
      const ia = order.indexOf(a.name);
      const ib = order.indexOf(b.name);
      if (ia !== ib) return (ia === -1 ? Infinity : ia) - (ib === -1 ? Infinity : ib);
      return Number(b.active) - Number(a.active);
    });
    const adding = signing !== void 0 && signing.mode === "add" && signing.provider === family.provider;
    const place = (account) => pool !== void 0 ? tried.length > 1 && tried.includes(account.name) ? placeWords(tried.indexOf(account.name) + 1) : void 0 : account.active && sorted.length > 1 ? "in use" : void 0;
    const canUse = (account) => pool === void 0 && !account.active && (account.kind !== "builtin" || account.signedIn === true);
    const rows = [
      ...sorted.map((account) => accountRow(family.provider, account, now, controls, place(account), canUse(account))),
      // A new account being signed in sits with its provider's accounts, where "Add account" was pressed.
      ...adding ? [{ id: `${family.provider}/new`, title: signing.name ?? "New account", status: signing.status, expansion: { expanded: true, onToggle: () => void 0, body: () => controls.loginBody() } }] : [],
      ...login !== void 0 && (login.signedIn === true || login.active) ? [accountRow(family.provider, login, now, controls, login.active ? "in use" : void 0, canUse(login))] : []
    ];
    groups.push({
      id: family.provider,
      heading: family.label,
      rows,
      ...SIGNIN_PROVIDERS.has(family.provider) ? { headingAction: { id: `add:${family.provider}`, label: "Add account", disabled: adding, run: () => {
        controls.signIn(family.provider);
      } } } : {}
    });
  }
  if (loginsOnly.length > 0) groups.push({ id: "logins", heading: "pi's own logins", rows: loginsOnly });
  if (offers.length > 0)
    canAdd.push({
      id: "add:providers",
      title: `${String(offers.length)} not set up`,
      detail: offers.map((offer) => offer.label).join(", "),
      expansion: {
        expanded: controls.expanded("add:providers"),
        onToggle: () => {
          controls.toggle("add:providers");
        },
        body: () => controls.body("add:providers", "", "", offers.map((offer) => ({ id: offer.provider, label: `Sign in to ${offer.label}`, run: () => {
          controls.signIn(offer.provider);
        } })))
      }
    });
  if (canAdd.length > 0) groups.push({ id: "add", heading: "Other providers", rows: canAdd });
  const example = families.find((family) => storedOf(family).length > 0);
  return {
    // A failed read keeps what it found and says so; an empty one names the way out.
    read: readState.failed ? "failed" : readState.reading ? "reading" : "ready",
    words: {
      empty: "No accounts on this machine yet.",
      reading: readState.cachedAt === void 0 ? "Reading the accounts\u2026" : `Showing the last read from ${new Date(readState.cachedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}; reading again\u2026`,
      failed: readState.cachedAt === void 0 ? "The accounts could not be read." : "The last read failed; what an earlier read found is still shown.",
      stale: "The last read failed; what an earlier read found is still shown."
    },
    groups,
    notes: [
      ...notSetUp.length > 0 ? [`${notSetUp.join(", ")}: not set up; ${notSetUp.length === 1 ? "it signs" : "they sign"} in from a session's /accounts.`] : [],
      ...example === void 0 ? ["No accounts on this machine yet. Sign one in from its provider's row."] : [`Every account is also a provider of its own in /model, such as ${accountProviderId(example.provider, storedOf(example)[0].name)}.`]
    ]
  };
}

// web/charts.ts
var by = (dimension) => (bucket) => bucket[dimension] ?? {};
var PALETTE = ["#52a8ff", "#4ac26b", "#f5b544", "#bf7af0", "#f75f8f", "#0ac7b4", "#ff990a", "#8f8f8f"];
var NEUTRAL = "color-mix(in srgb, var(--pi-text) 78%, transparent)";
var TRACK = "color-mix(in srgb, var(--pi-text) 10%, transparent)";
var colourOf = (index) => PALETTE[index % PALETTE.length];
function compact(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k`;
  return String(Math.round(n));
}
function money(n) {
  return n === 0 ? "$0" : n < 0.01 ? "<$0.01" : `$${n.toFixed(n < 10 ? 2 : 0)}`;
}
function seriesOf(buckets, pick = by("accounts")) {
  const totals = /* @__PURE__ */ new Map();
  for (const bucket of buckets) for (const [key, spend] of Object.entries(pick(bucket))) totals.set(key, (totals.get(key) ?? 0) + spend.tokens);
  return [...totals].filter(([, tokens]) => tokens > 0).sort((a, b) => b[1] - a[1]).map(([key]) => key);
}
function stackedBars(buckets, series, width, height, pick = by("accounts")) {
  const totals = buckets.map((bucket) => series.reduce((sum, key) => sum + (pick(bucket)[key]?.tokens ?? 0), 0));
  const max = Math.max(0, ...totals);
  const slot = buckets.length === 0 ? 0 : width / buckets.length;
  const bar = Math.max(1, slot * 0.62);
  const rects = [];
  if (max === 0) return { rects, max };
  buckets.forEach((bucket, column) => {
    let top = height;
    series.forEach((key, index) => {
      const tokens = pick(bucket)[key]?.tokens ?? 0;
      if (tokens <= 0) return;
      const h = tokens / max * height;
      top -= h;
      rects.push({ series: index, x: column * slot + (slot - bar) / 2, y: Math.max(0, top), width: bar, height: Math.min(h, top + h) });
    });
  });
  return { rects, max };
}
function quotaPath(points, from, to, width, height) {
  const span = Math.max(1, to - from);
  return points.filter((point) => point.at >= from && point.at <= to).map((point) => `${((point.at - from) / span * width).toFixed(1)},${(height - 3 - point.left / 100 * (height - 6)).toFixed(1)}`).join(" ");
}
function quotaWindow(quota, now) {
  const weekAgo = now - 7 * 24 * 36e5;
  const lines = Object.entries(quota ?? {}).map(([id, points]) => [id, points.filter((point) => point.at >= weekAgo)]).filter(([, points]) => points.length > 1 && points.at(-1).at - points[0].at >= 30 * 6e4);
  const first = Math.min(...lines.map(([, points]) => points[0].at), now);
  return { from: Math.max(weekAgo, Math.min(first, now - 6 * 36e5)), lines };
}
function valueAt(points, at) {
  let value;
  for (const point of points) {
    if (point.at > at) break;
    value = point.left;
  }
  return value;
}
var quotaColour = (left) => left <= 0 ? "var(--pi-danger)" : left < 20 ? "var(--pi-warning)" : NEUTRAL;
var MUTED = "color:var(--pi-muted);font-size:var(--pi-text-xs,12px)";
var AXIS = "color:var(--pi-muted);opacity:.75;font-size:10.5px;font-variant-numeric:tabular-nums;white-space:nowrap";
function pointer(slots, band, describe) {
  const parts = (event) => {
    const plot = event.currentTarget;
    if (!(plot instanceof SVGSVGElement)) return void 0;
    const frame = plot.closest("[data-plot]");
    const tip = frame?.querySelector("[data-tip]");
    const cursor = plot.querySelector("[data-cursor]");
    return frame instanceof HTMLElement && tip instanceof HTMLElement && cursor !== null ? { plot, frame, tip, cursor } : void 0;
  };
  const move = (event) => {
    const found = parts(event);
    if (found === void 0 || slots === 0) return;
    const { plot, frame, tip, cursor } = found;
    const box = plot.getBoundingClientRect();
    const share = Math.min(1, Math.max(0, (event.clientX - box.left) / box.width));
    const slot = Math.min(slots - 1, band ? Math.floor(share * slots) : Math.round(share * (slots - 1)));
    const x = band ? (slot + 0.5) / slots : slots === 1 ? 0.5 : slot / (slots - 1);
    const width = Number(plot.viewBox.baseVal.width) || 480;
    cursor.setAttribute("x1", String(x * width));
    cursor.setAttribute("x2", String(x * width));
    cursor.setAttribute("opacity", "0.7");
    const { head, rows } = describe(slot);
    const title = document.createElement("b");
    title.textContent = head;
    title.style.cssText = "display:block;font-weight:600;margin-bottom:2px";
    tip.replaceChildren(title, ...rows.map((row) => {
      const line = document.createElement("div");
      line.style.cssText = "display:flex;gap:8px;align-items:center";
      const swatch = document.createElement("span");
      swatch.style.cssText = `width:8px;height:8px;border-radius:2px;flex:none;background:${row.colour ?? "transparent"}`;
      const name = document.createElement("span");
      name.textContent = row.name;
      name.style.cssText = "flex:1;color:var(--pi-muted)";
      const value = document.createElement("span");
      value.textContent = row.text;
      value.style.cssText = "font-variant-numeric:tabular-nums";
      line.append(swatch, name, value);
      return line;
    }));
    tip.hidden = false;
    const frameBox = frame.getBoundingClientRect();
    const left = box.left - frameBox.left + x * box.width;
    const tipWidth = tip.offsetWidth;
    tip.style.left = `${String(Math.max(0, Math.min(frameBox.width - tipWidth, left + (left + tipWidth + 12 > frameBox.width ? -tipWidth - 10 : 10))))}px`;
  };
  const leave = (event) => {
    const found = parts(event);
    if (found === void 0) return;
    found.tip.hidden = true;
    found.cursor.setAttribute("opacity", "0");
  };
  return { move, leave };
}
function plotFrame(html, svg, frame) {
  const W = 480;
  const H = frame.height;
  return html`<div data-plot style="position:relative;display:grid;grid-template-columns:auto minmax(0,1fr);column-gap:6px">
		<div style="display:flex;flex-direction:column;justify-content:space-between;text-align:right;${AXIS}"><span>${frame.top}</span><span>${frame.bottom}</span></div>
		<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label=${frame.label} style="width:100%;height:${H}px;display:block;cursor:crosshair;touch-action:pan-y"
			@pointermove=${frame.hover.move} @pointerdown=${frame.hover.move} @pointerleave=${frame.hover.leave}>
			${[3, H / 2, H - 3].map((y) => svg`<line x1="0" x2=${W} y1=${y} y2=${y} stroke="var(--pi-border-muted, rgba(127,127,127,.25))" stroke-width="1" vector-effect="non-scaling-stroke"></line>`)}
			${frame.body}
			<line data-cursor x1="0" x2="0" y1="0" y2=${H} stroke="var(--pi-muted)" stroke-width="1" vector-effect="non-scaling-stroke" opacity="0" pointer-events="none"></line>
		</svg>
		<span></span>
		<div style="display:flex;justify-content:space-between;margin-top:3px;${AXIS}"><span>${frame.first}</span><span>${frame.last}</span></div>
		<div data-tip hidden role="status" style="position:absolute;top:0;z-index:2;min-width:120px;max-width:240px;padding:6px 8px;border-radius:7px;border:1px solid var(--pi-border);background:var(--pi-surface);color:var(--pi-text);font-size:var(--pi-text-xs,12px);box-shadow:0 4px 14px rgba(0,0,0,.25);pointer-events:none"></div>
	</div>`;
}
function legend(html, names) {
  return html`<div style="display:flex;flex-wrap:wrap;gap:3px 14px;${MUTED}">${names.map((name, index) => html`<span style="display:inline-flex;align-items:center;gap:5px"><span style="width:8px;height:8px;border-radius:2px;background:${colourOf(index)}"></span>${name}</span>`)}</div>`;
}
function hourLabel(start) {
  return new Date(start).toLocaleTimeString([], { hour: "numeric" });
}
function timeLabel(at) {
  return new Date(at).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
}
function dayLabel(start) {
  return new Date(start).toLocaleDateString([], { weekday: "short" });
}
function totalsOf(buckets, pick = by("accounts")) {
  const all = { tokens: 0, cacheRead: 0, cost: 0, turns: 0 };
  const per = /* @__PURE__ */ new Map();
  for (const bucket of buckets)
    for (const [key, spend] of Object.entries(pick(bucket))) {
      const into = per.get(key) ?? { tokens: 0, cacheRead: 0, cost: 0, turns: 0 };
      for (const sum of [into, all]) {
        sum.tokens += spend.tokens;
        sum.cacheRead += spend.cacheRead;
        sum.cost += spend.cost;
        sum.turns += spend.turns;
      }
      per.set(key, into);
    }
  return { all, series: [...per].sort((a, b) => b[1].tokens - a[1].tokens) };
}
function overviewLine(buckets) {
  const { all } = totalsOf(buckets);
  if (all.turns === 0) return "no turns recorded yet";
  return `${compact(all.tokens)} tok \xB7 ${String(all.turns)} turns${all.cost > 0 ? ` \xB7 ${money(all.cost)}` : ""}`;
}
function renderSpendChart(html, svg, buckets, scale, dimension, label, view = "stacked", metric = "tokens", rates = "card") {
  const pick = by(dimension);
  const series = seriesOf(buckets, pick);
  if (series.length === 0)
    return html`<p style=${MUTED}>No turns recorded in this window yet. Turns are counted from this version on, in pi sessions and through the gateway.</p>`;
  const value = (spend) => metric === "cost" ? spend.cost : spend.tokens;
  const figure = (n) => metric === "cost" ? money(n) : compact(n);
  const scaleOf = (bucket) => {
    const picked = pick(bucket);
    if (metric === "tokens") return picked;
    return Object.fromEntries(Object.entries(picked).map(([key, spend]) => [key, { ...spend, tokens: spend.cost }]));
  };
  if (view === "heatmap") return renderHeatmap(html, svg, buckets, metric, figure, value, scaleOf, dimension, label, scale);
  const W = 480;
  const H = 140;
  const drawn = view === "bars" ? series.slice(0, 1) : series;
  const { rects, max } = stackedBars(buckets, drawn, W, H - 6, scaleOf);
  const { all, series: totals } = totalsOf(buckets, pick);
  const name = dimension === "accounts" ? label : (key) => key;
  const when = (start) => scale === "hours" ? hourLabel(start) : dayLabel(start);
  const unit = scale === "hours" ? "hour" : "day";
  const hover = pointer(buckets.length, true, (slot) => {
    const bucket = pick(buckets[slot]);
    const rows = series.map((key, index) => ({ key, index, amount: bucket[key] === void 0 ? 0 : value(bucket[key]) })).filter((row) => row.amount > 0).sort((a, b) => b.amount - a.amount);
    const total = rows.reduce((sum, row) => sum + row.amount, 0);
    return {
      head: `${slot === buckets.length - 1 ? `this ${unit}` : when(buckets[slot].start)} \xB7 ${figure(total)}`,
      rows: rows.length === 0 ? [{ name: "no turns", text: "" }] : rows.map((row) => ({ colour: colourOf(row.index), name: name(row.key), text: figure(row.amount) }))
    };
  });
  return html`<div style="display:grid;gap:6px;padding:4px 0 8px">
		<div style=${MUTED}>${metric === "cost" ? "cost per" : "tokens per"} ${unit}${metric === "cost" ? ` \xB7 ${rates === "own" ? "your prices" : "card rates"}` : ""}</div>
		${plotFrame(html, svg, {
    height: H,
    label: `Tokens per ${unit} by ${dimension.slice(0, -1)}`,
    top: figure(max),
    bottom: "0",
    first: when(buckets[0].start),
    last: "now",
    body: svg`<g transform="translate(0,3)">${rects.map((rect) => svg`<rect x=${rect.x} y=${rect.y} width=${rect.width} height=${rect.height} fill=${drawn.length === 1 ? NEUTRAL : colourOf(rect.series)}></rect>`)}</g>`,
    hover
  })}
		${legendWithTotals(html, totals, drawn, name, value, figure, all)}
		<div style=${MUTED}>tokens are input + output + cache writes; cache reads (${compact(all.cacheRead)}) are left out</div>
	</div>`;
}
function legendWithTotals(html, _totals, series, name, value, figure, all) {
  const totals = new Map(_totals.map(([key, spend]) => [key, value(spend)]));
  return html`<div style="display:flex;flex-wrap:wrap;gap:4px 14px;${MUTED}">
		${series.map((key, index) => html`<span style="display:inline-flex;align-items:center;gap:5px"><span style="width:8px;height:8px;border-radius:2px;background:${colourOf(index)}"></span>${name(key)}<span style="color:var(--pi-text);font-variant-numeric:tabular-nums">${figure(totals.get(key) ?? 0)}</span></span>`)}
		<span>${figure(value(all))} total</span>
	</div>`;
}
function renderHeatmap(html, _svg, buckets, metric, figure, value, scaleOf, dimension, name, scale) {
  const totals = buckets.map((bucket) => Object.values(scaleOf(bucket)).reduce((sum, spend) => sum + value(spend), 0));
  const max = Math.max(0, ...totals);
  const strongest = buckets.map((bucket) => Object.entries(scaleOf(bucket)).sort((a, b) => value(b[1]) - value(a[1]))[0]);
  const perWeek = scale === "week";
  const when = (start) => perWeek ? new Date(start).toLocaleString([], { weekday: "short", hour: "numeric" }) : scale === "hours" ? hourLabel(start) : dayLabel(start);
  const cell = (index) => {
    const share = max === 0 ? 0 : totals[index] / max;
    const fill = totals[index] === 0 ? TRACK : `color-mix(in srgb, ${strongest[index] === void 0 ? NEUTRAL : "var(--pi-accent)"} ${String(Math.round(18 + share * 82))}%, transparent)`;
    return html`<div title=${`${when(buckets[index].start)} \xB7 ${figure(totals[index])}`} style="height:${perWeek ? "12px" : "26px"};border-radius:3px;background:${fill}"></div>`;
  };
  const rows = [];
  if (perWeek) {
    for (let day = 0; day < Math.ceil(buckets.length / 24); day += 1)
      rows.push(html`<div style="display:grid;grid-template-columns:auto repeat(24,minmax(0,1fr));gap:2px;align-items:center">
				<span style="${AXIS};text-align:right">${buckets[day * 24] === void 0 ? "" : new Date(buckets[day * 24].start).toLocaleDateString([], { weekday: "narrow" })}</span>
				${Array.from({ length: 24 }, (_, hour) => day * 24 + hour).map((index) => buckets[index] === void 0 ? html`<div></div>` : cell(index))}
			</div>`);
  } else {
    rows.push(html`<div style="display:grid;grid-template-columns:repeat(${String(buckets.length)},minmax(0,1fr));gap:2px">${buckets.map((_, index) => cell(index))}</div>`);
  }
  const busy = [...new Set(strongest.filter(Boolean).map((entry) => name(entry[0])))].slice(0, 3);
  return html`<div style="display:grid;gap:6px;padding:4px 0 8px">
		<div style=${MUTED}>${metric === "cost" ? "cost" : "tokens"} per ${perWeek ? "hour, this week" : scale === "hours" ? "hour, today" : "day, this week"} · the darkest cell is ${figure(max)}</div>
		${rows}
		<div style="display:flex;justify-content:space-between;${AXIS}"><span>${perWeek || scale === "hours" ? hourLabel(buckets[0].start) : dayLabel(buckets[0].start)}</span><span>now</span></div>
		${busy.length === 0 ? "" : html`<div style=${MUTED}>busiest: ${busy.join(", ")}</div>`}
	</div>`;
}
function renderAccountCharts(html, svg, input) {
  const W = 480;
  const QH = 80;
  const HH = 56;
  const { from, lines } = quotaWindow(input.quota, input.now);
  const own = input.hours.map((bucket) => ({ start: bucket.start, accounts: bucket.accounts[input.key] === void 0 ? {} : { [input.key]: bucket.accounts[input.key] } }));
  const { rects, max } = stackedBars(own, [input.key], W, HH - 6);
  const span = Math.max(1, input.now - from);
  const QUOTA_SLOTS = 96;
  const quotaHover = pointer(QUOTA_SLOTS, false, (slot) => {
    const at = from + span * (slot / (QUOTA_SLOTS - 1));
    return {
      head: slot === QUOTA_SLOTS - 1 ? "now" : timeLabel(at),
      rows: lines.map(([id, points], index) => {
        const left = valueAt(points, at);
        return { colour: colourOf(index), name: id, text: left === void 0 ? "no reading" : `${String(left)}% left` };
      })
    };
  });
  const hourHover = pointer(own.length, true, (slot) => ({
    head: slot === own.length - 1 ? "this hour" : hourLabel(own[slot].start),
    rows: [{ colour: NEUTRAL, name: "tokens", text: compact(own[slot].accounts[input.key]?.tokens ?? 0) }]
  }));
  return html`<div style="display:grid;gap:10px;padding:2px 0 8px">
		${input.windows.length === 0 ? "" : html`<div style="display:grid;gap:6px">
			${input.windows.map((window) => html`<div style="display:grid;gap:4px">
				<div style="display:flex;justify-content:space-between;gap:8px;font-size:var(--pi-text-xs,12px)"><span>${window.label}</span><span style="color:var(--pi-muted);font-variant-numeric:tabular-nums"><span style=${window.left < 20 ? `color:${quotaColour(window.left)}` : ""}>${String(window.left)}% left</span>${window.reset === void 0 ? "" : ` \xB7 ${window.reset}`}</span></div>
				<div role="meter" aria-label=${`${window.label} remaining`} aria-valuemin="0" aria-valuemax="100" aria-valuenow=${window.left} style="height:6px;border-radius:999px;background:${TRACK};overflow:hidden">
					<div style="height:100%;border-radius:999px;width:${window.left}%;background:${quotaColour(window.left)}"></div>
				</div>
			</div>`)}
		</div>`}
		${lines.length === 0 ? "" : html`<div style="display:grid;gap:4px">
			<div style=${MUTED}>remaining ${input.now - from >= 6.9 * 24 * 36e5 ? "over the last 7 days" : `since ${timeLabel(from)}`}</div>
			${plotFrame(html, svg, {
    height: QH,
    label: "Remaining allowance over time",
    top: "100%",
    bottom: "0%",
    first: timeLabel(from),
    last: "now",
    body: lines.map(([, points], index) => svg`<polyline fill="none" stroke=${colourOf(index)} stroke-width="1.6" stroke-linejoin="round" vector-effect="non-scaling-stroke" points=${quotaPath(points, from, input.now, W, QH)}></polyline>`),
    hover: quotaHover
  })}
			${legend(html, lines.map(([id]) => id))}
		</div>`}
		${max === 0 ? html`<div style=${MUTED}>no turns on this account in the last 24 hours</div>` : html`<div style="display:grid;gap:4px">
			<div style=${MUTED}>tokens per hour, last 24 h</div>
			${plotFrame(html, svg, {
    height: HH,
    label: "Tokens per hour on this account",
    top: compact(max),
    bottom: "0",
    first: hourLabel(own[0].start),
    last: "now",
    body: svg`<g transform="translate(0,3)">${rects.map((rect) => svg`<rect x=${rect.x} y=${rect.y} width=${rect.width} height=${rect.height} fill=${NEUTRAL}></rect>`)}</g>`,
    hover: hourHover
  })}
		</div>`}
	</div>`;
}

// web/rungs.ts
function moved(list, from, to) {
  const next = [...list];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}
function dropIndex(boxes, from, by2) {
  const held = boxes[from];
  return boxes.filter((box, index) => index !== from && (box.top + box.bottom) / 2 <= (index < from ? held.top : held.bottom) + by2).length;
}
var RUNGS_STYLE = `
	.rungs { margin: 0; padding: 0; list-style: none; border: 1px solid var(--pi-border); border-radius: var(--pi-radius-md, 8px); overflow: hidden; }
	.rung { display: flex; align-items: center; min-height: 48px; background: var(--pi-surface); }
	.rung + .rung { border-top: 1px solid var(--pi-border-muted); }
	.rung.held { position: relative; z-index: 1; background: var(--pi-surface-hover); }
	.name { flex: 1; min-width: 0; display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 var(--pi-space-4, 8px); padding: var(--pi-space-4, 8px) 0; overflow-wrap: anywhere; }
	.name > span:first-child { color: var(--pi-text); font-weight: var(--pi-weight-semibold, 600); }
	.name > span + span { color: var(--pi-muted); }
	.icon { flex: none; display: grid; place-items: center; width: 44px; height: 44px; padding: 0; border: 0; background: none; color: var(--pi-muted); cursor: pointer; }
	.icon:hover { color: var(--pi-text); }
	.icon:focus-visible { outline: 2px solid var(--pi-accent); outline-offset: -2px; }
	.icon:disabled { visibility: hidden; }
	.handle { cursor: grab; touch-action: none; }
	.held .handle { cursor: grabbing; }
	.said { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
`;
function drag(event, from, list) {
  const handle = event.currentTarget;
  const held = handle.closest(".rung");
  if (held?.parentElement == null || event.button !== 0) return;
  const rungs = [...held.parentElement.children];
  const boxes = rungs.map((rung) => rung.getBoundingClientRect());
  const height = boxes[from].height;
  let to = from;
  handle.setPointerCapture(event.pointerId);
  held.classList.add("held");
  const over = (move) => {
    if (move.pointerId !== event.pointerId) return;
    const by2 = Math.min(Math.max(move.clientY - event.clientY, boxes[0].top - boxes[from].top), boxes.at(-1).bottom - boxes[from].bottom);
    to = dropIndex(boxes, from, by2);
    rungs.forEach((rung, index) => {
      const shift2 = index === from ? by2 : index > from && index <= to ? -height : index < from && index >= to ? height : 0;
      rung.style.transform = shift2 === 0 ? "" : `translateY(${String(shift2)}px)`;
    });
  };
  const end = (last) => {
    if (last.pointerId !== event.pointerId) return;
    handle.removeEventListener("pointermove", over);
    handle.removeEventListener("pointerup", end);
    handle.removeEventListener("pointercancel", end);
    held.classList.remove("held");
    for (const rung of rungs) rung.style.transform = "";
    if (last.type === "pointerup" && to !== from) list.move(from, to);
  };
  handle.addEventListener("pointermove", over);
  handle.addEventListener("pointerup", end);
  handle.addEventListener("pointercancel", end);
}
function shift(event, from, to, list) {
  if (to < 0 || to >= list.rungs.length) return;
  const pressed = event.currentTarget;
  const rungs = pressed.closest(".rungs");
  list.move(from, to);
  const rung = rungs?.children[to];
  rung?.querySelector(to > 0 && pressed.classList.contains("up") ? ".up" : ".handle")?.focus();
  const said = rungs?.nextElementSibling;
  if (said) said.textContent = `${list.rungs[from].title} is now ${String(to + 1)} of ${String(list.rungs.length)}`;
}
function nudge(event, from, list) {
  const by2 = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
  if (by2 === 0) return;
  event.preventDefault();
  shift(event, from, from + by2, list);
}
function renderRungs(html, svg, list) {
  return html`<ol class="rungs">${list.rungs.map(({ title, detail }, index) => {
    const name = detail === void 0 ? title : `${title} \xB7 ${detail}`;
    return html`<li class="rung">
			<button type="button" class="icon handle" title="Drag to reorder" aria-label=${`Move ${name}, ${String(index + 1)} of ${String(list.rungs.length)}; arrow keys move it`}
				@pointerdown=${(event) => {
      drag(event, index, list);
    }}
				@keydown=${(event) => {
      nudge(event, index, list);
    }}>${svg`<svg viewBox="0 0 10 16" width="10" height="16" aria-hidden="true" fill="currentColor"><circle cx="2" cy="3" r="1.3"/><circle cx="8" cy="3" r="1.3"/><circle cx="2" cy="8" r="1.3"/><circle cx="8" cy="8" r="1.3"/><circle cx="2" cy="13" r="1.3"/><circle cx="8" cy="13" r="1.3"/></svg>`}</button>
			<span class="name"><span>${title}</span>${detail === void 0 ? "" : html`<span>${detail}</span>`}</span>
			<button type="button" class="icon up" title="Move up" aria-label=${`Move ${name} up`} ?disabled=${index === 0}
				@click=${(event) => {
      shift(event, index, index - 1, list);
    }}>${svg`<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M6 11l6-6 6 6"/></svg>`}</button>
			${list.remove === void 0 ? "" : html`<button type="button" class="icon" title="Remove" aria-label=${`Remove ${name}`}
				@click=${() => {
      list.remove(index);
    }}>${svg`<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>`}</button>`}
		</li>`;
  })}</ol><span class="said" role="status"></span>`;
}

// web/pi-web-plugin.ts
function familiesOf(answer) {
  const families = typeof answer === "object" && answer !== null ? Reflect.get(answer, "families") : void 0;
  if (!Array.isArray(families)) return [];
  return families.flatMap((entry) => {
    if (typeof entry !== "object" || entry === null) return [];
    const provider = Reflect.get(entry, "provider");
    if (typeof provider !== "string") return [];
    const accounts = Reflect.get(entry, "accounts");
    return [{
      provider,
      label: typeof Reflect.get(entry, "label") === "string" ? String(Reflect.get(entry, "label")) : provider,
      active: typeof Reflect.get(entry, "active") === "string" ? String(Reflect.get(entry, "active")) : null,
      accounts: Array.isArray(accounts) ? accounts.flatMap((account) => {
        if (typeof account !== "object" || account === null) return [];
        const name = Reflect.get(account, "name");
        const kind = Reflect.get(account, "kind");
        const state = Reflect.get(account, "state");
        if (typeof name !== "string" || kind !== "oauth" && kind !== "api_key" && kind !== "builtin") return [];
        const key = Reflect.get(account, "key");
        return [{
          name,
          kind,
          state: typeof state === "string" ? state : "unknown",
          active: Reflect.get(account, "active") === true,
          ...typeof key === "string" ? { key } : {},
          ...Reflect.get(account, "signedIn") === true ? { signedIn: true } : {}
        }];
      }) : []
    }];
  });
}
function routingOf(answer) {
  const routing = typeof answer === "object" && answer !== null ? Reflect.get(answer, "routing") : void 0;
  const list = (key) => {
    const value = typeof routing === "object" && routing !== null ? Reflect.get(routing, key) : void 0;
    return Array.isArray(value) ? value : [];
  };
  const strings = (value) => Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
  const field = (value, key) => typeof value === "object" && value !== null ? Reflect.get(value, key) : void 0;
  return {
    pools: list("pools").flatMap((pool) => {
      const name = field(pool, "name");
      return typeof name === "string" ? [{ name, provider: String(field(pool, "provider") ?? "anthropic"), order: strings(field(pool, "order")), ...strings(field(pool, "tried")).length === 0 ? {} : { tried: strings(field(pool, "tried")) }, ...field(pool, "all") === true ? { all: true } : {} }] : [];
    }),
    routes: list("routes").flatMap((route) => {
      const id = field(route, "id");
      return typeof id === "string" ? [{ id, mode: String(field(route, "mode") ?? "order"), targets: strings(field(route, "targets")) }] : [];
    })
  };
}
function usageViews(answer) {
  const views = /* @__PURE__ */ new Map();
  if (!Array.isArray(answer)) return views;
  for (const record of answer) {
    if (typeof record !== "object" || record === null) continue;
    const provider = Reflect.get(record, "provider");
    const account = Reflect.get(record, "account");
    if (typeof provider !== "string" || typeof account !== "string") continue;
    const error = Reflect.get(record, "error");
    const plan = Reflect.get(record, "plan");
    const windows = Reflect.get(record, "windows");
    views.set(`${provider}/${account}`, typeof error === "string" && error !== "" ? { kind: "failed", error } : {
      kind: "read",
      ...typeof plan === "string" ? { plan } : {},
      windows: (Array.isArray(windows) ? windows : []).flatMap((window) => {
        if (typeof window !== "object" || window === null) return [];
        const id = Reflect.get(window, "id");
        const used = Reflect.get(window, "usedPercent");
        const seconds = Reflect.get(window, "windowSeconds");
        const resetAt = Reflect.get(window, "resetAt");
        if (typeof id !== "string" || typeof used !== "number") return [];
        return [{
          label: windowLabel(id, typeof seconds === "number" ? seconds : void 0),
          leftPercent: Math.max(0, Math.round(100 - used)),
          kind: windowKind(id),
          ...typeof resetAt === "number" ? { resetAt } : {}
        }];
      })
    });
  }
  return views;
}
var HEADLESS = /copy_code|device_code|manual|headless/;
function remote() {
  const host = globalThis.location?.hostname ?? "localhost";
  return !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(host);
}
var DEFAULT_VIEW = "stacked|tokens|hours|accounts";
function page(html, svg, call, ui, context, state) {
  if (ui?.renderList === void 0 || ui.renderButton === void 0) return html`<p>This page needs a newer PI WEB on this machine.</p>`;
  const host = ui;
  if (call === void 0) return html`<p>This page needs a newer PI WEB to reach the account store.</p>`;
  state.panel = context;
  const redraw = () => {
    state.panel?.host.requestRender();
  };
  const act = async (key, run, after) => {
    state.busy.add(key);
    redraw();
    try {
      const answer2 = await run();
      after?.(answer2, (text) => {
        state.notes.set(key, text);
      });
    } catch (error) {
      state.notes.set(key, error instanceof Error ? error.message.slice(0, 160) : "the change failed");
    } finally {
      state.busy.delete(key);
      await read();
      redraw();
    }
  };
  const askRemove = async (provider, name) => {
    if (ui?.confirm !== void 0 && !await ui.confirm({ title: `Remove ${name}?`, message: "It is forgotten on this machine; an account needs a sign-in to come back.", confirmLabel: "Remove", tone: "danger" })) return;
    const key = `${provider}/${name}`;
    state.notes.delete(key);
    state.open.delete(key);
    await act(key, () => call(CHANNELS.remove, { provider, name }), () => {
      state.notes.set("page", `removed ${name}`);
    });
  };
  const readUsage = async (provider) => {
    const wanted = state.families.filter((family) => USAGE_PROVIDERS.has(family.provider) && (provider === void 0 || family.provider === provider)).flatMap((family) => family.accounts.filter((account) => account.kind === "oauth").map((account) => ({ provider: family.provider, name: account.name, key: `${family.provider}/${account.name}` })));
    for (const target of wanted) if (state.usage.get(target.key) === void 0) state.usage.set(target.key, { kind: "loading" });
    redraw();
    try {
      for (const target of wanted) {
        try {
          const views = usageViews(await call(CHANNELS.usage, { provider: target.provider, name: target.name }));
          state.usage.set(target.key, views.get(target.key) ?? { kind: "failed", error: "not reported" });
        } catch (error) {
          state.usage.set(target.key, { kind: "failed", error: error instanceof Error ? error.message.slice(0, 120) : "could not be read" });
        }
        redraw();
      }
      void readHistory();
      saveSnapshot();
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 120) : "could not be read";
      for (const target of wanted) state.usage.set(target.key, { kind: "failed", error: message });
    }
    redraw();
  };
  const readHistory = async () => {
    try {
      void call(CHANNELS.ratesRead).then((held) => {
        if (typeof held === "object" && held !== null) {
          state.rates = held;
          redraw();
        }
      }).catch(() => void 0);
      const answer2 = await call(CHANNELS.history);
      if (typeof answer2 === "object" && answer2 !== null && Array.isArray(Reflect.get(answer2, "hours"))) state.history = answer2;
    } catch {
    }
    redraw();
  };
  const keyLabel = (key) => {
    const [provider, account] = key.split("/");
    const family = state.families.find((candidate) => candidate.provider === provider);
    return `${family?.label ?? provider ?? key}${account === void 0 ? "" : ` \xB7 ${account}`}`;
  };
  const SNAPSHOT_KEY = `pma.accounts.snapshot:${context.machine.id}`;
  const SNAPSHOT_MAX_AGE_MS = 12 * 36e5;
  const SNAPSHOT_ORIGIN = globalThis.location?.origin ?? "";
  const restoreSnapshot = () => {
    try {
      const held = globalThis.localStorage?.getItem(SNAPSHOT_KEY);
      if (held === null || held === void 0) return;
      const parsed = JSON.parse(held);
      if (parsed.origin !== void 0 && parsed.origin !== SNAPSHOT_ORIGIN) return;
      if (typeof parsed.at !== "number" || Date.now() - parsed.at > SNAPSHOT_MAX_AGE_MS) return;
      const families = familiesOf({ families: parsed.families });
      if (families.length === 0) return;
      state.families = families;
      state.routing = routingOf({ routing: parsed.routing });
      const asked = new Set(families.filter(({ provider }) => USAGE_PROVIDERS.has(provider)).flatMap(({ provider, accounts }) => accounts.map(({ name }) => `${provider}/${name}`)));
      if (Array.isArray(parsed.usage)) {
        const kept = parsed.usage.filter((entry) => Array.isArray(entry) && asked.has(entry[0]) && typeof entry[1] === "object" && entry[1] !== null && "kind" in entry[1] && entry[1].kind !== "loading");
        state.usage = new Map(kept.map(([key, view]) => [key, view.kind === "read" ? { ...view, windows: Array.isArray(view.windows) ? view.windows : [] } : view]));
      }
      state.cachedAt = parsed.at;
    } catch {
      try {
        globalThis.localStorage?.removeItem(SNAPSHOT_KEY);
      } catch {
      }
    }
  };
  const saveSnapshot = () => {
    try {
      const at = state.at || state.cachedAt || 0;
      if (at === 0) return;
      const held = globalThis.localStorage?.getItem(SNAPSHOT_KEY);
      if (held !== null && held !== void 0) {
        const stored = JSON.parse(held);
        if (typeof stored.at === "number" && stored.at > at) return;
      }
      globalThis.localStorage?.setItem(SNAPSHOT_KEY, JSON.stringify({ at, origin: SNAPSHOT_ORIGIN, families: state.families, routing: state.routing, usage: [...state.usage] }));
    } catch {
    }
  };
  const read = async () => {
    const { moves, unsaved } = state;
    try {
      const answer2 = await call(CHANNELS.list);
      state.families = familiesOf(answer2);
      const revision = typeof answer2 === "object" && answer2 !== null ? Reflect.get(answer2, "revision") : void 0;
      if (unsaved > 0 || moves !== state.moves) state.seen = "";
      else {
        state.routing = routingOf(answer2);
        if (typeof revision === "string") state.seen = revision;
      }
      if (!state.usageStarted || state.cachedAt !== void 0) {
        state.usageStarted = true;
        void readUsage();
        void readHistory();
      }
      state.at = Date.now();
      state.cachedAt = void 0;
      if (state.failed) state.notes.delete("page");
      state.failed = false;
      saveSnapshot();
    } catch (error) {
      state.notes.set("page", error instanceof Error ? error.message : "the account list could not be read");
      state.failed = true;
      state.seen = "";
    } finally {
      state.reading = false;
    }
  };
  const labelOf = (provider) => state.families.find((family) => family.provider === provider)?.label ?? provider;
  const stopPolling = () => {
    if (state.login?.poll !== void 0) clearInterval(state.login.poll);
    if (state.login?.submitTimer !== void 0) clearTimeout(state.login.submitTimer);
    if (state.login !== void 0) state.login.poll = void 0;
  };
  const follow = () => {
    const login = state.login;
    if (login === void 0 || login.view === void 0 || login.poll !== void 0) return;
    const id = login.view.id;
    const tick = setInterval(() => {
      void call(CHANNELS.loginState, { id }).then((answer2) => {
        if (state.login !== login) return;
        login.view = answer2;
        if (login.view.prompt !== void 0) login.collapsed = false;
        if (login.view.status !== "running") {
          stopPolling();
          if (login.view.status === "done") {
            void read().then(() => {
              readUsage(login.provider);
              if (state.login === login) {
                state.login = void 0;
                redraw();
              }
            });
          }
        }
        redraw();
      }).catch((error) => {
        if (state.login !== login) return;
        login.error = error instanceof Error ? error.message : "the sign-in could not be read";
        stopPolling();
        redraw();
      });
    }, 1e3);
    login.poll = tick;
    tick.unref?.();
  };
  const startLogin = async (login) => {
    login.error = void 0;
    login.starting = true;
    redraw();
    try {
      const view = await call(CHANNELS.loginStart, { provider: login.provider, name: login.name, mode: login.mode });
      if (state.login !== login) {
        if (view.status === "running") void call(CHANNELS.loginCancel, { id: view.id }).catch(() => void 0);
        return;
      }
      login.view = view;
      login.draft = "";
      follow();
    } catch (error) {
      login.error = error instanceof Error ? error.message : "the sign-in could not start";
    } finally {
      login.starting = false;
    }
    redraw();
  };
  const closeLogin = () => {
    const login = state.login;
    stopPolling();
    state.login = void 0;
    if (login?.view?.status === "running") void call(CHANNELS.loginCancel, { id: login.view.id }).catch(() => void 0);
    redraw();
  };
  const button = (label, run, options = {}) => host.renderButton({ label, run, primary: options.primary === true, ...options.tone === void 0 ? {} : { tone: options.tone }, disabled: options.disabled === true });
  const field = (login, placeholder, secret = false) => html`<input
		type=${secret ? "password" : "text"}
		autocomplete="off"
		spellcheck="false"
		.value=${login.draft}
		placeholder=${placeholder}
		@input=${(event) => {
    login.draft = event.target.value;
    if (login.view?.prompt?.kind !== "manual_code") return;
    if (login.submitTimer !== void 0) clearTimeout(login.submitTimer);
    login.submitTimer = setTimeout(() => {
      login.submitTimer = void 0;
      if (login.view?.prompt?.kind === "manual_code" && login.draft.trim() !== "" && looksLikeOAuthAnswer(login.draft)) void answer(login.draft);
    }, 500);
  }}
		style="width:100%;box-sizing:border-box;min-height:36px;padding:6px 10px;border:1px solid var(--pi-border);border-radius:var(--pi-radius-md,8px);background:var(--pi-surface);color:var(--pi-text);font:inherit"
	/>`;
  const loginBody = () => {
    const login = state.login;
    if (login === void 0) return "";
    const muted = "color:var(--pi-muted);font-size:var(--pi-text-xs,12px)";
    const row = (...items) => html`<div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">${items}</div>`;
    const errorLine = login.error === void 0 ? "" : html`<p style="margin:0;color:var(--pi-danger)">${login.error}</p>`;
    if (login.view === void 0)
      return html`<div style="display:grid;gap:8px;padding:4px 0 8px">
				${login.provider === "openai" ? html`<p style=${muted}>This saves an OpenAI account. Persistent can check this connection directly; a separate Codex login is not required.</p>` : login.provider === "openai-codex" ? html`<p style=${muted}>This saves a separate ChatGPT / Codex account. Existing OpenAI accounts are kept. Persistent checks the selected connection before enabling.</p>` : ""}
				<label style=${muted}>Name for the new ${labelOf(login.provider)} account (letters, digits, . _ -)</label>
				${field(login, "e.g. work")}
				${errorLine}
				${row(button(login.starting === true ? "Starting\u2026" : "Start sign-in", () => {
        login.name = login.draft.trim();
        void startLogin(login);
      }, { primary: true, disabled: login.starting === true }), button("Cancel", closeLogin))}
			</div>`;
    const view = login.view;
    if (view.status === "done")
      return html`<div style="display:grid;gap:8px;padding:4px 0 8px"><p style="margin:0">Signed in. ${login.name} is saved${login.mode === "add" ? "; open its row to use it" : " and keeps its place in the fallback"}.</p>${row(button("Close", closeLogin, { primary: true }))}</div>`;
    if (view.status !== "running")
      return html`<div style="display:grid;gap:8px;padding:4px 0 8px"><p style="margin:0;color:var(--pi-danger)">${view.status === "cancelled" ? "Cancelled." : `Sign-in failed: ${view.error ?? "no reason given"}`}</p>${row(button("Try again", () => {
        login.view = void 0;
        if (login.mode === "renew" || login.name !== void 0) void startLogin(login);
        else redraw();
      }, { primary: true }), button("Close", closeLogin))}</div>`;
    const prompt = view.prompt;
    return html`<div style="display:grid;gap:10px;padding:4px 0 8px">
			${view.url === void 0 ? "" : html`<div style="display:grid;gap:6px">
				<span style=${muted}>1. Open the sign-in page and approve.</span>
				<a href=${view.url} target="_blank" rel="noopener noreferrer" style="display:inline-flex;align-items:center;justify-content:center;min-height:36px;padding:0 14px;border-radius:var(--pi-radius-md,8px);background:var(--pi-accent);color:var(--pi-on-accent,#fff);text-decoration:none;font-weight:600;width:max-content">Open sign-in page ↗</a>
				${view.instructions === void 0 ? "" : html`<span style=${muted}>${view.instructions}</span>`}
			</div>`}
			${view.device === void 0 ? "" : html`<div style="display:grid;gap:6px">
				<span style=${muted}>Enter this code at the verification page:</span>
				<code style="font-size:1.4em;letter-spacing:.12em;user-select:all">${view.device.code}</code>
				<a href=${view.device.uri} target="_blank" rel="noopener noreferrer" style="color:var(--pi-accent)">${view.device.uri} ↗</a>
			</div>`}
			${prompt === void 0 ? "" : prompt.kind === "select" && prompt.options !== void 0 ? html`<div style="display:grid;gap:6px"><span>${prompt.message}</span>${row(...prompt.options.map((option) => button(option.label, () => {
      void answer(option.id);
    }, { primary: remote() && HEADLESS.test(option.id) })))}${remote() && prompt.options.some((option) => HEADLESS.test(option.id)) ? html`<span style=${muted}>This page is open away from the machine running PI WEB, where a browser login would return; the headless option works from here.</span>` : ""}</div>` : html`<div style="display:grid;gap:6px">
					<span style=${muted}>${view.url === void 0 ? "" : "2. "}${prompt.message}</span>
					${field(login, prompt.placeholder ?? (prompt.kind === "manual_code" ? "paste the code, or the whole address you were sent to" : ""), prompt.kind === "secret")}
					${row(button("Submit", () => {
      void answer(login.draft);
    }, { primary: true }), prompt.kind === "manual_code" && typeof globalThis.navigator?.clipboard?.readText === "function" ? button("Paste", () => {
      void pasteAnswer();
    }) : void 0)}${prompt.kind === "manual_code" ? html`<span style=${muted}>A pasted whole address submits itself. If you opened the link on this phone, copy the address it landed on and paste it here.</span>` : ""}
				</div>`}
			${view.progress === void 0 ? "" : html`<span style=${muted}>${view.progress}</span>`}
			${view.info === void 0 ? "" : html`<span style=${muted}>${view.info}</span>`}
			${errorLine}
			${row(button("Cancel", closeLogin))}
		</div>`;
  };
  const pasteAnswer = async () => {
    const login = state.login;
    try {
      const text = await globalThis.navigator.clipboard.readText();
      if (login === void 0 || login.view === void 0) return;
      login.draft = text;
      await answer(text);
    } catch {
      if (login !== void 0) {
        login.error = "The clipboard could not be read; paste into the field.";
        redraw();
      }
    }
  };
  const answer = async (text) => {
    const login = state.login;
    if (login?.view === void 0 || text.trim() === "" && login.view.prompt?.kind !== "text") return;
    try {
      login.view = await call(CHANNELS.loginAnswer, { id: login.view.id, text });
      login.draft = "";
      login.collapsed = login.view.prompt === void 0;
      if (login.submitTimer !== void 0) clearTimeout(login.submitTimer);
      login.submitTimer = void 0;
      login.error = void 0;
    } catch (error) {
      login.error = error instanceof Error ? error.message : "the answer was not taken";
    }
    redraw();
  };
  const controls = {
    activate: (provider, name) => {
      state.notes.delete(`${provider}/${name}`);
      void act(`${provider}/${name}`, () => call(CHANNELS.activate, { provider, name }));
    },
    orderBody: (pool, names) => {
      const key = `order/${pool.name}`;
      const reorder = (order) => {
        const move = ++state.moves;
        state.unsaved++;
        const save = async () => {
          try {
            await call(CHANNELS.reorder, { provider: pool.name, order: [...order] });
          } finally {
            state.unsaved--;
          }
        };
        state.routing = { ...state.routing, pools: state.routing.pools.map((held) => held.name === pool.name ? { name: held.name, provider: held.provider, order } : held) };
        state.orders = state.orders.then(async () => {
          state.notes.delete(key);
          if (move === state.moves) await act(key, save);
          else await save().catch((error) => {
            state.notes.set(key, error instanceof Error ? error.message.slice(0, 160) : "the change failed");
          });
        });
        redraw();
      };
      const muted = "color:var(--pi-muted);font-size:var(--pi-text-xs,12px)";
      const first = pool.order[0];
      const starts = pool.tried === void 0 || first === void 0 ? "" : html`<div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:0 0 8px">
				<span style=${`flex:1 1 180px;${muted}`}>Requests start with ${pool.tried[0]}, which answered last.</span>
				${button(`Start with ${first}`, () => {
        state.notes.delete(key);
        void act(key, async () => {
          for (const name of names) await call(CHANNELS.restart, { provider: name });
        });
      }, { disabled: state.busy.has(key) })}
			</div>`;
      if (pool.order.length < 2) return html`<p style=${muted}>${pool.all === true ? "It takes every account stored here." : "An account is added with /pool-add in a session."}</p>`;
      if (pool.all !== true)
        return html`<style>${RUNGS_STYLE}</style>${starts}${renderRungs(html, svg, {
          rungs: pool.order.map((title) => ({ title })),
          move: (from, to) => {
            reorder(moved(pool.order, from, to));
          }
        })}`;
      return html`<style>${RUNGS_STYLE}.rung { padding: 0 var(--pi-space-4, 8px) 0 var(--pi-space-5, 12px); gap: var(--pi-space-4, 8px); }</style><div style="display:grid;gap:6px">
				<span style=${muted}>It takes every account stored here, the active one first.</span>${starts}
				<ol class="rungs">${pool.order.map((name, index) => html`<li class="rung"><span class="name"><span>${name}</span></span>${index === 0 ? "" : button("Try first", () => {
        state.notes.delete(key);
        void act(key, () => call(CHANNELS.activate, { provider: pool.provider, name }));
      }, { disabled: state.busy.has(key) })}</li>`)}</ol>
			</div>`;
    },
    // Forgetting an account costs a sign-in to get back, so the press asks first; a key costs a paste.
    remove: (provider, name) => {
      void askRemove(provider, name);
    },
    refreshUsage: () => {
      void readUsage();
    },
    readingUsage: () => [...state.usage.values()].some((view) => view.kind === "loading"),
    signIn: (provider, name) => {
      if (state.login?.view?.status === "running" || state.login?.starting === true) return;
      stopPolling();
      state.login = { provider, mode: name === void 0 ? "add" : "renew", ...name === void 0 ? {} : { name }, draft: "" };
      if (name !== void 0) void startLogin(state.login);
      redraw();
    },
    login: () => {
      const login = state.login;
      if (login === void 0) return void 0;
      const status = login.view === void 0 ? { label: login.error === void 0 ? "name it" : "check the name", tone: "neutral" } : login.view.status === "done" ? { label: "signed in", tone: "good" } : login.view.status === "running" ? { label: login.view.prompt !== void 0 ? "waiting for you" : "in progress", tone: "attention" } : { label: login.view.status, tone: "problem" };
      return { provider: login.provider, mode: login.mode, ...login.name === void 0 ? {} : { name: login.name }, status, ...login.collapsed === true ? { collapsed: true } : {} };
    },
    loginBody,
    usage: (provider, name) => state.usage.get(`${provider}/${name}`),
    activity: (provider, name) => {
      const own = (state.history?.hours ?? []).flatMap((bucket) => {
        const spend = bucket.accounts[`${provider}/${name}`];
        return spend === void 0 ? [] : [{ start: bucket.start, accounts: { own: spend } }];
      });
      return own.length === 0 ? void 0 : `${overviewLine(own)} in 24 h`;
    },
    note: (provider, name) => state.notes.get(`${provider}/${name}`),
    busy: (key) => state.busy.has(key),
    expanded: (key) => state.open.has(key),
    toggle: (key) => {
      if (state.open.has(key)) state.open.delete(key);
      else state.open.add(key);
      redraw();
    },
    body: (key, _provider, _name, items) => {
      const usage = state.usage.get(key);
      const windows = usage?.kind === "read" ? usage.windows.map((window) => ({
        id: window.label,
        label: window.label,
        left: window.leftPercent,
        ...window.resetAt === void 0 ? {} : { reset: `resets ${new Date(window.resetAt * 1e3).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}` }
      })) : [];
      const history = state.history;
      const charts = history === void 0 || windows.length === 0 && history.quota[key] === void 0 && !history.hours.some((bucket) => bucket.accounts[key] !== void 0) ? "" : renderAccountCharts(html, svg, { now: history.now, windows, quota: history.quota[key], hours: history.hours, key });
      return html`${charts}<div style="display:flex;flex-wrap:wrap;gap:var(--pi-space-2,8px);padding:2px 0 6px">
				${items.map(({ label, primary, tone, disabled, run }) => typeof run === "function" ? host.renderButton({ label, primary: primary === true, tone, disabled: disabled === true, run }) : html`<a href=${run.href} target="_blank" rel="noopener noreferrer" style="display:inline-flex;align-items:center;min-height:36px;padding:0 4px;color:var(--pi-accent)">${label} ↗</a>`)}
			</div>`;
    },
    spendSummary: () => state.history === void 0 ? void 0 : { window: state.scale === "hours" ? "24 h" : "7 d", line: overviewLine(state.scale === "week" ? state.history.week : state.scale === "hours" ? state.history.hours : state.history.days) },
    spendChart: () => {
      if (state.history === void 0) return html`<p style="color:var(--pi-muted);font-size:var(--pi-text-xs,12px)">Reading the history…</p>`;
      const current = `${state.view}|${state.metric}|${state.scale}|${state.dimension}`;
      const viewActions = () => [
        ...(state.saved ?? DEFAULT_VIEW) === current ? [] : [{ label: "Save view", primary: true, run: () => {
          state.viewEdited = true;
          void call(CHANNELS.viewSave, { metric: state.metric, view: state.view, scale: state.scale, dimension: state.dimension }).then(() => {
            state.saved = current;
            redraw();
          }).catch(() => void 0);
        } }],
        ...state.saved === void 0 ? [] : [{ label: "Reset", run: () => {
          state.viewEdited = true;
          void call(CHANNELS.viewReset).then(() => {
            state.saved = void 0;
            redraw();
          }).catch(() => void 0);
        } }]
      ].map((item) => host.renderButton({ label: item.label, primary: item.primary === true, run: item.run }));
      const priced = Object.keys(state.rates ?? {}).length > 0;
      const pricesNote = html`<div style="color:var(--pi-muted);font-size:var(--pi-text-xs,12px);padding:4px 0">Prices come from <span style="font-family:var(--pi-font-mono,monospace)">models.json</span> (cost per model); a model without one uses the built-in card.</div>`;
      const choice = (options, chosen, pick) => options.map(([value, label]) => host.renderButton({ label, primary: value === chosen, run: () => {
        state.viewEdited = true;
        pick(value);
        redraw();
      } }));
      const viewName = `${state.metric === "cost" ? "Cost" : "Tokens"} \xB7 ${state.view === "heatmap" ? "heat map" : state.view} \xB7 ${state.dimension === "accounts" ? "by account" : state.dimension === "models" ? "by model" : "by provider"}`;
      return html`<div style="display:grid;gap:6px;padding:6px 0 2px">
					<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center">
						<span style="display:flex;gap:6px">${choice([["hours", "24 h"], ["days", "7 d"], ["week", "7 d \xB7 hours"]], state.scale, (value) => {
        state.scale = value;
      })}</span>
						${host.renderButton({ label: `${state.viewOpen ? "\u25BE" : "\u25B8"} ${viewName}`, run: () => {
        state.viewOpen = !state.viewOpen;
        redraw();
      } })}
						<span style="display:flex;gap:6px;margin-left:auto">${viewActions()}</span>
					</div>
					${state.viewOpen ? html`<div style="display:grid;gap:6px;padding:6px 0">
						<div style="display:flex;gap:6px">${choice([["tokens", "Tokens"], ["cost", "Cost"]], state.metric, (value) => {
        state.metric = value;
      })}</div>
						<div style="display:flex;gap:6px">${choice([["stacked", "Stacked"], ["bars", "Bars"], ["heatmap", "Heat map"]], state.view, (value) => {
        state.view = value;
      })}</div>
						<div style="display:flex;gap:6px">${choice([["accounts", "By account"], ["models", "By model"], ["providers", "By provider"]], state.dimension, (value) => {
        state.dimension = value;
      })}</div>
					</div>` : ""}
				</div>
				${state.metric !== "cost" ? "" : pricesNote}
				${renderSpendChart(html, svg, state.scale === "week" ? state.history.week : state.scale === "hours" ? state.history.hours : state.history.days, state.scale, state.dimension, keyLabel, state.view, state.metric, priced ? "own" : "card")}`;
    }
  };
  const watchStore = () => {
    if (state.ticking !== void 0) return;
    let ticks = 0;
    const tick = setInterval(() => {
      if (globalThis.document?.visibilityState === "hidden") return;
      ticks += 1;
      if (ticks % 30 === 0) void readHistory();
      if (ticks % 22 === 1 && state.at > 0) void readUsage();
      void call(CHANNELS.revision).then((answer2) => {
        const at = typeof answer2 === "object" && answer2 !== null ? Reflect.get(answer2, "at") : void 0;
        if (typeof at !== "string" || at === state.seen) return;
        state.seen = at;
        void read().then(redraw);
      }).catch(() => void 0);
    }, 2e3);
    state.ticking = tick;
    tick.unref?.();
  };
  watchStore();
  if (!state.restored) {
    state.restored = true;
    restoreSnapshot();
    void call(CHANNELS.viewRead).then((answer2) => {
      if (state.ticking === void 0 || state.saved !== void 0) return;
      const keys = ["view", "metric", "scale", "dimension"];
      if (typeof answer2 !== "object" || answer2 === null) return;
      const views = ["bars", "stacked", "heatmap"], metrics = ["tokens", "cost"];
      const scales = ["hours", "days", "week"], dimensions = ["accounts", "models", "providers"];
      const lists = [views, metrics, scales, dimensions];
      const held = keys.map((key, index) => {
        const value = Reflect.get(answer2, key);
        const list = lists[index] ?? [];
        return typeof value === "string" && list.includes(value) ? value : String(state[key]);
      });
      if (!state.viewEdited) {
        [state.view, state.metric, state.scale, state.dimension] = held;
      }
      state.saved = held.join("|");
      redraw();
    }).catch(() => void 0);
  }
  if (state.at === 0 && !state.reading && !state.failed) {
    state.reading = true;
    void read().then(redraw);
  }
  const pageNote = state.notes.get("page");
  const model = accountsListModel(state.families, Date.now(), controls, { reading: state.reading, failed: state.failed, cachedAt: state.cachedAt }, state.routing);
  return html`${pageNote === void 0 ? "" : html`<p>${pageNote}</p>`}${state.failed ? html`<button type="button" @click=${() => {
    state.notes.delete("page");
    state.failed = false;
    state.reading = true;
    redraw();
    void read().then(redraw);
  }}>Try again</button>` : ""}${ui.renderList(model)}`;
}
var plugin = {
  apiVersion: 2,
  name: "Accounts",
  activate: (context) => {
    const call = context.callOperation === void 0 ? void 0 : (operation, input) => context.callOperation(operation, input);
    const state = { families: [], routing: { pools: [], routes: [] }, orders: Promise.resolve(), moves: 0, unsaved: 0, usage: /* @__PURE__ */ new Map(), usageStarted: false, scale: "hours", dimension: "accounts", view: "stacked", metric: "tokens", viewOpen: false, saved: void 0, rates: void 0, notes: /* @__PURE__ */ new Map(), busy: /* @__PURE__ */ new Set(), open: /* @__PURE__ */ new Set(), at: 0, reading: false, failed: false, seen: "", cachedAt: void 0, restored: false };
    return {
      // A re-activation builds fresh state; the old tick would keep drawing an abandoned page.
      dispose: () => {
        if (state.ticking !== void 0) clearInterval(state.ticking);
        state.ticking = void 0;
        if (state.login?.poll !== void 0) clearInterval(state.login.poll);
        if (state.login?.submitTimer !== void 0) clearTimeout(state.login.submitTimer);
        if (state.login?.view?.status === "running" && call !== void 0) void call(CHANNELS.loginCancel, { id: state.login.view.id }).catch(() => void 0);
      },
      contributions: {
        globalPanels: [{
          id: "accounts",
          title: "Accounts",
          order: 40,
          icon: context.svg`<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="9" cy="8" r="3.2"></circle><path d="M3.5 19c0-3 2.6-5 5.5-5s5.5 2 5.5 5"></path><path d="M16 8.5h4.5M18.25 6.25v4.5"></path></svg>`,
          render: (panel) => page(context.html, context.svg, call, context.ui, panel, state)
        }]
      }
    };
  }
};
var pi_web_plugin_default = plugin;
export {
  pi_web_plugin_default as default,
  usageViews
};
