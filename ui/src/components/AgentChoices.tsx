import { createEffect, createSignal, For, on, type JSX } from 'solid-js';
import { createKept } from '../core/kept';
import { agentOffers, type ConfigOption } from '../core/store';

/**
 * What a task can be given before its agent starts, wherever a task is started: its model, how
 * hard it thinks, whatever the agent offered to set in its last session. Home has had this for a
 * new task; an issue, an error and a finding start tasks too, and each took whatever the agent
 * was last left at. What was read last is shown at once and read again, and it is kept under
 * the same name Home keeps it under, so one screen knows what the other has read.
 */
export function createChoices(agentId: () => string) {
  const [offers, setOffers] = createKept<Record<string, ConfigOption[]>>('home.offers', {});
  /** What was picked here, by agent and setting. What is not picked stays as the agent has it. */
  const [picked, setPicked] = createSignal<Record<string, Record<string, string>>>({});
  createEffect(
    on(agentId, (id) => {
      if (!id) return;
      agentOffers(id)
        .then((found) => setOffers({ ...offers(), [id]: found }))
        .catch(() => {
          // Without them the task starts as the agent has it: nothing is lost but the choice.
        });
    }),
  );
  const offered = () => offers()[agentId()] ?? [];
  const valueOf = (option: ConfigOption) => picked()[agentId()]?.[option.id] ?? option.currentValue;
  return {
    offered,
    valueOf,
    pick: (option: ConfigOption, value: string) =>
      setPicked({ ...picked(), [agentId()]: { ...picked()[agentId()], [option.id]: value } }),
    /** Every setting on show with the value it shows: the task gets what is seen. */
    choices: (): Record<string, string> => Object.fromEntries(offered().map((option) => [option.id, valueOf(option)])),
  };
}

/**
 * What kind of thing an agent offers to set, for the small picture its box carries: its model, how
 * hard it thinks, the mode it works in. Agents name the kind, and may leave it out: then it is
 * told by what the setting is called. Whatever is none of these is "other".
 */
export function kindOf(option: Pick<ConfigOption, 'id' | 'name' | 'category'>): 'model' | 'thought' | 'mode' | 'other' {
  const said = `${option.category ?? ''} ${option.id} ${option.name}`.toLowerCase();
  if (/model/.test(said)) return 'model';
  if (/thought|think|effort|reason/.test(said)) return 'thought';
  if (/mode|permission/.test(said)) return 'mode';
  return 'other';
}

/**
 * The words a value is shown with in its closed box. A model or a mode says what it is by itself;
 * any other value ("Off", "Medium") says nothing without the setting's name, so it carries it.
 */
export function optionText(option: Pick<ConfigOption, 'id' | 'name' | 'category'>, value: { name: string }): string {
  const bare = [option.category, option.id].some((said) => said === 'model' || said === 'mode');
  return bare ? value.name : `${option.name}: ${value.name}`;
}

/** One box for each thing the agent offered to set, beside the box the agent itself is picked in. */
export function ChoiceSelects(props: { of: ReturnType<typeof createChoices>; what: string }): JSX.Element {
  return (
    <For each={props.of.offered()}>
      {(option) => (
        <select
          class="task-option"
          aria-label={option.name}
          title={option.description ?? `${option.name} of ${props.what}`}
          value={props.of.valueOf(option)}
          onChange={(event) => props.of.pick(option, event.currentTarget.value)}
        >
          <For each={option.options}>
            {(one) => (
              <option value={one.value} title={one.description ?? undefined}>
                {optionText(option, one)}
              </option>
            )}
          </For>
        </select>
      )}
    </For>
  );
}
