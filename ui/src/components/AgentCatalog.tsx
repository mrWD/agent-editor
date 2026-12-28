import { createMemo, createSignal, For, onMount, Show, type JSX } from 'solid-js';
import { agentFrom, getFirstRun, offersFor, type Found, type Group, type Offer } from '../core/onboarding';
import { saveAgent, type Settings as SettingsState } from '../core/settings';
import { reloadAgents } from '../core/store';

type Filter = 'all' | Group;

const FILTERS: { id: Filter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'terminal', label: 'On this computer' },
  { id: 'protocol', label: 'Protocol' },
  { id: 'key', label: 'API key' },
  { id: 'models', label: 'Other models' },
  { id: 'local', label: 'Local' },
];

const GROUP_TAG: Record<Group, string> = {
  terminal: 'Terminal',
  protocol: 'Protocol',
  key: 'API key',
  models: 'Models',
  local: 'Local',
};

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The catalog of ready-made agents inside Settings → Agents: installed CLIs,
 * ACP registry agents, API-key presets, other makers' models and local servers.
 * Reuses the exact preset list from the first-run setup.
 */
export function AgentCatalog(props: {
  existingNames: () => readonly string[];
  onAdded: (settings: SettingsState) => void;
  onClose: () => void;
}): JSX.Element {
  const [found, setFound] = createSignal<Found | null>(null);
  const [filter, setFilter] = createSignal<Filter>('all');
  const [query, setQuery] = createSignal('');
  const [settingUp, setSettingUp] = createSignal<string | null>(null);
  const [typed, setTyped] = createSignal<Record<string, string>>({});
  const [busy, setBusy] = createSignal(false);
  const [problem, setProblem] = createSignal<string | null>(null);

  onMount(() => {
    void getFirstRun().then(
      (first) => setFound(first.programs),
      (error) => setProblem(said(error)),
    );
  });

  const offers = createMemo(() => (found() ? offersFor(found()!) : []));

  const countOf = (id: Filter) =>
    id === 'all' ? offers().length : offers().filter((offer) => offer.preset.group === id).length;

  const visible = createMemo(() => {
    const active = filter();
    const needle = query().trim().toLowerCase();
    return offers().filter((offer) => {
      if (active !== 'all' && offer.preset.group !== active) return false;
      if (!needle) return true;
      return (
        offer.preset.title.toLowerCase().includes(needle) ||
        offer.preset.about.toLowerCase().includes(needle) ||
        GROUP_TAG[offer.preset.group].toLowerCase().includes(needle)
      );
    });
  });

  const alreadyAdded = (offer: Offer): boolean => {
    // Presets with fields (e.g. DeepSeek, OpenRouter, Local) can be added more than once for different models.
    if (offer.preset.asks.length > 0) return false;
    const made = agentFrom(offer.preset, {}, offer.program ?? undefined);
    if (!('agent' in made)) return false;
    const target = made.agent.name.toLowerCase();
    return props.existingNames().some((name) => name.toLowerCase() === target);
  };

  const openSetup = (offer: Offer) => {
    setProblem(null);
    setTyped(Object.fromEntries(offer.preset.asks.map((ask) => [ask.id, ask.value ?? ''])));
    setSettingUp(offer.preset.id);
  };

  const add = async (offer: Offer) => {
    if (busy()) return;
    setBusy(true);
    setProblem(null);
    try {
      const made = agentFrom(offer.preset, typed(), offer.program ?? undefined);
      if ('problem' in made) {
        setProblem(made.problem);
        return;
      }
      const saved = await saveAgent(made.agent);
      await reloadAgents();
      setSettingUp(null);
      props.onAdded(saved);
    } catch (error) {
      setProblem(said(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="card agent-catalog" aria-label="Ready-made agents">
      <div class="agent-catalog-head">
        <div>
          <h3 class="agent-catalog-title">Ready-made agents</h3>
          <p class="fine">Installed CLIs, Agent Client Protocol agents, API keys, other providers and local models.</p>
        </div>
        <button type="button" class="btn tiny ghost" onClick={() => props.onClose()}>
          Close
        </button>
      </div>

      <div class="agent-catalog-bar">
        <input
          type="search"
          class="field agent-catalog-search"
          aria-label="Filter ready-made agents"
          placeholder="Search Cursor, Copilot, OpenCode, DeepSeek, Ollama…"
          value={query()}
          onInput={(event) => setQuery(event.currentTarget.value)}
        />
        <div class="agent-catalog-tabs" role="group" aria-label="Agent categories">
          <For each={FILTERS.filter((one) => one.id === 'all' || countOf(one.id) > 0)}>
            {(one) => (
              <button
                type="button"
                class="btn tiny"
                classList={{ ghost: filter() !== one.id }}
                aria-pressed={filter() === one.id}
                onClick={() => setFilter(one.id)}
              >
                {one.label} <span class="agent-catalog-count">{countOf(one.id)}</span>
              </button>
            )}
          </For>
        </div>
      </div>

      <Show when={problem()}>
        <p class="banner danger flush" role="alert">
          <span class="grow">{problem()}</span>
          <button type="button" class="btn tiny" onClick={() => setProblem(null)}>
            Dismiss
          </button>
        </p>
      </Show>

      <Show when={found() !== null} fallback={<p class="fine">Looking for installed programs…</p>}>
        <Show when={visible().length > 0} fallback={<p class="fine">No ready-made agents match “{query().trim()}”.</p>}>
          <ul class="tool-presets agent-presets" aria-label="Agents that are ready to add">
            <For each={visible()}>
              {(offer) => {
                const isAdded = () => alreadyAdded(offer);
                const isOpen = () => settingUp() === offer.preset.id;
                return (
                  <li class="agent-preset-item" classList={{ open: isOpen() }}>
                    <div class="agent-preset-row">
                      <span class="tool-preset-what">
                        <span class="agent-preset-head">
                          <span class="name">{offer.preset.title}</span>
                          <Show when={filter() === 'all'}>
                            <span class="tag">{GROUP_TAG[offer.preset.group]}</span>
                          </Show>
                          <Show when={isAdded()}>
                            <span class="tag good">Added</span>
                          </Show>
                        </span>
                        <span class="fine">{offer.missing ?? offer.preset.about}</span>
                      </span>
                      <Show when={!isAdded()}>
                        <button
                          type="button"
                          class="btn small"
                          disabled={!offer.ready || busy()}
                          aria-expanded={offer.preset.asks.length > 0 ? isOpen() : undefined}
                          onClick={() =>
                            offer.preset.asks.length === 0
                              ? void add(offer)
                              : isOpen()
                                ? setSettingUp(null)
                                : openSetup(offer)
                          }
                        >
                          {offer.preset.asks.length === 0 ? 'Add' : isOpen() ? 'Close' : 'Set up'}
                        </button>
                      </Show>
                    </div>
                    <Show when={isOpen()}>
                      <form
                        class="agent-preset-form"
                        aria-label={offer.preset.title}
                        onSubmit={(event) => {
                          event.preventDefault();
                          void add(offer);
                        }}
                      >
                        <For each={offer.preset.asks}>
                          {(ask) => (
                            <div class="agent-field">
                              <label for={`preset-${offer.preset.id}-${ask.id}`}>{ask.label}</label>
                              <input
                                id={`preset-${offer.preset.id}-${ask.id}`}
                                class="field mono"
                                type={ask.secret ? 'password' : 'text'}
                                autocomplete="off"
                                spellcheck={false}
                                placeholder={ask.placeholder}
                                value={typed()[ask.id] ?? ''}
                                onInput={(event) =>
                                  setTyped((now) => ({ ...now, [ask.id]: event.currentTarget.value }))
                                }
                              />
                            </div>
                          )}
                        </For>
                        <Show when={offer.preset.asks.some((ask) => ask.secret)}>
                          <span class="fine">
                            The key is kept by the core on this computer, in its own database, as it was typed. It is
                            given to this agent and to nothing else.
                          </span>
                        </Show>
                        <div class="actions">
                          <button type="submit" class="btn small primary" disabled={busy()}>
                            Add the agent
                          </button>
                          <button type="button" class="btn small ghost" onClick={() => setSettingUp(null)}>
                            Cancel
                          </button>
                        </div>
                      </form>
                    </Show>
                  </li>
                );
              }}
            </For>
          </ul>
        </Show>
      </Show>
    </div>
  );
}
