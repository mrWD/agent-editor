import { createEffect, createSignal, For, Match, on, onCleanup, onMount, Show, Switch, type JSX } from 'solid-js';
import { go, taskHref } from '../app/router';
import { chatAgents } from '../core/chats';
import { core } from '../core/client';
import {
  failedStep,
  migrationForAgent,
  NOTHING,
  pickDatabase,
  planForAgent,
  rowsForAgent,
  safeForAgent,
  selectAll,
  tabKey,
  trialForAgent,
  trialVerdict,
  type Catalogue,
  type DbRows,
  type DbState,
  type DbTab,
  type DbTable,
  type Migration,
  type PlanReading,
  type TableSize,
  type Trial,
} from '../core/database';
import { tookWords } from '../core/api';
import { createKept } from '../core/kept';
import { addShown } from '../core/previewState';
import { addChat, agentOf, setChatWrites, state as store } from '../core/store';
import { openInEditor } from '../core/work';
import { CatalogueView, PlanView, SnapshotView } from './DbChecks';
import { DbMigration } from './DbMigration';
import { DbTree } from './DbTree';
import { handToAgent } from './handToAgent';
import { Marked, SETTLE } from './PreviewApi';

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

const ENGINES = { postgres: 'PostgreSQL', mysql: 'MySQL', sqlite: 'SQLite', other: '' } as const;

/**
 * The Preview of what a task does to a database, as a workbench. On the left the migrations of the
 * project, the task's own first and marked, and the tables with their size, columns and indexes;
 * at their foot the catalogue, the trial and the snapshot. On the right the query, and beside it a
 * tab for each migration that is opened: its steps with their lines in the file and the lock each
 * takes, what that comes to, and its way back. The trial runs the migrations, takes them back and
 * runs them again on the task's own database.
 */
