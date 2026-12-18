import { createSignal, For, onCleanup, Show, type JSX } from 'solid-js';
import {
  bytesWords,
  filledWords,
  catalogueForAgent,
  catalogueWords,
  countWords,
  planWords,
  type Catalogue,
  type DbState,
  type PlanReading,
  type Restored,
  type TaskDatabase,
} from '../core/database';
import { core } from '../core/client';
import { createKept } from '../core/kept';
import { whenLabel } from './bits';
import { Marked } from './PreviewApi';

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The plan of a query, read: how it was come by, what is wrong with it, and its steps. */
export function PlanView(props: { reading: PlanReading }): JSX.Element {
  return (
    <section class="api-trace db-plan" aria-label="The plan of the query">
      <p class="fine">{planWords(props.reading)}</p>
      <Show when={props.reading.findings.length > 0} fallback={<p class="soft">Nothing in the plan stands out.</p>}>
        <ul class="api-findings" aria-label="What the plan shows">
          <For each={props.reading.findings}>
            {(one) => (
              <li>
                <Marked text={one} />
              </li>
            )}
          </For>
        </ul>
      </Show>
      <ol class="db-plan-steps mono" aria-label="The steps of the plan, the outermost first">
        <For each={props.reading.lines}>
          {(line) => <li style={{ 'padding-left': `${line.depth * 16}px` }}>{line.text}</li>}
        </For>
      </ol>
    </section>
  );
}

/**
 * What the database's own catalogue says of its tables and indexes: how large
 * each table is, a key with no index, the same index twice, an index nobody
 * used. Asked for with a press: it is a question to the database.
 */
