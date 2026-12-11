import { createResource, createSignal, For, Match, Show, Switch, type JSX } from 'solid-js';
import { core } from '../core/client';
import { NOTHING, type DbRows, type DbTable } from '../core/database';

/** How many rows of a table are shown. The file is looked at here, not worked on. */
const ROWS = 200;

/** A name as SQLite wants it written. */
const quoted = (name: string) => `"${name.replace(/"/g, '""')}"`;

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Whether a file is named the way files of SQLite usually are. One that is not may still be one. */
export const namedSqlite = (path: string) => /\.(db|sqlite|sqlite3)$/i.test(path);

/**
 * A file of SQLite, opened from the tree like any other file: its tables on
 * the left, and the first rows of the one that is picked. It is read only;
 * nothing here writes to the file. A file that turns out not to be a database
 * shows `otherwise`, which is what a file that cannot be shown always showed.
 */
export function SqliteFile(props: {
  taskId: string;
  path: string;
  otherwise: JSX.Element;
  /** Leads to where queries of the user's own are asked. */
  toQueries: () => void;
}): JSX.Element {
  const database = () => `file:${props.path}`;
  const [tables, { refetch }] = createResource(
    () => ({ taskId: props.taskId, database: database() }),
    async (asked) => (await core.request<{ tables: DbTable[] }>('db.schema', asked)).tables,
  );
  const [picked, setPicked] = createSignal<string | null>(null);
  /** The table on show: the one picked, while the file still has it, else the first. */
  const shown = () => {
    const all = tables.state === 'ready' ? tables() : [];
    return all.find((table) => table.name === picked()) ?? all[0];
  };
  const [rows] = createResource(
    () => {
      const table = shown();
      return table ? { taskId: props.taskId, database: database(), table: table.name } : null;
    },
    (asked) =>
      core.request<DbRows>('db.query', {
        taskId: asked.taskId,
        database: asked.database,
        sql: `select * from ${quoted(asked.table)} limit ${ROWS}`,
        write: false,
      }),
  );
  const count = () => (tables.state === 'ready' ? tables().length : 0);

  return (
    <Switch>
      <Match when={tables.state === 'pending' || tables.state === 'unresolved'}>
        <div class="center-note">
          <p>Reading the database</p>
        </div>
      </Match>
      {/* Not a database after all, or one that cannot be read: what such a file always showed. */}
      <Match when={tables.state === 'errored'}>{props.otherwise}</Match>
      <Match when={true}>
        <section class="sqlite" aria-label={`The database ${props.path}`}>
          <div class="sqlite-head">
            <span class="grow">
              A database of SQLite with {count()} {count() === 1 ? 'table' : 'tables'}. It is only read here.
            </span>
            <button type="button" class="btn tiny ghost" onClick={() => void refetch()}>
              Read it again
            </button>
            <button type="button" class="btn tiny" onClick={() => props.toQueries()}>
              Ask it a query in Preview
            </button>
          </div>
          <Show
            when={count() > 0}
            fallback={
              <div class="center-note">
                <p>It has no tables yet.</p>
              </div>
            }
          >
            <div class="sqlite-body">
              <ul class="sqlite-tables" aria-label="Tables">
                <For each={tables()}>
                  {(table) => (
                    <li>
                      <button
                        type="button"
                        class="mono"
                        aria-pressed={shown()?.name === table.name}
                        onClick={() => setPicked(table.name)}
                      >
                        <span class="grow">{table.name}</span>
                        <span class="fine">{table.columns.length}</span>
                      </button>
                    </li>
                  )}
                </For>
              </ul>
              <div class="sqlite-table">
                <Show when={shown()}>
                  {(table) => (
                    <>
                      <p class="sqlite-columns mono">
                        <For each={table().columns}>
                          {(column) => (
                            <span>
                              {column.name} <span class="fine">{column.kind || 'any'}</span>
                            </span>
                          )}
                        </For>
                      </p>
                      <Switch>
                        <Match when={rows.state === 'errored'}>
                          <p class="banner danger" role="alert">
                            {said(rows.error)}
                          </p>
                        </Match>
                        <Match when={rows.state === 'ready' && rows()}>
                          {(got) => (
                            <>
                              <p class="fine">
                                {got().rows.length === 0
                                  ? 'No rows.'
                                  : got().more || got().rows.length >= ROWS
                                    ? `The first ${got().rows.length} rows.`
                                    : `${got().rows.length} ${got().rows.length === 1 ? 'row' : 'rows'}.`}
                              </p>
                              <Show when={got().rows.length > 0}>
                                <div class="db-rows" tabindex="0" role="region" aria-label={`Rows of ${table().name}`}>
                                  <table class="db-grid rows">
                                    <thead>
                                      <tr>
                                        <For each={got().columns}>{(name) => <th class="mono">{name}</th>}</For>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      <For each={got().rows}>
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
                            </>
                          )}
                        </Match>
                        <Match when={true}>
                          <p class="fine">Reading the rows</p>
                        </Match>
                      </Switch>
                    </>
                  )}
                </Show>
              </div>
            </div>
          </Show>
        </section>
      </Match>
    </Switch>
  );
}
