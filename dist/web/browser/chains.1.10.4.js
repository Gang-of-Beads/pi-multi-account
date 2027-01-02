// web/rungs.ts
function moved(list, from, to) {
  const next = [...list];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}
function dropIndex(boxes, from, by) {
  const held = boxes[from];
  return boxes.filter((box, index) => index !== from && (box.top + box.bottom) / 2 <= (index < from ? held.top : held.bottom) + by).length;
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
    const by = Math.min(Math.max(move.clientY - event.clientY, boxes[0].top - boxes[from].top), boxes.at(-1).bottom - boxes[from].bottom);
    to = dropIndex(boxes, from, by);
    rungs.forEach((rung, index) => {
      const shift2 = index === from ? by : index > from && index <= to ? -height : index < from && index >= to ? height : 0;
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
  const by = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
  if (by === 0) return;
  event.preventDefault();
  shift(event, from, from + by, list);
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

// web/chains-plugin.ts
var words = (target) => target.chain !== void 0 ? { title: target.chain, detail: "chain" } : { title: target.provider ?? "?", detail: target.accounts === void 0 || target.accounts.length === 0 ? "active account" : target.accounts.join(", ") };
var line = (target) => Object.values(words(target)).join(" \xB7 ");
var STYLE = `${RUNGS_STYLE}
	.edit { display: grid; gap: var(--pi-space-6, 16px); padding-top: var(--pi-space-2, 4px); }
	.part { display: grid; gap: var(--pi-space-3, 6px); min-width: 0; }
	.label { color: var(--pi-muted); font-size: var(--pi-text-xs, 12px); font-weight: var(--pi-weight-semibold, 600); }
	.hint { color: var(--pi-muted); font-size: var(--pi-text-xs, 12px); }
	.error { margin: 0; color: var(--pi-danger); }
	.add, .field { box-sizing: border-box; width: 100%; min-height: 44px; padding: 0 var(--pi-space-5, 12px); border: 1px solid var(--pi-border); border-radius: var(--pi-radius-md, 8px); background: var(--pi-surface); color: var(--pi-text); font: inherit; }
	.add { appearance: none; border-style: dashed; background: transparent; color: var(--pi-muted); text-align: center; text-align-last: center; cursor: pointer; }
	.add:hover { color: var(--pi-text); }
	.add option, .add optgroup { background: var(--pi-surface); color: var(--pi-text); }
	.field::placeholder { color: var(--pi-muted); }
	.add:focus-visible, .field:focus-visible { outline: 2px solid var(--pi-accent); outline-offset: -2px; }
	.buttons { display: flex; flex-wrap: wrap; gap: var(--pi-space-4, 8px); }
`;
var plugin = {
  apiVersion: 2,
  name: "Fallback chains",
  activate: (context) => {
    const { html, svg, ui } = context;
    const state = {
      chains: [],
      families: [],
      read: "reading",
      started: false,
      open: /* @__PURE__ */ new Set(),
      errors: /* @__PURE__ */ new Map(),
      /** The new chain's name while its row is open. */
      draft: void 0,
      draftError: void 0,
      writes: 0,
      queue: Promise.resolve(),
      panel: void 0
    };
    const redraw = () => {
      state.panel?.host.requestRender();
    };
    const reason = (error) => error instanceof Error ? error.message : "the change was refused";
    const call = async (operation, input) => {
      if (context.callOperation === void 0) throw new Error("this PI WEB cannot reach the accounts plugin");
      return context.callOperation(operation, input);
    };
    const read = async () => {
      const writes = state.writes;
      try {
        const [chains, list] = await Promise.all([call("chains.list"), call("accounts.list")]);
        if (writes === state.writes && Array.isArray(chains)) state.chains = chains;
        state.families = list.families ?? [];
        state.read = "ready";
      } catch {
        state.read = "failed";
      }
      redraw();
    };
    const write = (operation, input, refused, done) => {
      const turn = ++state.writes;
      state.queue = state.queue.then(async () => {
        try {
          const chains = await call(operation, input);
          if (turn === state.writes) state.chains = chains;
          done?.();
        } catch (error) {
          refused(reason(error));
          await read();
        }
        redraw();
      });
    };
    const save = (chain) => {
      state.errors.delete(chain.name);
      state.chains = state.chains.map((held) => held.name === chain.name ? chain : held);
      write("chains.save", chain, (why) => {
        state.errors.set(chain.name, why);
      });
      redraw();
    };
    const create = () => {
      const name = (state.draft ?? "").trim();
      if (name === "") state.draftError = "Give the chain a name.";
      else if (state.families.some((family) => family.provider === name)) state.draftError = `"${name}" is already a provider; a chain needs its own name.`;
      else {
        state.draftError = void 0;
        write("chains.save", { name, targets: [], models: [], create: true }, (why) => {
          state.draftError = why;
        }, () => {
          state.draft = void 0;
          state.open.add(name);
        });
      }
      redraw();
    };
    const remove = async (name) => {
      const users = state.chains.filter((chain) => chain.targets.some((target) => target.chain === name)).map((chain) => chain.name);
      const message = `${name}/<model> stops answering.${users.length === 0 ? "" : ` It is also taken out of ${users.join(", ")}.`} The accounts stay.`;
      if (ui?.confirm !== void 0 && !await ui.confirm({ title: `Delete ${name}?`, message, confirmLabel: "Delete", tone: "danger" })) return;
      state.open.delete(name);
      write("chains.delete", { name }, (why) => {
        state.errors.set(name, why);
        state.open.add(name);
      });
    };
    const add = (event, chain) => {
      const select = event.target;
      const target = JSON.parse(select.value);
      select.value = "";
      save({ ...chain, targets: [...chain.targets, target] });
    };
    const picker = (chain) => {
      const option = (target, text) => html`<option value=${JSON.stringify(target)}>${text}</option>`;
      const others = state.chains.filter((other) => other.name !== chain.name);
      return html`<select class="add" aria-label=${`Add an upstream to ${chain.name}`} @change=${(event) => {
        add(event, chain);
      }}>
				<option value="" selected disabled hidden>+ Add upstream</option>
				${state.families.map((family) => {
        const stored = family.accounts.filter((account) => account.kind !== "builtin");
        return stored.length === 0 ? "" : html`<optgroup label=${family.label}>
						${stored.map((account) => option({ provider: family.provider, accounts: [account.name] }, account.name))}
						${option({ provider: family.provider }, "Whichever account is active")}
					</optgroup>`;
      })}
				${others.length === 0 ? "" : html`<optgroup label="Chains">${others.map((other) => option({ chain: other.name }, other.name))}</optgroup>`}
			</select>`;
    };
    const editor = (chain) => {
      const error = state.errors.get(chain.name);
      return html`<style>${STYLE}</style><div class="edit">
				${error === void 0 ? "" : html`<p class="error" role="alert">Not saved: ${error}</p>`}
				<div class="part">
					<span class="label">Tried in this order</span>
					${chain.targets.length === 0 ? "" : renderRungs(html, svg, {
        rungs: chain.targets.map(words),
        move: (from, to) => {
          save({ ...chain, targets: moved(chain.targets, from, to) });
        },
        remove: (index) => {
          save({ ...chain, targets: chain.targets.filter((_, at) => at !== index) });
        }
      })}
					${picker(chain)}
				</div>
				<label class="part">
					<span class="label">Models</span>
					<input class="field" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="All models" .value=${chain.models.join(", ")}
						@change=${(event) => {
        save({ ...chain, models: event.target.value.split(",").map((model2) => model2.trim()).filter((model2) => model2 !== "") });
      }} />
					<span class="hint">Separate ids with commas. Empty offers every model its upstreams serve.</span>
				</label>
				<div class="buttons">${ui?.renderButton?.({ label: "Delete chain", tone: "danger", run: () => {
        void remove(chain.name);
      } })}</div>
			</div>`;
    };
    const creator = () => html`<style>${STYLE}</style><div class="edit">
			<label class="part">
				<span class="label">Name</span>
				<input class="field" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="prod" .value=${state.draft ?? ""}
					@input=${(event) => {
      state.draft = event.target.value;
    }}
					@keydown=${(event) => {
      if (event.key === "Enter" && !event.isComposing) create();
    }} />
				<span class="hint">Models are then picked as name/model.</span>
			</label>
			${state.draftError === void 0 ? "" : html`<p class="error" role="alert">${state.draftError}</p>`}
			<div class="buttons">
				${ui?.renderButton?.({ label: "Create", primary: true, run: create })}
				${ui?.renderButton?.({ label: "Cancel", run: () => {
      state.draft = void 0;
      state.draftError = void 0;
      redraw();
    } })}
			</div>
		</div>`;
    const model = () => {
      const begin = () => {
        state.draft ??= "";
        redraw();
      };
      const rows = state.chains.map((chain) => ({
        id: `chain/${chain.name}`,
        title: `${chain.name}/*`,
        detail: chain.targets.length === 0 ? "Add an upstream to start using it" : chain.targets.map(line).join(" \u2192 "),
        status: state.errors.has(chain.name) ? { label: "not saved", tone: "problem" } : chain.targets.length === 0 ? { label: "empty", tone: "attention" } : { label: chain.targets.length === 1 ? "no fallback" : `${String(chain.targets.length)} upstreams`, tone: "neutral" },
        expansion: {
          expanded: state.open.has(chain.name),
          onToggle: () => {
            if (!state.open.delete(chain.name)) {
              state.open.add(chain.name);
              void read();
            }
            redraw();
          },
          body: () => editor(chain)
        }
      }));
      if (state.draft !== void 0) rows.unshift({ id: "new", title: "New chain", expansion: { expanded: true, onToggle: () => {
        state.draft = void 0;
        state.draftError = void 0;
        redraw();
      }, body: creator } });
      else if (rows.length === 0 && state.read === "ready") rows.push({ id: "none", title: "No chains yet", detail: "A chain tries several accounts or providers in order, under one name." });
      return {
        read: state.read,
        words: {
          empty: "No chains yet.",
          reading: "Reading the chains\u2026",
          failed: "The chains could not be read.",
          stale: "The last read failed; what an earlier read found is still shown."
        },
        groups: rows.length === 0 ? [] : [{ id: "chains", heading: "Fallback chains", rows, headingAction: { id: "new", label: "New chain", disabled: state.draft !== void 0, run: begin } }],
        ...state.chains.length === 0 ? {} : { notes: ["A request goes to the first upstream that has the model and can answer."] }
      };
    };
    return {
      dispose: () => {
        state.panel = void 0;
      },
      contributions: {
        globalPanels: [{
          id: "chains",
          title: "Fallback chains",
          order: 41,
          icon: svg`<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 7h10M4 12h14M4 17h7"></path></svg>`,
          render: (panel) => {
            if (ui?.renderList === void 0 || ui.renderButton === void 0) return html`<p>This page needs a newer PI WEB on this machine.</p>`;
            state.panel = panel;
            if (!state.started) {
              state.started = true;
              void read();
            }
            const retry = state.read === "failed" ? ui.renderButton({ label: "Try again", run: () => {
              state.read = "reading";
              redraw();
              void read();
            } }) : "";
            return html`${retry}${ui.renderList(model())}`;
          }
        }]
      }
    };
  }
};
var chains_plugin_default = plugin;
export {
  chains_plugin_default as default,
  words
};
