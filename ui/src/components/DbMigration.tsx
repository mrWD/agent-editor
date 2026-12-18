import { createUniqueId, For, Show, type JSX } from 'solid-js';
import {
  backWords,
  holdsLong,
  lockHolds,
  lockStops,
  migrationVerdict,
  sizeWords,
  stepMarks,
  stepTable,
  type DbTable,
  type ListedMigration,
  type Migration,
  type MigrationTool,
  type Sized,
  type TableSize,
  type TaskDatabase,
} from '../core/database';
import { arrange, openMenuAt, type MenuItem } from '../core/menu';
import type { AgentDef } from '../core/store';
import { Marked } from './PreviewApi';

const SIGN = { good: '✓', warn: '!', bad: '✕', plain: '·' } as const;

/** The round mark the design puts before a verdict: a tick, a "!", a cross. */
const Sign = (props: { tone: keyof typeof SIGN }) => (
  <span class="db-sign" data-tone={props.tone} aria-hidden="true">
    {SIGN[props.tone]}
  </span>
);

/**
 * One migration in the workbench, under review: where it stands, what it comes to in four cells,
 * every step with its line in the file, what is written there and the lock PostgreSQL takes for it,
 * and its way back. At the foot the trial, and the ways to the agent.
 */
export function DbMigration(props: {
  migration: Migration | null;
  problem: string | null;
  tool: MigrationTool | null;
  listed: ListedMigration[];
  database: TaskDatabase | null;
  tables: DbTable[] | null;
  sizes: TableSize[] | null;
  /** The trial's buttons, as the view has them, and what it warns of before it runs. */
  trial: JSX.Element;
  warning: JSX.Element;
  handed: string | null;
  asked: boolean;
  agentName: string;
  others: AgentDef[];
  onOpenFile: (path: string, line?: number) => void;
  onShow: () => void;
  onAsk: (agentId: string | null) => void;
  showTitle: string;
}): JSX.Element {
  const engine = () => props.database?.engine ?? null;
  const ids = { verdict: createUniqueId(), runs: createUniqueId() };
  const sizeOf = (table: string): Sized | null => {
    const found = props.sizes?.find((one) => one.name === table);
    return found ? { rows: found.rows, bytes: found.bytes } : null;
  };
  const verdict = () => (props.migration ? migrationVerdict(props.migration, engine(), props.tables, sizeOf) : null);
  const listed = () => props.listed.find((one) => one.path === props.migration?.path);
  const after = () => {
    const path = listed()?.after;
    return path ? (props.listed.find((one) => one.path === path)?.name ?? path) : null;
  };
  const otherMenu = (event: MouseEvent) => {
    const button = event.currentTarget as HTMLElement;
    const box = button.getBoundingClientRect();
    const items: MenuItem[] = props.others.map((agent) => ({
      group: 'agent',
      label: `Ask ${agent.name} to make it safe, in a new chat that may change files`,
      run: () => props.onAsk(agent.id),
    }));
    openMenuAt({
      x: Math.max(8, box.right - 380),
      y: box.bottom + 4,
      rows: arrange(items),
      label: 'Ask another agent to make it safe',
      byKeys: event.detail === 0,
      opener: button,
    });
  };

  return (
    <Show when={props.migration} fallback={<p class="soft">{props.problem ?? 'Reading the migration'}</p>}>
      {(migration) => (
        <section class="db-review" aria-label={`Migration ${migration().name ?? migration().path}`}>
          <div class="db-review-head">
            <span class="mono db-review-path" title={migration().path}>
              {migration().path}
            </span>
            <Show when={migration().change !== 'unchanged'}>
              <span class="db-chip" data-tone={migration().change === 'deleted' ? 'bad' : undefined}>
                {migration().change === 'modified' ? 'changed' : migration().change === 'deleted' ? 'removed' : 'new'}
              </span>
            </Show>
            <span class="fine db-review-where">
              {props.tool?.name ?? ''}
              {after() ? `${props.tool ? ', ' : ''}comes after ${after()}` : ''}
            </span>
            <span class="grow" />
            <Show when={migration().change !== 'deleted'}>
              <button type="button" class="btn small" onClick={() => props.onOpenFile(migration().path)}>
                Open the migration file
              </button>
            </Show>
          </div>
          <Show when={migration().change === 'modified'}>
            <p class="fine">
              A migration that has run somewhere will not run there again: a change to it reaches only new databases.
            </p>
          </Show>
          <Show when={migration().change === 'deleted'}>
            <p class="soft">This task removed it. A database it has run on keeps what it did.</p>
          </Show>

          <Show when={migration().change !== 'deleted' && verdict()}>
            {(said) => (
              <section class="db-verdict" data-tone={said().tone} aria-labelledby={ids.verdict}>
                <div class="db-verdict-head">
                  <Sign tone={said().tone} />
                  <h2 id={ids.verdict}>
                    <Marked text={said().headline} />
                  </h2>
                  <Show when={said().sized}>
                    <span class="fine db-verdict-note" title={`From the catalogue of ${props.database?.name ?? ''}`}>
                      Sizes from the catalogue
                    </span>
                  </Show>
                </div>
                <Show when={said().more}>
                  <p class="db-verdict-more">
                    <Marked text={said().more} />
                  </p>
                </Show>
                <ul class="db-cells" aria-label="What its steps come to">
                  <For each={said().cells}>
                    {(cell) => {
                      const tone = () =>
                        cell.steps.length === 0
                          ? 'plain'
                          : cell.key === 'safe'
                            ? 'good'
                            : cell.key === 'undo'
                              ? 'bad'
                              : 'warn';
                      const what = () => {
                        if (cell.steps.length === 0) return '';
                        if (cell.key === 'safe' || cell.key === 'undo') {
                          const first = cell.steps[0]!.text.replace(/`/g, '');
                          return `: ${first[0]!.toLowerCase()}${first.slice(1)}${cell.steps.length > 1 ? ', …' : ''}`;
                        }
                        const tables = [
                          ...new Set(cell.steps.map((step) => stepTable(step, props.tables)).filter(Boolean)),
                        ];
                        const size = tables.length === 1 ? sizeOf(tables[0]!) : null;
                        return tables.length > 0 ? `: ${tables.join(', ')}${size ? `, ${sizeWords(size)}` : ''}` : '';
                      };
                      return (
                        <li class="db-cell" data-tone={tone()}>
                          <span class="db-cell-head">
                            <Sign tone={tone()} />
                            {cell.label}
                          </span>
                          <span class="fine">
                            {cell.steps.length} of {migration().steps.length}
                            {what()}
                          </span>
                        </li>
                      );
                    }}
                  </For>
                </ul>
              </section>
            )}
          </Show>

          <Show when={migration().steps.length > 0}>
            <section class="db-runs" aria-labelledby={ids.runs}>
              <div class="db-kicker-row">
                <h3 class="db-kicker" id={ids.runs}>
                  What it runs
                </h3>
                <span class="fine">
                  {migration().steps.length} {migration().steps.length === 1 ? 'step' : 'steps'}, as written in the file
                  <Show when={engine() === 'postgres'}>, with the lock PostgreSQL takes for each</Show>
                </span>
              </div>
              <ol class="db-review-steps">
                <For each={migration().steps}>
                  {(step, at) => {
                    const table = () => stepTable(step, props.tables);
                    const pg = () => (engine() === 'postgres' ? step.pg : null);
                    const marks = () => stepMarks(step, engine());
                    const tone = () =>
                      marks().some((mark) => mark.tone === 'bad')
                        ? 'bad'
                        : marks().some((mark) => mark.tone === 'warn')
                          ? 'warn'
                          : 'plain';
                    return (
                      <li class="db-step" data-tone={tone()}>
                        <div class="db-step-head">
                          <span class="mono fine db-step-n">{at() + 1}</span>
                          <span class="db-step-text">
                            <Marked text={step.text} />
                          </span>
                          <For each={marks()}>
                            {(mark) => (
                              <span class="db-chip" data-tone={mark.tone}>
                                {mark.label}
                              </span>
                            )}
                          </For>
                          <span class="grow" />
                          <Show when={step.line}>
                            <button
                              type="button"
                              class="btn tiny ghost"
                              aria-label={`Open the migration file at line ${step.line}`}
                              onClick={() => props.onOpenFile(migration().path, step.line!)}
                            >
                              line {step.line}
                            </button>
                          </Show>
                        </div>
                        <Show when={step.code}>
                          <pre
                            class="mono db-step-code"
                            tabindex="0"
                            aria-label={`What is written for step ${at() + 1}`}
                          >
                            {step.code}
                          </pre>
                        </Show>
                        <div class="db-step-facts">
                          <Show when={pg()}>
                            {(lock) => (
                              <>
                                <span class="db-fact">
                                  <span class="fine">Lock</span>
                                  <span>
                                    <span class="mono db-mode">{lock().mode}</span>
                                    {table() ? (
                                      <>
                                        {' '}
                                        on <span class="mono">{table()}</span>
                                      </>
                                    ) : (
                                      ''
                                    )}
                                    : {lockStops(lock())}
                                  </span>
                                </span>
                                <span class="db-fact">
                                  <span class="fine">For</span>
                                  <span>{lockHolds(lock(), table(), table() ? sizeOf(table()!) : null)}</span>
                                </span>
                              </>
                            )}
                          </Show>
                          <Show when={!pg() && step.locks}>
                            <span class="db-fact">
                              <span class="fine">Lock</span>
                              <span>{step.locks}</span>
                            </span>
                          </Show>
                          <Show when={step.danger}>
                            <span class="db-fact" classList={{ bad: step.risk === 'loses' || step.risk === 'fails' }}>
                              {step.danger}
                            </span>
                          </Show>
                          <Show when={pg()?.instead && holdsLong(step, engine())}>
                            <span class="db-fact db-instead">Without the lock: {pg()!.instead}</span>
                          </Show>
                        </div>
                      </li>
                    );
                  }}
                </For>
              </ol>
            </section>
          </Show>
          <Show when={migration().steps.length === 0 && migration().change !== 'deleted'}>
            <p class="soft">Nothing in it could be read as a change to the tables.</p>
          </Show>

          <Show when={migration().change !== 'deleted' && backWords(migration())}>
            <div class="db-back" data-tone={migration().wayBack === false ? 'bad' : 'good'}>
              <Sign tone={migration().wayBack === false ? 'bad' : migration().back?.steps.length ? 'good' : 'plain'} />
              <strong>{migration().wayBack === false ? 'No way back' : 'Way back'}</strong>
              <span class="db-back-said">
                <Marked text={migration().wayBack === false ? 'No way back is written.' : backWords(migration())} />
              </span>
              <span class="grow" />
              <Show when={migration().back?.line}>
                <button
                  type="button"
                  class="btn tiny ghost"
                  aria-label={`Open the way back at line ${migration().back!.line}`}
                  onClick={() =>
                    props.onOpenFile(migration().back!.path ?? migration().path, migration().back!.line ?? undefined)
                  }
                >
                  line {migration().back!.line}
                </button>
              </Show>
            </div>
          </Show>

          {props.warning}
          <div class="db-review-foot">
            {props.trial}
            <Show when={migration().change !== 'deleted'}>
              <Show when={props.handed === props.showTitle}>
                <span class="fine" role="status">
                  It goes along with your next message.
                </span>
              </Show>
              <button type="button" class="btn ghost" onClick={() => props.onShow()}>
                Show it to the agent
              </button>
              <span class="grow" />
              <Show when={props.asked}>
                <span class="fine" role="status">
                  The migration and its review go along with your next message. Say what to change.
                </span>
              </Show>
              <Show when={verdict() && verdict()!.tone !== 'good' && migration().steps.length > 0}>
                <span class="split-button">
                  <button
                    type="button"
                    class="btn primary"
                    title={`${props.agentName}, the agent of this task, gets the migration and its review`}
                    onClick={() => props.onAsk(null)}
                  >
                    Ask agent to make it safe
                  </button>
                  <Show when={props.others.length > 0}>
                    <button
                      type="button"
                      class="btn primary split-more"
                      aria-label="Ask another agent to make it safe"
                      aria-haspopup="menu"
                      onClick={otherMenu}
                    >
                      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                        <path d="M4 6l4 4 4-4" stroke="currentColor" stroke-width="1.8" />
                      </svg>
                    </button>
                  </Show>
                </span>
              </Show>
            </Show>
          </div>
        </section>
      )}
    </Show>
  );
}
