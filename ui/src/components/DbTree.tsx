import { createSignal, For, Show, type JSX } from 'solid-js';
import {
  bytesWords,
  catalogueWords,
  migrationRows,
  migrationVerdict,
  shortCount,
  shortKind,
  tabKey,
  touched,
  trialShort,
  LATEST_SHOWN,
  type Catalogue,
  type DbState,
  type DbTab,
  type DbTable,
  type ListedMigration,
  type TableSize,
  type TaskDatabase,
  type Trial,
} from '../core/database';
import { span } from './bits';

/** How many columns and indexes of an opened table are shown before "N more": the ones the task touches first. */
const FIRST_COLUMNS = 6;
const FIRST_INDEXES = 2;

const Chevron = (props: { open: boolean }) => (
  <svg class="db-chevron" viewBox="0 0 16 16" aria-hidden="true">
    <path d={props.open ? 'M4 6l4 4 4-4' : 'M6 4l4 4-4 4'} />
  </svg>
);

/**
 * The left of the Database view: the migrations of the project, the task's own first and marked,
 * then the tables with their size, each opening to its columns and indexes, and at the foot the
 * catalogue, the trial and the snapshot. What is picked opens in the workbench beside it.
 */
export function DbTree(props: {
  taskId: string;
  db: DbState;
  database: TaskDatabase | null;
  tables: DbTable[] | null;
  tablesProblem: string | null;
  sizes: TableSize[] | null;
  catalogue: Catalogue | null;
  trial: Trial | null;
  on: string;
  busy: boolean;
  onOpen: (tab: DbTab) => void;
  onRows: (table: string) => void;
}): JSX.Element {
  const [filter, setFilter] = createSignal('');
  const [allMigrations, setAllMigrations] = createSignal(false);
  const [open, setOpen] = createSignal<Record<string, boolean>>({});
  const [whole, setWhole] = createSignal<Record<string, boolean>>({});
  const listed = () => props.db.listed ?? [];
  const rows = () => migrationRows(listed(), allMigrations(), filter());
  const marks = () => touched(props.db.migrations);
  const sizeOf = (name: string) => props.sizes?.find((one) => one.name === name) ?? null;
  const engine = () => props.database?.engine ?? null;
  const toneOf = (one: ListedMigration) => {
    const read = props.db.migrations.find((migration) => migration.path === one.path);
    if (!read || read.change === 'deleted') return 'plain';
    return migrationVerdict(read, engine(), props.tables, () => null).tone;
  };
  const toneWords = { good: 'nothing in it stands out', warn: 'needs a look', bad: 'loses data or fails', plain: '' };
  const wanted = () => filter().trim().toLowerCase();
  const tables = () =>
    (props.tables ?? []).filter(
      (table) =>
        wanted() === '' ||
        table.name.toLowerCase().includes(wanted()) ||
        table.columns.some((column) => column.name.toLowerCase().includes(wanted())),
    );
  const total = () => (props.sizes ? props.sizes.reduce((sum, one) => sum + one.bytes, 0) : null);

  const MigrationRow = (row: { one: ListedMigration }) => {
    const key = () => tabKey({ kind: 'migration', path: row.one.path });
    const tone = () => (row.one.change ? toneOf(row.one) : null);
    return (
      <li>
        <button
          type="button"
          class="db-tree-row"
          classList={{ own: row.one.change !== null }}
          aria-current={props.on === key() ? 'true' : undefined}
          title={row.one.path}
          onClick={() => props.onOpen({ kind: 'migration', path: row.one.path })}
        >
          <Show when={tone()} fallback={<span class="db-dot-space" aria-hidden="true" />}>
            <span class="db-dot" data-tone={tone()!} aria-hidden="true" />
          </Show>
          <span class="mono db-tree-name">{row.one.name}</span>
          <Show when={row.one.change}>
            <span class="db-chip" data-tone={row.one.change === 'deleted' ? 'bad' : undefined}>
              {row.one.change === 'modified' ? 'changed' : row.one.change === 'deleted' ? 'removed' : 'new'}
            </span>
            <Show when={toneWords[tone()!]}>
              <span class="sr-only">, {toneWords[tone()!]}</span>
            </Show>
          </Show>
        </button>
      </li>
    );
  };

  const TableRow = (row: { table: DbTable }) => {
    const name = () => row.table.name;
    const isOpen = () => open()[name()] ?? (wanted() !== '' && !name().toLowerCase().includes(wanted()));
    const size = () => sizeOf(name());
    const columnMark = (column: string) =>
      marks().added.has(`${name()}.${column}`) ? 'new' : marks().changed.has(`${name()}.${column}`) ? 'changed' : null;
    const columns = () => {
      const all = row.table.columns;
      const first = [...all.filter((one) => columnMark(one.name)), ...all.filter((one) => !columnMark(one.name))];
      return whole()[name()]
        ? first
        : first.slice(0, Math.max(FIRST_COLUMNS, first.filter((one) => columnMark(one.name)).length));
    };
    const indexes = () => {
      const isNew = (index: string) => marks().indexes.has(`${name()}.${index}`);
      const all = [
        ...row.table.indexes.filter((one) => isNew(one.name)),
        ...row.table.indexes.filter((one) => !isNew(one.name)),
      ];
      return whole()[name()] ? all : all.slice(0, Math.max(FIRST_INDEXES, all.filter((one) => isNew(one.name)).length));
    };
    const more = () => row.table.columns.length - columns().length + (row.table.indexes.length - indexes().length);
    return (
      <li>
        <button
          type="button"
          class="db-tree-row"
          aria-expanded={isOpen()}
          onClick={() => setOpen((all) => ({ ...all, [name()]: !isOpen() }))}
        >
          <Chevron open={isOpen()} />
          <span class="mono db-tree-name">{name()}</span>
          <Show when={marks().tables.has(name())}>
            <span class="db-dot" data-tone="warn" role="img" aria-label="Changed by this task's migrations" />
          </Show>
          <span
            class="mono db-tree-size"
            title={
              size()
                ? `About ${shortCount(size()!.rows)} rows, as the planner counts them; ${bytesWords(size()!.bytes)} with its indexes`
                : undefined
            }
          >
            {size()
              ? [size()!.rows > 0 ? shortCount(size()!.rows) : '', bytesWords(size()!.bytes)]
                  .filter(Boolean)
                  .join(' · ')
              : `${row.table.columns.length} ${row.table.columns.length === 1 ? 'column' : 'columns'}`}
          </span>
        </button>
        <Show when={isOpen()}>
          <div class="db-tree-inside">
            <ul class="db-cols" aria-label={`The columns of ${name()}`}>
              <For each={columns()}>
                {(column) => (
                  <li
                    class="db-col"
                    title={`${column.nullable ? 'May be empty' : 'Never empty'}${column.default ? `, ${column.default} by default` : ''}`}
                  >
                    <span class="mono db-col-name" classList={{ marked: columnMark(column.name) !== null }}>
                      {column.name}
                    </span>
                    <Show when={columnMark(column.name) === 'changed'}>
                      <span class="db-dot" data-tone="warn" role="img" aria-label="Changed by this task" />
                    </Show>
                    <Show when={columnMark(column.name) === 'new'}>
                      <span class="db-chip">new</span>
                    </Show>
                    <span class="mono db-col-kind" classList={{ marked: columnMark(column.name) === 'changed' }}>
                      {shortKind(column.kind)}
                    </span>
                    <span class="sr-only">
                      , {column.nullable ? 'may be empty' : 'never empty'}
                      {column.default ? `, ${column.default} by default` : ''}
                    </span>
                  </li>
                )}
              </For>
            </ul>
            <Show when={row.table.indexes.length > 0}>
              <p class="db-cols-head">Indexes</p>
              <ul class="db-cols" aria-label={`The indexes of ${name()}`}>
                <For each={indexes()}>
                  {(index) => (
                    <li class="db-col" title={`${index.unique ? 'Unique, on ' : 'On '}${index.on}`}>
                      <span
                        class="mono db-col-name"
                        classList={{ marked: marks().indexes.has(`${name()}.${index.name}`) }}
                      >
                        {index.name}
                      </span>
                      <Show when={marks().indexes.has(`${name()}.${index.name}`)}>
                        <span class="db-chip">new</span>
                      </Show>
                      <span class="sr-only">
                        , {index.unique ? 'unique, ' : ''}on {index.on}
                      </span>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
            <div class="db-tree-acts">
              <Show when={more() > 0 || whole()[name()]}>
                <button
                  type="button"
                  class="db-tree-more"
                  aria-expanded={whole()[name()] === true}
                  onClick={() => setWhole((all) => ({ ...all, [name()]: !all[name()] }))}
                >
                  {whole()[name()]
                    ? 'Fewer'
                    : [
                        row.table.columns.length > columns().length
                          ? `${row.table.columns.length - columns().length} more columns`
                          : '',
                        row.table.indexes.length > indexes().length
                          ? `${row.table.indexes.length - indexes().length} more ${row.table.indexes.length - indexes().length === 1 ? 'index' : 'indexes'}`
                          : '',
                      ]
                        .filter(Boolean)
                        .join(', ')}
                </button>
              </Show>
              <span class="grow" />
              <button
                type="button"
                class="btn tiny ghost"
                aria-label={`Look at the rows of ${name()}`}
                disabled={props.busy || !props.database?.ready}
                onClick={() => props.onRows(name())}
              >
                Rows
              </button>
            </div>
          </div>
        </Show>
      </li>
    );
  };

  const FootRow = (row: { tab: DbTab; label: string; said: string }) => (
    <button
      type="button"
      class="db-foot-row"
      aria-current={props.on === tabKey(row.tab) ? 'true' : undefined}
      onClick={() => props.onOpen(row.tab)}
    >
      <span>{row.label}</span>
      <span class="fine">{row.said}</span>
      <Chevron open={false} />
    </button>
  );

  return (
    <aside class="db-tree" aria-label="Schema">
      <label class="sr-only" for={`db-filter-${props.taskId}`}>
        Filter tables and migrations
      </label>
      <input
        id={`db-filter-${props.taskId}`}
        class="field db-filter"
        type="search"
        placeholder="Filter tables and migrations"
        value={filter()}
        onInput={(event) => setFilter(event.currentTarget.value)}
      />
      <div class="db-tree-parts">
        <section class="db-tree-part" aria-labelledby={`db-migrations-${props.taskId}`}>
          <div class="db-tree-head">
            <h2 class="db-kicker" id={`db-migrations-${props.taskId}`}>
              Migrations
            </h2>
            <Show when={props.db.tool}>
              <span class="mono db-tree-count">
                {props.db.tool!.name} · {listed().length}
              </span>
            </Show>
          </div>
          <Show when={!props.db.tool && props.db.up === ''}>
            <p class="db-tree-note">
              No migration tool was found in this project. Under Set up, give the command that runs its migrations to
              try them here.
            </p>
          </Show>
          <Show when={props.db.tool && props.db.migrations.length === 0}>
            <p class="db-tree-note">This task has no migrations of its own.</p>
          </Show>
          <Show when={props.db.note}>
            <p class="db-tree-note">{props.db.note}</p>
          </Show>
          <ul class="db-tree-list">
            <For each={rows().own}>{(one) => <MigrationRow one={one} />}</For>
            <For each={rows().others}>{(one) => <MigrationRow one={one} />}</For>
            <Show
              when={rows().hidden > 0 || (allMigrations() && wanted() === '' && rows().others.length > LATEST_SHOWN)}
            >
              <li>
                <button
                  type="button"
                  class="db-tree-more indent"
                  aria-expanded={allMigrations()}
                  onClick={() => setAllMigrations(!allMigrations())}
                >
                  {allMigrations()
                    ? 'Fewer'
                    : `${rows().hidden} more${props.db.base ? `, all on ${props.db.base}` : ''}`}
                </button>
              </li>
            </Show>
          </ul>
        </section>

        <section class="db-tree-part" aria-labelledby={`db-tables-${props.taskId}`}>
          <div class="db-tree-head">
            <h2 class="db-kicker" id={`db-tables-${props.taskId}`}>
              Tables
            </h2>
            <Show when={props.tables}>
              <span class="mono db-tree-count">
                {props.tables!.length}
                {total() !== null ? ` · ${bytesWords(total()!)}` : ''}
              </span>
            </Show>
          </div>
          <Show when={!props.database}>
            <p class="db-tree-note">No database of this task was found.</p>
          </Show>
          <Show when={props.tablesProblem}>
            <p class="db-tree-note">{props.tablesProblem}</p>
          </Show>
          <Show when={props.database && !props.database.ready && !props.tablesProblem}>
            <p class="db-tree-note">{props.database!.note ?? 'It cannot be asked right now.'}</p>
          </Show>
          <Show when={props.tables?.length === 0}>
            <p class="db-tree-note">It has no tables yet.</p>
          </Show>
          <ul class="db-tree-list">
            <For each={tables()}>{(table) => <TableRow table={table} />}</For>
          </ul>
        </section>
      </div>
      <div class="db-tree-foot">
        <Show when={props.database?.engine === 'postgres'}>
          <FootRow
            tab={{ kind: 'catalogue' }}
            label="Catalogue"
            said={props.catalogue ? catalogueWords(props.catalogue).toLowerCase() : 'not asked yet'}
          />
        </Show>
        <Show when={props.db.up !== '' || props.trial}>
          <FootRow tab={{ kind: 'trial' }} label="Trial" said={props.trial ? trialShort(props.trial) : 'not run yet'} />
        </Show>
        <FootRow
          tab={{ kind: 'snapshot' }}
          label="Snapshot"
          said={
            !props.db.snapshot
              ? 'no place given'
              : props.db.snapshot.there
                ? `${span(Date.now() - props.db.snapshot.at)} old · ${bytesWords(props.db.snapshot.bytes)}`
                : 'nothing there yet'
          }
        />
      </div>
    </aside>
  );
}
