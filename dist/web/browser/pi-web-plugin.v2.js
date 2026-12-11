// web/accountsList.ts
var CHANNELS = {
  list: "accounts.list",
  activate: "accounts.activate",
  remove: "accounts.remove",
  usage: "accounts.usage",
  /** A fingerprint of the store, so an open page notices a change made elsewhere. */
  revision: "accounts.revision"
};
function viaWords(now, state, expiresAt) {
  if (state === "key" || state === "builtin") return void 0;
  if (expiresAt === void 0) return state === "unknown" ? "expiry unknown" : void 0;
  const minutes = Math.round((expiresAt - now) / 6e4);
  if (minutes <= 0) return "expired";
  if (minutes < 60) return `${String(minutes)} min left`;
  const hours = Math.round(minutes / 60);
  if (hours < 36) return `${String(hours)} h left`;
  return `until ${new Date(expiresAt).toLocaleDateString()}`;
}
function statusFromNote(note) {
  if (note === void 0) return void 0;
  const signIn = /(invalid_grant)|usage failed: (HTTP 401)/i.exec(note);
  if (signIn !== null) return { status: { label: "needs sign-in", tone: "problem" }, evidence: signIn[1] ?? "HTTP 401" };
  if (/usage failed: HTTP 429/i.test(note)) return { status: { label: "rate limited", tone: "attention" }, evidence: "HTTP 429" };
  return void 0;
}
function statusOf(account) {
  if (account.kind === "builtin") return account.signedIn === true ? { label: "pi login", tone: "neutral" } : { label: "not signed in", tone: "attention" };
  if (account.kind === "api_key") return { label: "API key", tone: "neutral" };
  if (account.state === "expired") return { label: "token expired", tone: "attention" };
  if (account.state === "expiring") return { label: "expiring", tone: "attention" };
  if (account.state === "unknown") return { label: "unknown", tone: "neutral" };
  return { label: "ready", tone: "good" };
}
function accountRow(provider, account, now, controls) {
  const key = `${provider}/${account.name}`;
  const note = controls.note(provider, account.name);
  const proved = statusFromNote(note);
  const status = proved?.status ?? statusOf(account);
  const notePart = proved?.evidence ?? note;
  const detail = [viaWords(now, account.state, account.expiresAt), account.key === void 0 ? void 0 : `key ${account.key}`, notePart].filter((part) => part !== void 0 && part !== "").join(" \xB7 ");
  const busy = controls.busy(key);
  const buttons = [
    { id: "use", label: "Use", primary: !account.active, ...account.active || busy ? { disabled: true } : {}, run: () => {
      controls.activate(provider, account.name);
    } },
    ...account.kind === "builtin" ? [] : [
      // The CLI's usage asks an OAuth credential; a key row has none to ask.
      ...account.kind === "oauth" ? [{ id: "usage", label: "Usage", ...busy ? { disabled: true } : {}, run: () => {
        controls.usage(provider, account.name);
      } }] : [],
      { id: "remove", label: "Remove", tone: "danger", ...busy ? { disabled: true } : {}, run: () => {
        controls.remove(provider, account.name);
      } }
    ]
  ];
  return {
    id: key,
    title: account.active ? `${account.name} (active)` : account.name,
    status: busy ? { label: "working\u2026", tone: "neutral" } : status,
    ...detail === "" ? {} : { detail },
    expansion: {
      expanded: controls.expanded(key),
      onToggle: () => {
        controls.toggle(key);
      },
      body: () => controls.buttons(key, buttons)
    }
  };
}
function accountsListModel(families, now, controls, readState = { reading: false, failed: false }) {
  const groups = families.map((family) => {
    return {
      id: family.provider,
      heading: family.error === void 0 ? family.label : `${family.label} (${family.error})`,
      rows: family.accounts.map((account) => accountRow(family.provider, account, now, controls))
    };
  });
  return {
    // A failed read keeps what it found and says so; an empty one names the way out.
    read: readState.failed ? "failed" : readState.reading ? "reading" : "ready",
    words: {
      empty: "No accounts on this machine yet. Sign one in from a session's /accounts.",
      reading: "Reading the accounts\u2026",
      failed: "The accounts could not be read.",
      stale: "The last read failed; what an earlier read found is still shown."
    },
    groups,
    // Only the login rows exist on a fresh machine; the page says where a real account comes from.
    notes: [families.some((family) => family.accounts.some((account) => account.kind !== "builtin")) ? "Sign-in and re-sign-in happen in a session's /accounts; this page lists, switches and removes what exists." : "No accounts on this machine yet. Sign one in from a session's /accounts."]
  };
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
    const error = Reflect.get(entry, "error");
    return [{
      provider,
      label: typeof Reflect.get(entry, "label") === "string" ? String(Reflect.get(entry, "label")) : provider,
      active: typeof Reflect.get(entry, "active") === "string" ? String(Reflect.get(entry, "active")) : null,
      error: typeof error === "string" ? error : void 0,
      accounts: Array.isArray(accounts) ? accounts.flatMap((account) => {
        if (typeof account !== "object" || account === null) return [];
        const name = Reflect.get(account, "name");
        const kind = Reflect.get(account, "kind");
        const state = Reflect.get(account, "state");
        if (typeof name !== "string" || kind !== "oauth" && kind !== "api_key" && kind !== "builtin") return [];
        const expiresAt = Reflect.get(account, "expiresAt");
        const key = Reflect.get(account, "key");
        return [{
          name,
          kind,
          state: typeof state === "string" ? state : "unknown",
          active: Reflect.get(account, "active") === true,
          ...typeof expiresAt === "number" ? { expiresAt } : {},
          ...typeof key === "string" ? { key } : {},
          ...Reflect.get(account, "signedIn") === true ? { signedIn: true } : {}
        }];
      }) : []
    }];
  });
}
function usageLine(answer) {
  const record = Array.isArray(answer) && answer.length > 0 ? answer[0] : void 0;
  const failure = typeof record === "object" && record !== null ? Reflect.get(record, "error") : void 0;
  if (typeof failure === "string" && failure !== "") return `usage failed: ${failure}`;
  const windows = typeof record === "object" && record !== null ? Reflect.get(record, "windows") : void 0;
  if (!Array.isArray(windows) || windows.length === 0) return "no allowance reported";
  return windows.flatMap((window) => {
    if (typeof window !== "object" || window === null) return [];
    const id = Reflect.get(window, "id");
    const used = Reflect.get(window, "usedPercent");
    const resets = Reflect.get(window, "resetAt");
    if (typeof id !== "string" || typeof used !== "number") return [];
    const left = Math.max(0, 100 - used);
    const when = typeof resets === "number" ? `, resets ${new Date(resets * 1e3).toLocaleString()}` : "";
    return [`${id}: ${String(left)}% left${when}`];
  }).join(" \xB7 ");
}
function page(html, call, ui, context, state) {
  if (ui?.renderList === void 0 || ui.renderButton === void 0) return html`<p>This page needs a newer PI WEB on this machine.</p>`;
  const host = ui;
  if (call === void 0) return html`<p>This page needs a newer PI WEB to reach the account store.</p>`;
  const redraw = () => {
    context.host.requestRender();
  };
  const act = async (key, run, after) => {
    state.busy.add(key);
    redraw();
    try {
      const answer = await run();
      after?.(answer, (text) => {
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
  const read = async () => {
    try {
      state.families = familiesOf(await call(CHANNELS.list));
      state.at = Date.now();
      state.failed = false;
    } catch (error) {
      state.notes.set("page", error instanceof Error ? error.message : "the account list could not be read");
      state.failed = true;
    } finally {
      state.reading = false;
    }
  };
  const controls = {
    activate: (provider, name) => {
      state.notes.delete(`${provider}/${name}`);
      void act(`${provider}/${name}`, () => call(CHANNELS.activate, { provider, name }));
    },
    // Forgetting an account costs a sign-in to get back, so the press asks first; a key costs a paste.
    remove: (provider, name) => {
      void askRemove(provider, name);
    },
    usage: (provider, name) => {
      const key = `${provider}/${name}`;
      void act(key, () => call(CHANNELS.usage, { provider, name }), (answer, note) => {
        note(usageLine(answer));
      });
    },
    note: (provider, name) => state.notes.get(`${provider}/${name}`),
    busy: (key) => state.busy.has(key),
    expanded: (key) => state.open.has(key),
    toggle: (key) => {
      if (state.open.has(key)) state.open.delete(key);
      else state.open.add(key);
      redraw();
    },
    buttons: (_key, items) => html`<div style="display:flex;flex-wrap:wrap;gap:var(--pi-space-2,8px);padding:2px 0 6px">
			${items.map((item) => host.renderButton({ label: item.label, primary: item.primary === true, tone: item.tone, disabled: item.disabled === true, run: item.run }))}
		</div>`
  };
  const watchStore = () => {
    if (state.ticking !== void 0) return;
    const tick = setInterval(() => {
      void call(CHANNELS.revision).then((answer) => {
        const at = typeof answer === "object" && answer !== null ? Reflect.get(answer, "at") : void 0;
        if (typeof at !== "string" || at === state.seen) return;
        const seeded = state.seen !== "";
        state.seen = at;
        if (seeded) void read().then(redraw);
      }).catch(() => void 0);
    }, 2e3);
    state.ticking = tick;
    tick.unref?.();
  };
  watchStore();
  if (state.at === 0 && !state.reading && !state.failed) {
    state.reading = true;
    void read().then(redraw);
  }
  const pageNote = state.notes.get("page");
  const model = accountsListModel(state.families, state.at, controls, { reading: state.reading, failed: state.failed });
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
    const state = { families: [], notes: /* @__PURE__ */ new Map(), busy: /* @__PURE__ */ new Set(), open: /* @__PURE__ */ new Set(), at: 0, reading: false, failed: false, seen: "" };
    return {
      // A re-activation builds fresh state; the old tick would keep drawing an abandoned page.
      dispose: () => {
        if (state.ticking !== void 0) clearInterval(state.ticking);
        state.ticking = void 0;
      },
      contributions: {
        globalPanels: [{
          id: "accounts",
          title: "Accounts",
          order: 40,
          icon: context.svg`<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="9" cy="8" r="3.2"></circle><path d="M3.5 19c0-3 2.6-5 5.5-5s5.5 2 5.5 5"></path><path d="M16 8.5h4.5M18.25 6.25v4.5"></path></svg>`,
          render: (panel) => page(context.html, call, context.ui, panel, state)
        }]
      }
    };
  }
};
var pi_web_plugin_default = plugin;
export {
  pi_web_plugin_default as default,
  usageLine
};