export function CatalogueView(props: {
  taskId: string;
  database: TaskDatabase;
  /** Puts a statement into the query box, for the user to look at and run. */
  onUse: (sql: string) => void;
  onShow: (made: { title: string; text: string }) => void;
  /** Told what the catalogue said, for what stands beside the tables. */
  onRead?: (read: { database: string; found: Catalogue }) => void;
}): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- made anew for each task
  const taskId = props.taskId;
  const [read, setRead] = createKept<{ database: string; found: Catalogue } | null>(
    `task:${taskId}:db.catalogue`,
    null,
  );
  const [busy, setBusy] = createSignal(false);
  const [problem, setProblem] = createSignal<string | null>(null);
  const found = () => (read()?.database === props.database.id ? read()!.found : null);

  const look = async () => {
    if (busy()) return;
    const of = props.database.id;
    setBusy(true);
    setProblem(null);
    try {
      const now = { database: of, found: await core.request<Catalogue>('db.catalogue', { taskId, database: of }) };
      setRead(now);
      props.onRead?.(now);
    } catch (error) {
      setProblem(said(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section class="db-part" aria-label="What the catalogue says">
      <div class="db-head">
        <h2 class="api-title">
          Catalogue
          <Show when={found()}>{(now) => <span class="fine"> {catalogueWords(now())}</span>}</Show>
        </h2>
        <span class="grow" />
        <Show when={found()}>
          {(now) => (
            <button
              type="button"
              class="btn small ghost"
              onClick={() => props.onShow(catalogueForAgent(now(), props.database.name))}
            >
              Show it to the agent
            </button>
          )}
        </Show>
        <button type="button" class="btn small" disabled={busy() || !props.database.ready} onClick={() => void look()}>
          {busy() ? 'Asking' : found() ? 'Look again' : 'Look at the catalogue'}
        </button>
      </div>
      <Show when={!found() && !problem()}>
        <p class="fine">
          The database keeps count of itself. Asked, it says how large each table is, which key to another table has no
          index, which index is there twice, and which nobody used.
        </p>
      </Show>
      <Show when={problem()}>
        <p class="soft">{problem()}</p>
      </Show>
      <Show when={found()}>
        {(now) => (
          <>
            <Show when={now().findings.length > 0}>
              <ul class="api-findings" aria-label="What the catalogue shows">
                <For each={now().findings}>
                  {(one) => (
                    <li data-kind={one.kind}>
                      <Marked text={one.text} />
                      <Show when={one.fix}>
                        {(fix) => (
                          <span class="db-fix">
                            <code class="mono api-name">{fix()}</code>
                            <button
                              type="button"
                              class="btn tiny ghost"
                              aria-label={`Put it in the query: ${fix()}`}
                              onClick={() => props.onUse(fix())}
                            >
                              Put it in the query
                            </button>
                          </span>
                        )}
                      </Show>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
            <div class="api-run-wrap">
              <table class="api-run api-queries">
                <caption class="sr-only">The tables of {props.database.name}, the largest first</caption>
                <thead>
                  <tr>
                    <th scope="col">Table</th>
                    <th scope="col">Rows</th>
                    <th scope="col">Size</th>
                    <th scope="col">Read whole</th>
                    <th scope="col">By an index</th>
                  </tr>
                </thead>
                <tbody>
                  <For each={now().tables}>
                    {(table) => (
                      <tr>
                        <td class="mono api-query">{table.name}</td>
                        <td class="mono">{countWords(table.rows)}</td>
                        <td class="mono">{bytesWords(table.bytes)}</td>
                        <td class="mono">{countWords(table.readWhole)}</td>
                        <td class="mono">{countWords(table.readByIndex)}</td>
                      </tr>
                    )}
                  </For>
                </tbody>
              </table>
            </div>
            <p class="fine">
              The rows are the planner’s count, about right after an <code class="mono api-name">analyze</code>. How
              often a table or an index was read is counted on this database alone: here, not where the service runs for
              its users.
            </p>
          </>
        )}
      </Show>
    </section>
  );
}

/**
 * The snapshot of data a project keeps to measure on: taken from a database
 * of a task, and put back into the task's own in place of what it holds.
 */
export function SnapshotView(props: {
  taskId: string;
  db: DbState;
  database: TaskDatabase;
  /** Called after the database was changed: its tables are read again. */
  onChanged: () => void;
}): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- made anew for each task
  const taskId = props.taskId;
  const [busy, setBusy] = createSignal<'take' | 'restore' | null>(null);
  const [armed, setArmed] = createSignal(false);
  const [problem, setProblem] = createSignal<string | null>(null);
  const [done, setDone] = createSignal<string | null>(null);
  const [restored, setRestored] = createSignal<Restored | null>(null);
  let disarm: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(disarm));

  const take = async () => {
    if (busy()) return;
    setBusy('take');
    setProblem(null);
    setDone(null);
    try {
      await core.request('db.keepSnapshot', { taskId, database: props.database.id });
      setDone(`Taken from ${props.database.name}.`);
      props.onChanged();
    } catch (error) {
      setProblem(said(error));
    } finally {
      setBusy(null);
    }
  };

  const restore = async () => {
    if (busy()) return;
    // It replaces everything the database holds: the first press only asks.
    if (!armed()) {
      setArmed(true);
      clearTimeout(disarm);
      disarm = setTimeout(() => setArmed(false), 5000);
      return;
    }
    setArmed(false);
    setBusy('restore');
    setProblem(null);
    setDone(null);
    setRestored(null);
    try {
      const went = await core.request<Restored>('db.restore', { taskId, database: props.database.id, sure: true });
      setRestored(went);
      props.onChanged();
    } catch (error) {
      setProblem(said(error));
    } finally {
      setBusy(null);
    }
  };

  const failed = () => restored()?.steps.find((step) => !step.ok) ?? null;

  return (
    <section class="db-part" aria-label="Snapshot of data">
      <h2 class="api-title">
        Snapshot
        <Show when={props.db.snapshot}>
          {(kept) => (
            <span class="fine">
              {' '}
              {kept().there ? `${bytesWords(kept().bytes)}, taken ${whenLabel(kept().at)}` : 'nothing is there yet'}
            </span>
          )}
        </Show>
      </h2>
      <Show
        when={props.db.snapshot}
        fallback={
          <p class="fine">
            A request measured on an empty database says nothing. Give a place for a snapshot under Set up, outside the
            project: then the data of one database is kept there, and every task puts it into its own with one press.
          </p>
        }
      >
        {(kept) => (
          <>
            <p class="fine mono db-snapshot-path">{kept().path}</p>
            <Show when={props.db.filled}>
              {(filled) => {
                const said = () => filledWords(filled(), whenLabel(filled().at));
                return (
                  <p class="fine db-filled" classList={{ bad: said().bad }} role="status">
                    {said().text}
                  </p>
                );
              }}
            </Show>
            <div class="api-send">
              <button
                type="button"
                class="btn"
                classList={{ armed: armed() }}
                disabled={busy() !== null || !kept().there || props.database.shared}
                title={
                  props.database.shared
                    ? 'Other tasks may keep their rows in this database: a snapshot is not put back into it'
                    : undefined
                }
                onClick={() => void restore()}
                onBlur={() => setArmed(false)}
              >
                {busy() === 'restore'
                  ? 'Putting it back'
                  : armed()
                    ? 'Press again: it replaces everything'
                    : 'Put it back'}
              </button>
              <button
                type="button"
                class="btn ghost"
                disabled={busy() !== null || !props.database.ready}
                onClick={() => void take()}
              >
                {busy() === 'take' ? 'Taking it' : 'Take one from this database'}
              </button>
              <span class="fine">
                Putting it back replaces everything <span class="mono">{props.database.name}</span> holds, then runs the
                migrations over it.
              </span>
            </div>
          </>
        )}
      </Show>
      <Show when={problem()}>
        <p class="banner danger db-flat" role="alert">
          <span class="grow">{problem()}</span>
        </p>
      </Show>
      <Show when={done()}>
        <p class="fine" role="status">
          {done()}
        </p>
      </Show>
      <Show when={restored()}>
        {(went) => (
          <div role="status">
            <p classList={{ fine: went().ok }}>
              The snapshot is in {went().database}.{' '}
              {went().steps.length === 0
                ? 'No command that runs the migrations is known, so none ran.'
                : went().ok
                  ? 'The migrations ran over it.'
                  : 'The migrations failed on it:'}
            </p>
            <Show when={failed()}>
              {(step) => (
                <pre class="api-body mono" tabindex="0" aria-label="What the migrations said">
                  {step().output}
                </pre>
              )}
            </Show>
          </div>
        )}
      </Show>
      <Show when={props.db.erasers.length > 0}>
        <p class="banner db-flat" role="note">
          <span class="grow">
            The tests of this project erase data (<span class="mono">{props.db.erasers.join('; ')}</span>). After they
            have run on a database, what is measured on it is measured on nothing: put the snapshot back first.
          </span>
        </p>
      </Show>
    </section>
  );
}