export function DatabaseView(props: { taskId: string }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- made anew for each task
  const taskId = props.taskId;
  const [db, setDb] = createKept<DbState | null>(`task:${taskId}:db.state`, null);
  const [picked, setPicked] = createKept<string>(`task:${taskId}:db.picked`, '');
  const [tables, setTables] = createKept<DbTable[] | null>(`task:${taskId}:db.tables`, null);
  /** How large each table is, as the catalogue has it, with the database it is of. PostgreSQL alone tells. */
  const [sized, setSized] = createKept<{ database: string; sizes: TableSize[] | null } | null>(
    `task:${taskId}:db.sizes`,
    null,
  );
  const [sql, setSql] = createKept<string>(`task:${taskId}:db.sql`, '');
  /** What the last query gave, with the database it was asked of: rows of one are not shown under another. */
  const [asked, setAsked] = createKept<{ database: string; sql: string; rows: DbRows } | null>(
    `task:${taskId}:db.rows`,
    null,
  );
  const rows = () => (asked() && asked()!.database === database()?.id ? asked() : null);
  const [trial, setTrial] = createKept<Trial | null>(`task:${taskId}:db.trial`, null);
  const [catalogued, setCatalogued] = createKept<{ database: string; found: Catalogue } | null>(
    `task:${taskId}:db.catalogue`,
    null,
  );
  /** The tabs open beside the query, and the one on show. */
  const [tabs, setTabs] = createKept<DbTab[]>(`task:${taskId}:db.tabs`, []);
  const [onTab, setOnTab] = createKept<string>(`task:${taskId}:db.on`, 'query');
  /** Migrations the task left alone, read when they are opened, by path. */
  const [opened, setOpened] = createKept<Record<string, Migration | string>>(`task:${taskId}:db.opened`, {});
  const [problem, setProblem] = createSignal<string | null>(null);
  const [tablesProblem, setTablesProblem] = createSignal<string | null>(null);
  const [queryProblem, setQueryProblem] = createSignal<string | null>(null);
  const [write, setWrite] = createSignal(false);
  /** The plan of the query in the box, with the database and the query it is the plan of. */
  const [planned, setPlanned] = createKept<{ database: string; sql: string; reading: PlanReading } | null>(
    `task:${taskId}:db.plan`,
    null,
  );
  const plan = () => (planned() && planned()!.database === database()?.id ? planned() : null);
  /** Whether "Explain" may run the query for real, to see what happens beside what is expected. */
  const [forReal, setForReal] = createSignal(false);
  const [busy, setBusy] = createSignal<'query' | 'plan' | 'trial' | 'save' | null>(null);
  /** The trial is asked for and waits for a second press: it changes the database. */
  const [armed, setArmed] = createSignal(false);
  const [setting, setSetting] = createSignal(false);
  const [handed, setHanded] = createSignal<string | null>(null);
  /** The migration whose review was last handed to an agent to make safe. */
  const [askedSafe, setAskedSafe] = createSignal<string | null>(null);

  const database = () => pickDatabase(db()?.databases ?? [], picked());
  const engine = () => database()?.engine ?? null;
  const sizes = () => (sized()?.database === database()?.id ? (sized()?.sizes ?? null) : null);
  const catalogue = () => (catalogued()?.database === database()?.id ? catalogued()!.found : null);

  /** Counts the readings of the tables: an answer that comes after a newer question is dropped. */
  let tablesAsked = 0;
  const loadTables = async () => {
    const now = database();
    const mine = ++tablesAsked;
    if (!now?.ready) {
      setTables(null);
      setTablesProblem(null);
      return;
    }
    try {
      const found = await core.request<{ tables: DbTable[]; sizes?: TableSize[] | null }>('db.schema', {
        taskId,
        database: now.id,
      });
      if (mine !== tablesAsked) return;
      setTables(found.tables);
      setSized({ database: now.id, sizes: found.sizes ?? null });
      setTablesProblem(null);
    } catch (error) {
      if (mine === tablesAsked) setTablesProblem(said(error));
    }
  };

  // One reading at a time; one asked for meanwhile follows it.
  let reading = false;
  let again = false;
  /** `withTables` is false for a change in the files: a migration is a file, the tables are not. */
  const load = async (withTables = true) => {
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    try {
      const before = database()?.id;
      const ready = database()?.ready;
      setDb(await core.request<DbState>('db.get', { taskId }));
      setProblem(null);
      if (withTables || database()?.id !== before || database()?.ready !== ready) await loadTables();
    } catch (error) {
      setProblem(said(error));
    } finally {
      reading = false;
      if (again) {
        again = false;
        void load();
      }
    }
  };

  onMount(() => {
    void load();
    let soon: ReturnType<typeof setTimeout> | undefined;
    const stop = core.onEvent((event) => {
      if (event.event === 'link.open') void load();
      if (event.data?.taskId !== taskId) return;
      // A migration is a file of the task; a database comes and goes with what the task runs.
      const files = ['files.changed', 'review.changed', 'git.changed'].includes(event.event);
      if (files || event.event === 'run.changed') {
        clearTimeout(soon);
        soon = setTimeout(() => void load(!files), SETTLE);
      }
    });
    onCleanup(() => {
      stop();
      clearTimeout(soon);
    });
  });
  // Another database picked: its tables are read, and what was read of the other one is put away.
  createEffect(
    on(
      picked,
      () => {
        setTables(null);
        setQueryProblem(null);
        void loadTables();
      },
      { defer: true },
    ),
  );

  // ----- the workbench: the tabs -----

  /** The tab on show: the one picked while it is open, else the query. */
  const shown = () => (tabs().some((one) => tabKey(one) === onTab()) ? onTab() : 'query');
  const isOn = (tab: DbTab | 'query') => shown() === tabKey(tab);
  let pane: HTMLDivElement | undefined;
  // Another tab opens at its top, not where the one before was scrolled to.
  createEffect(on(shown, () => pane?.scrollTo({ top: 0 }), { defer: true }));
  // What the trial is about to do, and the press that runs it, stand at the foot of the tab: brought into view.
  createEffect(
    on(
      armed,
      (now) => {
        if (now) setTimeout(() => pane?.scrollTo({ top: pane.scrollHeight }), 0);
      },
      { defer: true },
    ),
  );
  /** Reads a migration the task left alone, for its tab. The task's own come with the rest. */
  const readMigration = async (path: string) => {
    try {
      const found = await core.request<Migration>('db.migration', { taskId, path });
      setOpened((all) => ({ ...all, [path]: found }));
    } catch (error) {
      setOpened((all) => ({ ...all, [path]: said(error) }));
    }
  };
  const openTab = (tab: DbTab) => {
    if (!tabs().some((one) => tabKey(one) === tabKey(tab))) setTabs([...tabs(), tab]);
    setOnTab(tabKey(tab));
    if (tab.kind === 'migration' && !db()?.migrations.some((one) => one.path === tab.path))
      void readMigration(tab.path);
  };
  /** Closes a tab. When it was the one on show, the one before it is shown, and after the last the query. */
  const closeTab = (tab: DbTab) => {
    const at = tabs().findIndex((one) => tabKey(one) === tabKey(tab));
    const wasOn = isOn(tab);
    const left = tabs().filter((one) => tabKey(one) !== tabKey(tab));
    setTabs(left);
    if (wasOn) setOnTab(tabKey(left[Math.min(at, left.length) - 1] ?? 'query'));
  };
  const migrationOf = (path: string): Migration | null => {
    const own = db()?.migrations.find((one) => one.path === path);
    if (own) return own;
    const read = opened()[path];
    return typeof read === 'object' ? read : null;
  };
  const tabLabel = (tab: DbTab) =>
    tab.kind === 'migration'
      ? (db()?.listed?.find((one) => one.path === tab.path)?.name ?? migrationOf(tab.path)?.name ?? tab.path)
      : tab.kind === 'trial'
        ? 'Trial'
        : tab.kind === 'catalogue'
          ? 'Catalogue'
          : 'Snapshot';
  const tabTone = (tab: DbTab) => {
    if (tab.kind !== 'migration') return null;
    const listed = db()?.listed?.find((one) => one.path === tab.path);
    return listed?.change ? 'own' : null;
  };

  // ----- the query -----

  const run = async (text = sql()) => {
    const now = database();
    if (busy() || !now || text.trim() === '') return;
    setBusy('query');
    setQueryProblem(null);
    setHanded(null);
    try {
      const got = await core.request<DbRows>('db.query', { taskId, database: now.id, sql: text, write: write() });
      setAsked({ database: now.id, sql: text, rows: got });
      // What changed rows may have changed the tables too.
      if (write()) void loadTables();
    } catch (error) {
      setQueryProblem(said(error));
    } finally {
      setBusy(null);
    }
  };

  const explain = async (text = sql()) => {
    const now = database();
    if (busy() || !now || text.trim() === '') return;
    setBusy('plan');
    setQueryProblem(null);
    setHanded(null);
    try {
      const reading = await core.request<PlanReading>('db.explain', {
        taskId,
        database: now.id,
        sql: text,
        analyze: forReal(),
      });
      setPlanned({ database: now.id, sql: text, reading });
    } catch (error) {
      setQueryProblem(said(error));
    } finally {
      setBusy(null);
    }
  };

  const toQuery = (text: string, andRun: boolean) => {
    setSql(text);
    setOnTab('query');
    if (andRun) void run(text);
    else setTimeout(() => document.getElementById(`db-sql-${taskId}`)?.focus(), 0);
  };

  // ----- the trial -----

  const tryThem = async () => {
    if (busy()) return;
    setArmed(false);
    setBusy('trial');
    setProblem(null);
    setHanded(null);
    try {
      setTrial(await core.request<Trial>('db.try', { taskId, database: database()?.id }));
      openTab({ kind: 'trial' });
      await loadTables();
    } catch (error) {
      setProblem(said(error));
    } finally {
      setBusy(null);
    }
  };

  const show = (made: { title: string; text: string }) => {
    addShown(taskId, made.title, made.text);
    setHanded(made.title);
  };

  // ----- the ways out: the file, and the agent -----

  const openFile = (path: string, line?: number) => {
    go(taskHref(taskId, 'code'));
    setTimeout(() => openInEditor(taskId, path, line ?? 1), 0);
  };
  const task = () => store.tasks[taskId];
  const agentName = () => (task() ? agentOf(task()!)?.name : undefined) ?? 'the agent';
  const others = () => chatAgents(store.agents).filter((agent) => agent.id !== task()?.info.agentId);
  const sizeOf = (table: string) => {
    const found = sizes()?.find((one) => one.name === table);
    return found ? { rows: found.rows, bytes: found.bytes } : null;
  };
  const askSafe = async (migration: Migration, agentId: string | null) => {
    const made = safeForAgent(migration, engine(), tables(), sizeOf);
    setProblem(null);
    try {
      let chatId: string | null = null;
      if (agentId) {
        chatId = await addChat(taskId, agentId);
        await setChatWrites(chatId, true);
      }
      handToAgent(taskId, { files: [migration.path], shown: made }, chatId);
      setAskedSafe(migration.path);
    } catch (error) {
      setProblem(said(error));
    }
  };

  /** The trial's buttons: "Try" asks, the second press runs it. */
  const TrialButtons = () => (
    <Show
      when={db()?.up}
      fallback={<span class="fine">Give the command that runs the migrations under Set up to try them here.</span>}
    >
      <Show
        when={armed()}
        fallback={
          <button type="button" class="btn" disabled={busy() !== null} onClick={() => setArmed(true)}>
            {busy() === 'trial' ? 'Trying the migrations' : trial() ? 'Try again' : 'Try up, down and up again'}
          </button>
        }
      >
        <button type="button" class="btn" onClick={() => void tryThem()}>
          Run the trial
        </button>
        <button type="button" class="btn ghost" onClick={() => setArmed(false)}>
          Cancel
        </button>
      </Show>
    </Show>
  );
  const TrialWarning = () => (
    <Show when={armed() && db()}>
      <p class="banner warn db-flat db-armed" role="status">
        <span class="grow">
          The trial runs <code class="mono api-name">{db()!.up}</code>
          <Show when={db()!.down !== ''} fallback=". No command takes the migrations back, so that is not tried.">
            , takes it back with <code class="mono api-name">{db()!.down}</code> and runs it again
          </Show>
          . The commands run with the task's environment, on the database the project's own settings point at
          <Show when={database()}>; the tables are looked at in {database()!.name}</Show>. Rows the migrations drop are
          lost.
        </span>
      </p>
    </Show>
  );

  // ----- the commands of the project -----

  const [upLine, setUpLine] = createSignal('');
  const [downLine, setDownLine] = createSignal('');
  const [snapshotAt, setSnapshotAt] = createSignal('');
  const [onStart, setOnStart] = createSignal(false);
  const openSettings = () => {
    setOnStart(db()?.settings.snapshotOnStart === true);
    setUpLine(db()?.settings.up ?? '');
    setDownLine(db()?.settings.down ?? '');
    setSnapshotAt(db()?.settings.snapshot ?? '');
    setSetting(true);
  };
  const saveSettings = async () => {
    setBusy('save');
    setProblem(null);
    try {
      await core.request('db.set', {
        taskId,
        up: upLine(),
        down: downLine(),
        snapshot: snapshotAt(),
        snapshotOnStart: onStart(),
      });
      setSetting(false);
      await load();
    } catch (error) {
      setProblem(said(error));
    } finally {
      setBusy(null);
    }
  };

  const QueryPane = () => (
    <section class="db-query" aria-label="Query">
      <div class="db-query-head">
        <h2 class="api-title">Query</h2>
        <span class="grow" />
        <label class="db-write">
          <input type="checkbox" checked={write()} onChange={(event) => setWrite(event.currentTarget.checked)} />
          Allow changes
        </label>
        <span class="fine">
          {write() ? 'The query may change and delete rows.' : 'The query is run for reading only.'}
        </span>
        <Show when={engine() === 'postgres'}>
          <span class="db-query-rule" aria-hidden="true" />
          <label class="db-write">
            <input type="checkbox" checked={forReal()} onChange={(event) => setForReal(event.currentTarget.checked)} />
            Run it for real
          </label>
          <button
            type="button"
            class="btn small"
            disabled={busy() !== null || sql().trim() === '' || !database()?.ready}
            onClick={() => void explain()}
          >
            {busy() === 'plan' ? 'Asking' : 'Explain'}
          </button>
        </Show>
        <button
          type="button"
          class="btn small"
          disabled={busy() !== null || sql().trim() === '' || !database()?.ready}
          onClick={() => void run()}
        >
          {busy() === 'query' ? 'Asking' : 'Run'}
          <kbd class="db-key" aria-hidden="true">
            ⌘↵
          </kbd>
        </button>
      </div>
      <label class="sr-only" for={`db-sql-${taskId}`}>
        A query in SQL
      </label>
      <textarea
        id={`db-sql-${taskId}`}
        class="api-text mono db-sql"
        rows={Math.min(12, Math.max(4, sql().split('\n').length + 1))}
        spellcheck={false}
        placeholder="select * from orders limit 50"
        value={sql()}
        onInput={(event) => setSql(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) void run();
        }}
      />
      <Show when={engine() === 'postgres'}>
        <p class="fine">
          {forReal()
            ? 'Explain runs the query, in a session that cannot write, to see what came beside what was expected.'
            : 'Explain asks for the plan; the query is not run. Places for values (?, %s, :name) are planned for any values.'}
        </p>
      </Show>
      <Show when={!database()}>
        <p class="soft">No database of this task was found, so there is nothing to ask.</p>
      </Show>
      <Show when={queryProblem()}>
        <p class="banner danger db-flat" role="alert">
          <span class="grow">{queryProblem()}</span>
        </p>
      </Show>
      <Show when={plan()}>
        {(got) => (
          <section class="api-answer" aria-label="Plan">
            <div class="api-answer-head">
              <span class="db-kicker">Explain, said in words</span>
              <span class="fine mono db-planned">{got().sql.trim().replace(/\s+/g, ' ')}</span>
              <Show when={handed() === planForAgent(got().sql, got().reading).title}>
                <span class="fine">It goes along with your next message.</span>
              </Show>
              <button
                type="button"
                class="btn small ghost"
                onClick={() => show(planForAgent(got().sql, got().reading))}
              >
                Show it to the agent
              </button>
            </div>
            <PlanView reading={got().reading} />
          </section>
        )}
      </Show>
      <Show when={rows()}>
        {(got) => (
          <section class="api-answer db-answer" aria-label="Rows">
            <div class="api-answer-head">
              <span class="fine">
                {got().rows.said ??
                  `${got().rows.rows.length}${got().rows.more ? ' rows, the first of more' : got().rows.rows.length === 1 ? ' row' : ' rows'}`}{' '}
                · {tookWords(got().rows.took)}
              </span>
              <span class="grow" />
              <Show when={handed() === rowsForAgent(got().sql, got().rows, database()!.name).title}>
                <span class="fine">It goes along with your next message.</span>
              </Show>
              <button
                type="button"
                class="btn small ghost"
                onClick={() => show(rowsForAgent(got().sql, got().rows, database()!.name))}
              >
                Show it to the agent
              </button>
            </div>
            <Show when={got().rows.columns.length > 0}>
              <div class="db-rows" tabindex="0" role="region" aria-label="The rows the query gave">
                <table class="db-grid rows">
                  <thead>
                    <tr>
                      <For each={got().rows.columns}>{(name) => <th class="mono">{name}</th>}</For>
                    </tr>
                  </thead>
                  <tbody>
                    <For each={got().rows.rows}>
                      {(row) => (
                        <tr>
                          <For each={row}>
                            {(cell) => (
                              <td class="mono" classList={{ nothing: cell === NOTHING }}>
                                {cell}
                              </td>
                            )}
                          </For>
                        </tr>
                      )}
                    </For>
                  </tbody>
                </table>
              </div>
            </Show>
          </section>
        )}
      </Show>
    </section>
  );

  const TrialPane = () => (
    <section class="db-review db-trial" aria-label="The trial of the migrations">
      <div class="db-review-head">
        <h2 class="api-title">Trial</h2>
        <span class="fine">
          up, down and up again, with the project's own commands, on{' '}
          {trial()?.database ?? database()?.name ?? 'the task’s own database'}
        </span>
        <span class="grow" />
        <Show when={trial()}>
          {(tried) => (
            <>
              <Show when={handed() === trialForAgent(tried()).title}>
                <span class="fine">It goes along with your next message.</span>
              </Show>
              <button type="button" class="btn small ghost" onClick={() => show(trialForAgent(tried()))}>
                Show it to the agent
              </button>
            </>
          )}
        </Show>
      </div>
      <Show
        when={trial()}
        fallback={
          <p class="soft">
            Not run yet. The trial runs the migrations, takes them back and runs them again, and says what that did to
            the tables and whether taking them back left them as they were.
          </p>
        }
      >
        {(tried) => (
          <>
            <div
              class="db-verdict db-trial-verdict"
              data-tone={
                trialVerdict(tried()).tone === 'bad' ? 'bad' : trialVerdict(tried()).tone === 'good' ? 'good' : 'plain'
              }
            >
              <strong data-tone={trialVerdict(tried()).tone}>{trialVerdict(tried()).text}</strong>
            </div>
            <ol class="db-ran">
              <For each={tried().steps}>
                {(step) => (
                  <li>
                    <span class="tag mono" data-tone={step.ok ? 'good' : 'failed'}>
                      {step.ok ? 'ok' : 'failed'}
                    </span>
                    <span>{step.name}</span>
                    <code class="mono fine">{step.command}</code>
                    <span class="fine">{tookWords(step.took)}</span>
                    <Show when={step.output}>
                      <details class="api-more" open={!step.ok}>
                        <summary>What it printed</summary>
                        <pre class="api-body mono">{step.output}</pre>
                      </details>
                    </Show>
                  </li>
                )}
              </For>
            </ol>
            <Show when={tried().does && !failedStep(tried())}>
              <h3 class="db-kicker">What the migrations did to the tables</h3>
              <Show
                when={tried().does!.length > 0}
                fallback={<p class="soft">Nothing: the tables are the same before and after.</p>}
              >
                <ul class="db-steps">
                  <For each={tried().does!}>
                    {(line) => (
                      <li>
                        <Marked text={line} />
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </Show>
            <Show when={tried().left.length > 0}>
              <h3 class="db-kicker" data-level="breaking">
                What taking them back left behind
              </h3>
              <ul class="db-steps">
                <For each={tried().left}>
                  {(line) => (
                    <li class="danger">
                      <Marked text={line} />
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </>
        )}
      </Show>
      <TrialWarning />
      <div class="db-review-foot">
        <TrialButtons />
      </div>
    </section>
  );

  return (
    <div class="api db">
      <div class="preview-bar">
        <Show
          when={(db()?.databases.length ?? 0) > 0}
          fallback={
            <span class="fine">
              {db() ? 'No database of this task was found.' : 'Looking for the databases of this task'}
            </span>
          }
        >
          <label class="fine" for={`db-pick-${taskId}`}>
            Database
          </label>
          <select
            id={`db-pick-${taskId}`}
            class="issue-place"
            value={database()?.id ?? ''}
            onChange={(event) => setPicked(event.currentTarget.value)}
          >
            <For each={db()?.databases ?? []}>{(one) => <option value={one.id}>{one.name}</option>}</For>
          </select>
          <Show when={database()}>
            <span class="fine db-state">
              <span class="db-state-dot" data-ready={database()!.ready ? 'yes' : 'no'} aria-hidden="true" />
              {[ENGINES[database()!.engine], database()!.ready ? 'can be asked' : ''].filter(Boolean).join(', ')}
              <Show when={database()!.note}>
                {ENGINES[database()!.engine] ? '. ' : ''}
                {database()!.note}
              </Show>
            </span>
          </Show>
          <Show when={database()?.shared}>
            <span
              class="tag accent"
              title="The compose file names its volume itself, or its address is not on this computer"
            >
              other tasks may use it
            </span>
          </Show>
        </Show>
        <span class="grow" />
        <button
          type="button"
          class="btn small ghost"
          aria-expanded={setting()}
          onClick={() => (setting() ? setSetting(false) : openSettings())}
        >
          Set up
        </button>
      </div>
      <Show when={setting()}>
        <form
          class="api-setup"
          aria-label="How the migrations are run"
          onSubmit={(event) => {
            event.preventDefault();
            void saveSettings();
          }}
        >
          <label for={`db-up-${taskId}`}>Run the migrations</label>
          <input
            id={`db-up-${taskId}`}
            class="field mono"
            spellcheck={false}
            placeholder={db()?.tool?.up || 'a command, run in the folder of the task with its environment'}
            value={upLine()}
            onInput={(event) => setUpLine(event.currentTarget.value)}
          />
          <label for={`db-down-${taskId}`}>Take them back</label>
          <input
            id={`db-down-${taskId}`}
            class="field mono"
            spellcheck={false}
            placeholder={db()?.tool?.down.replace('{n}', '1') || 'a command that undoes what the one above did'}
            value={downLine()}
            onInput={(event) => setDownLine(event.currentTarget.value)}
          />
          <label for={`db-snapshot-${taskId}`}>Where the snapshot is kept</label>
          <input
            id={`db-snapshot-${taskId}`}
            class="field mono"
            spellcheck={false}
            placeholder="~/snapshots/shop.dump, a file outside the project"
            value={snapshotAt()}
            onInput={(event) => setSnapshotAt(event.currentTarget.value)}
          />
          <span />
          <label
            class="api-set-tick"
            title="Off: a task's new database stays empty until the snapshot is put back by hand. On: at the first start of a task from Run its database is started alone, the snapshot goes in, the migrations run over it, and then the rest starts. Only into a database that has no tables, and never into one other tasks may use."
          >
            <input type="checkbox" checked={onStart()} onChange={(event) => setOnStart(event.currentTarget.checked)} />
            Put it into the empty database of a task when the task is first started
          </label>
          <span />
          <span class="api-setup-end">
            <button type="submit" class="btn small" disabled={busy() !== null}>
              Save
            </button>
            <button type="button" class="btn small ghost" onClick={() => setSetting(false)}>
              Cancel
            </button>
            <span class="fine">Kept for the project. Leave one empty to use what the project's own tool gives.</span>
          </span>
        </form>
      </Show>
      <Show when={problem()}>
        <p class="banner danger flush" role="alert">
          <span class="grow">{problem()}</span>
          <button type="button" class="btn tiny" onClick={() => setProblem(null)}>
            Dismiss
          </button>
        </p>
      </Show>
      <Show when={db()} fallback={<p class="bottom-note">Reading the migrations of this task</p>}>
        {(now) => (
          <div class="db-bench">
            <DbTree
              taskId={taskId}
              db={now()}
              database={database()}
              tables={tables()}
              tablesProblem={tablesProblem()}
              sizes={sizes()}
              catalogue={catalogue()}
              trial={trial()}
              on={onTab()}
              busy={busy() !== null}
              onOpen={openTab}
              onRows={(table) => toQuery(selectAll(database()!.engine, table), true)}
            />
            <div class="db-main">
              <nav class="db-tabs" aria-label="Open in the workbench">
                <button
                  type="button"
                  class="db-tab"
                  classList={{ on: isOn('query') }}
                  aria-current={isOn('query') ? 'page' : undefined}
                  onClick={() => setOnTab('query')}
                >
                  Query
                </button>
                <For each={tabs()}>
                  {(tab) => (
                    <div class="db-tab" classList={{ on: isOn(tab) }}>
                      <button
                        type="button"
                        class="db-tab-pick"
                        aria-current={isOn(tab) ? 'page' : undefined}
                        title={tab.kind === 'migration' ? tab.path : undefined}
                        onClick={() => setOnTab(tabKey(tab))}
                      >
                        <Show when={tabTone(tab)}>
                          <span class="db-dot" data-tone="warn" aria-hidden="true" />
                        </Show>
                        <span classList={{ mono: tab.kind === 'migration' }}>{tabLabel(tab)}</span>
                      </button>
                      <button
                        type="button"
                        class="db-tab-close"
                        aria-label={`Close ${tabLabel(tab)}`}
                        onClick={() => closeTab(tab)}
                      >
                        <svg viewBox="0 0 16 16" aria-hidden="true">
                          <path d="M4 4l8 8M12 4l-8 8" />
                        </svg>
                      </button>
                    </div>
                  )}
                </For>
              </nav>
              <div class="db-pane" ref={pane}>
                <Show when={isOn('query')}>
                  <QueryPane />
                </Show>
                <For each={tabs()}>
                  {(tab) => (
                    <Show when={isOn(tab)}>
                      <Switch>
                        <Match when={tab.kind === 'migration' ? tab : null}>
                          {(one) => (
                            <DbMigration
                              migration={migrationOf(one().path)}
                              problem={
                                typeof opened()[one().path] === 'string' ? (opened()[one().path] as string) : null
                              }
                              tool={now().tool}
                              listed={now().listed ?? []}
                              database={database()}
                              tables={tables()}
                              sizes={sizes()}
                              trial={
                                <Show when={now().migrations.some((own) => own.path === one().path)}>
                                  <TrialButtons />
                                </Show>
                              }
                              warning={<TrialWarning />}
                              handed={handed()}
                              showTitle={
                                migrationOf(one().path)
                                  ? migrationForAgent(migrationOf(one().path)!, engine(), tables(), sizeOf).title
                                  : ''
                              }
                              asked={askedSafe() === one().path}
                              agentName={agentName()}
                              others={others()}
                              onOpenFile={openFile}
                              onShow={() =>
                                show(migrationForAgent(migrationOf(one().path)!, engine(), tables(), sizeOf))
                              }
                              onAsk={(agentId) => void askSafe(migrationOf(one().path)!, agentId)}
                            />
                          )}
                        </Match>
                        <Match when={tab.kind === 'trial'}>
                          <TrialPane />
                        </Match>
                        <Match when={tab.kind === 'catalogue' && database()?.engine === 'postgres'}>
                          <CatalogueView
                            taskId={taskId}
                            database={database()!}
                            onUse={(text) => toQuery(text, false)}
                            onShow={show}
                            onRead={setCatalogued}
                          />
                        </Match>
                        <Match when={tab.kind === 'catalogue'}>
                          <p class="soft">
                            The catalogue is read for PostgreSQL only so far
                            {database() ? `, and ${database()!.name} is not one` : ''}.
                          </p>
                        </Match>
                        <Match when={tab.kind === 'snapshot' && database()}>
                          <SnapshotView
                            taskId={taskId}
                            db={now()}
                            database={database()!}
                            onChanged={() => void load()}
                          />
                        </Match>
                        <Match when={tab.kind === 'snapshot'}>
                          <p class="soft">No database of this task was found to keep a snapshot of.</p>
                        </Match>
                      </Switch>
                    </Show>
                  )}
                </For>
              </div>
            </div>
          </div>
        )}
      </Show>
    </div>
  );
}
