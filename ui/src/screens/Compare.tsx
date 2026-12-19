import { createEffect, createMemo, createSignal, For, on, onCleanup, Show, type JSX } from 'solid-js';
import { go, RACE_VIEW, taskHref } from '../app/router';
import { ago, Chip, clock } from '../components/bits';
import { bestOf, compareOf, longTime, mixWords, money, setCompare, type CompareTab, type Row } from '../core/compare';
import {
  checksWord,
  countWord,
  failedNote,
  raceNotice,
  raceProblem,
  setRaceNotice,
  useRace,
  waitingNote,
  type Entrant,
  type RaceChecks,
} from '../core/race';
import { raceAgain, type Task } from '../core/store';
import { Sure } from './Changes';
import { CompareProvider, makeCompare, sureToTake, useCompare } from './compareActions';
import { ByAgent, ByFile, FilesTable } from './CompareFiles';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const capital = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

/**
 * The race's own bar over the comparison: what the race is, when it started and what it cost,
 * how it stands, and a way to run it once more.
 */
function RaceBar(props: { task: Task }): JSX.Element {
  const race = useRace(() => props.task);
  const [starting, setStarting] = createSignal(false);
  const count = () => race()?.entrants.length ?? 0;

  const what = () =>
    count() > 1
      ? `Same task, ${countWord(count())} agents, each in its own copy of the code`
      : 'The same task went to several agents. One result is left.';

  /** Where the race stands, in a few words. */
  const standing = () => {
    const known = race();
    if (!known) return '';
    const waiting = known.entrants.filter((one) => one.state === 'waiting_permission').length;
    const working = known.entrants.filter((one) => one.state === 'running').length;
    if (waiting > 0) return `${capital(countWord(waiting))} ${waiting === 1 ? 'waits' : 'wait'} for your answer`;
    if (working > 0) return `${capital(countWord(working))} ${working === 1 ? 'is' : 'are'} still working`;
    const archived = known.entrants.filter((one) => one.archived).length;
    const aside = archived === 0 ? '' : ` · ${capital(countWord(archived))} set aside`;
    return known.finishedAt === null
      ? `Nobody has finished a turn${aside}`
      : `Finished ${ago(known.finishedAt)}${aside}`;
  };

  const again = async () => {
    const raceId = props.task.info.race?.id;
    if (!raceId || starting()) return;
    setStarting(true);
    try {
      const started = await raceAgain(raceId);
      const note = failedNote(started);
      // The new race is shown at once; the old one stays where it was, to pick from or to discard.
      if (started.race) {
        setRaceNotice(started.race.id, note);
        go(taskHref(started.tasks[0]!.id, RACE_VIEW));
      } else {
        setRaceNotice(raceId, note);
      }
    } catch (error) {
      setRaceNotice(raceId, message(error));
    } finally {
      setStarting(false);
    }
  };

  return (
    <section class="race-bar" aria-label="The race">
      <span class="race-badge">Race</span>
      <span class="race-what" title={what()}>
        {what()}
      </span>
      <Show when={race()}>
        <span class="race-since">
          started {clock(race()!.startedAt)}
          <Show when={race()!.cost !== null}> · {money(race()!.cost!)} in all</Show>
        </span>
      </Show>
      <span class="race-end">
        <span class="race-line" role="status">
          {standing()}
        </span>
        <button type="button" class="btn race-again" disabled={starting()} onClick={() => void again()}>
          {starting() ? 'Starting' : 'Run the race again'}
        </button>
      </span>
    </section>
  );
}

/** How the checks of one result stand. A press opens them. */
function ChecksPill(props: { taskId: string; checks: RaceChecks }): JSX.Element {
  const word = () => checksWord(props.checks);
  return (
    <a
      class={`race-pill ${word().tone}`}
      href={taskHref(props.taskId, 'checks')}
      title="Open the checks of this result"
    >
      <Show when={word().tone !== 'plain'}>
        <svg
          width="12"
          height="12"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d={word().tone === 'good' ? 'M3.5 8.5l3 3 6-6.5' : 'M8 4v5M8 12v.5'} />
        </svg>
      </Show>
      {word().text}
    </a>
  );
}

/** The small mark of the best in a row. */
function Best(props: { row: Row; taskId: string; best: Record<Row, string[]> }): JSX.Element {
  return (
    <Show when={props.best[props.row].includes(props.taskId)}>
      <span class="race-best">best</span>
    </Show>
  );
}

/** "Ask an agent to pick the best ▾": a menu of the agents of the race that can be asked now. */
function AskJudge(): JSX.Element {
  const compare = useCompare();
  const [open, setOpen] = createSignal(false);
  let box: HTMLDivElement | undefined;
  const away = (event: MouseEvent) => {
    if (box && !box.contains(event.target as Node)) setOpen(false);
  };
  createEffect(() => {
    if (!open()) return;
    document.addEventListener('mousedown', away);
    onCleanup(() => document.removeEventListener('mousedown', away));
  });
  /** Why an agent cannot be asked right now, if it cannot. */
  const cannot = (one: Entrant) => {
    if (compare.shown().length < 2) return 'Only one result is left, so there is nothing to pick between.';
    if (one.state === 'waiting_permission') return `${one.agentName} waits for your answer in its own conversation.`;
    if (one.state === 'running') return `${one.agentName} is still working.`;
    return null;
  };
  return (
    <div class="race-ask" ref={box}>
      <button
        type="button"
        class="btn race-ask-open"
        aria-haspopup="menu"
        aria-expanded={open()}
        disabled={compare.busy() !== null}
        onClick={() => setOpen(!open())}
        onKeyDown={(event) => event.key === 'Escape' && setOpen(false)}
      >
        {compare.busy()?.what === 'judge' ? 'Asking' : 'Ask an agent to pick the best'}
        <svg
          width="12"
          height="12"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          aria-hidden="true"
        >
          <path d="M4 6l4 4 4-4" />
        </svg>
      </button>
      <Show when={open()}>
        <div class="race-ask-menu" role="menu" aria-label="Who picks the best">
          <p class="fine">
            It gets every change that is not set aside as text, and answers with its pick and why. An agent whose own
            result is one of them judges it like the others.
          </p>
          <For each={compare.race()?.entrants ?? []}>
            {(one) => (
              <button
                type="button"
                role="menuitem"
                disabled={cannot(one) !== null}
                title={cannot(one) ?? undefined}
                onClick={() => {
                  setOpen(false);
                  compare.judge(one.taskId);
                }}
              >
                <Chip agentId={one.agentId} short={one.short ?? '··'} />
                {one.agentName}
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

/** What taking one result also removes, in words. */
function removesWord(entrants: Entrant[]): string {
  const others = entrants.length - 1;
  const archived = entrants.filter((one) => one.archived).length;
  if (others <= 0) return 'Taking it ends the race.';
  const copies = others === 1 ? 'the other copy' : `the other ${countWord(others)} copies`;
  return `Taking one removes ${copies} of the code${archived > 0 ? `, the ${archived === 1 ? 'archived one' : 'archived ones'} too` : ''}.`;
}

/**
 * The card at the top of the results: what the agent asked to pick the best answered, with its
 * reasons and a way to take its pick; or, before one was asked, where the race stands.
 */
function Verdict(): JSX.Element {
  const compare = useCompare();
  const race = () => compare.race()!;
  const judge = () => {
    const known = race().judge;
    return known && !known.dismissed ? known : null;
  };
  const picked = () => {
    const id = judge()?.pick;
    return id ? race().entrants.find((one) => one.taskId === id) : undefined;
  };
  const working = () => race().entrants.filter((one) => one.state === 'running' || one.state === 'waiting_permission');
  const others = () => race().entrants.length - 1;
  const own = () => {
    const known = judge()!;
    return known.among.includes(known.taskId)
      ? 'Its own result was one of them.'
      : 'Its own result was set aside, so it was not one of them.';
  };

  return (
    <section class="race-verdict" aria-label="Your turn">
      <Show
        when={judge()}
        fallback={
          <>
            <div class="race-verdict-head">
              <Show when={working().length === 0} fallback={<span class="race-turn quiet">Not finished</span>}>
                <span class="race-turn">Your turn</span>
              </Show>
              <h2>
                {working().length === 0
                  ? 'Pick a result'
                  : `${capital(countWord(working().length))} of ${countWord(race().entrants.length)} ${working().length === 1 ? 'is' : 'are'} still at work`}
              </h2>
            </div>
            <p>
              Take one result below, or one with files and parts of the others in By file. An agent can pick the best
              for you: it reads every change and says why.
            </p>
            <div class="race-verdict-actions">
              <button type="button" class="btn" onClick={() => setCompare(compare.raceId(), { tab: 'file' })}>
                Show the diffs side by side
              </button>
              <span class="grow" />
              <span class="fine">{removesWord(race().entrants)}</span>
            </div>
          </>
        }
      >
        {(known) => (
          <>
            <div class="race-verdict-head">
              <Show
                when={known().state === 'answered' && picked()}
                fallback={<span class="race-turn quiet">Asked</span>}
              >
                <span class="race-turn">Your turn</span>
              </Show>
              <Show when={race().entrants.find((one) => one.taskId === known().taskId)}>
                {(judge) => <Chip agentId={judge().agentId} short={judge().short ?? '··'} />}
              </Show>
              <h2>
                {known().state === 'gone'
                  ? 'The agent asked to pick is gone'
                  : known().state !== 'answered'
                    ? `${known().agentName} is picking the best result`
                    : picked()
                      ? `${known().agentName} picks ${picked()!.agentName}'s result`
                      : `${known().agentName} answered, but named none of the results`}
              </h2>
              <span class="grow" />
              <span class="fine">
                {known().state === 'answered' ? `${known().agentName}'s answer` : 'Asked'} · {ago(known().askedAt)}
              </span>
            </div>
            <Show when={known().state === 'asked' || known().state === 'working'}>
              <p>
                You asked it to pick the best of the {countWord(known().among.length)} results. {own()} Its answer comes
                here, and in its own conversation.
              </p>
            </Show>
            <Show when={known().state === 'answered'}>
              <p>
                You asked it to pick the best of the {countWord(known().among.length)} results. {own()}
              </p>
              <Show
                when={known().reasons.length > 0}
                fallback={<p class="race-answer">{known().text || 'It said nothing.'}</p>}
              >
                <ul class="race-reasons">
                  <For each={known().reasons}>
                    {(reason) => (
                      <li class={reason.kind}>
                        <span class="mark" aria-hidden="true">
                          {reason.kind === 'for' ? '✓' : reason.kind === 'doubt' ? '!' : '·'}
                        </span>
                        <span class="sr-only">
                          {reason.kind === 'for' ? 'For it: ' : reason.kind === 'doubt' ? 'A doubt: ' : ''}
                        </span>
                        {reason.text}
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </Show>
            <div class="race-verdict-actions">
              <Show when={known().state === 'answered' && picked()}>
                <Show
                  when={!picked()!.archived}
                  fallback={
                    <>
                      <span class="fine">{picked()!.agentName}'s result is set aside now.</span>
                      <button
                        type="button"
                        class="btn"
                        disabled={compare.busy() !== null}
                        onClick={() => compare.bringBack(picked()!.taskId)}
                      >
                        Bring it back
                      </button>
                    </>
                  }
                >
                  <Sure
                    class="btn primary"
                    label={compare.busy()?.what === 'take' ? 'Taking it' : 'Take its pick'}
                    sure={sureToTake(others())}
                    about={picked()!.taskId}
                    disabled={compare.busy() !== null || working().some((one) => one.taskId === picked()!.taskId)}
                    onSure={() => compare.take(picked()!.taskId, { byHand: false, mix: false })}
                  />
                  <Sure
                    class="btn"
                    label={`Fix it by hand from ${picked()!.agentName}'s result`}
                    sure={sureToTake(others())}
                    about={picked()!.taskId}
                    disabled={compare.busy() !== null || working().some((one) => one.taskId === picked()!.taskId)}
                    onSure={() => compare.take(picked()!.taskId, { byHand: true, mix: false })}
                  />
                </Show>
              </Show>
              <Show when={known().state === 'answered' || known().state === 'gone'}>
                <button
                  type="button"
                  class="btn ghost"
                  disabled={compare.busy() !== null}
                  onClick={() => compare.dismissJudge()}
                >
                  Not this one
                </button>
              </Show>
              <Show when={known().state !== 'gone' && known().taskId !== compare.onScreen()}>
                <a class="race-link" href={taskHref(known().taskId, RACE_VIEW)}>
                  Read its conversation
                </a>
              </Show>
              <span class="grow" />
              <Show when={known().state === 'answered' && picked() && !picked()!.archived}>
                <span class="fine">{removesWord(race().entrants)}</span>
              </Show>
            </div>
          </>
        )}
      </Show>
    </section>
  );
}

/** What another agent said about one result, and a way to ask for that. */
function Reviews(props: { one: Entrant }): JSX.Element {
  const compare = useCompare();
  /** The agent asked for a second opinion: the next one of the race after this one that is not set aside. */
  const reviewer = () => {
    const list = compare.shown();
    const at = list.findIndex((one) => one.taskId === props.one.taskId);
    return list.length > 1 && at >= 0 ? list[(at + 1) % list.length] : undefined;
  };
  const cannot = () => {
    const other = reviewer()!;
    if (props.one.files.length === 0) return `${props.one.agentName} changed no file, so there is nothing to review.`;
    if (other.state === 'waiting_permission')
      return `${other.agentName} waits for your answer in its own conversation. Answer it first.`;
    if (other.state === 'running') return `${other.agentName} is still working. Wait for it or stop its turn first.`;
    return null;
  };
  const working = () => props.one.state === 'running' || props.one.state === 'waiting_permission';
  return (
    <>
      <For each={props.one.reviews}>
        {(review) => (
          <p class="race-review">
            <span class="who">{review.agentName}:</span>{' '}
            {review.done ? (review.said ?? 'It said nothing.') : 'reviewing it now.'}
          </p>
        )}
      </For>
      <Show when={props.one.reviews.length === 0}>
        <p class="quiet">None yet.</p>
      </Show>
      <Show when={reviewer() && !working()}>
        <button
          type="button"
          class="btn tiny"
          disabled={compare.busy() !== null || cannot() !== null}
          title={
            cannot() ??
            `${reviewer()!.agentName} gets the change as text and says what it thinks. Nothing else changes.`
          }
          onClick={() => compare.review(props.one.taskId, reviewer()!.taskId)}
        >
          {compare.busy()?.what === 'review' && compare.busy()?.taskId === props.one.taskId
            ? `Asking ${reviewer()!.agentName}`
            : `Ask ${reviewer()!.agentName} to review it`}
        </button>
      </Show>
    </>
  );
}

/** The results side by side, one column each, a row for every way to tell them apart. */
function Board(): JSX.Element {
  const compare = useCompare();
  const race = () => compare.race()!;
  const entrants = () => race().entrants;
  const best = createMemo(() => bestOf(compare.shown()));
  const others = () => entrants().length - 1;
  const busy = (one: Entrant) => one.state === 'running' || one.state === 'waiting_permission';
  const discardLabel = () => {
    const count = entrants().length;
    if (count === 1) return 'Discard it';
    return count === 2 ? 'Discard both' : `Discard all ${countWord(count)}`;
  };
  const showChanges = (taskId: string) => setCompare(compare.raceId(), { tab: 'agent', agent: taskId, file: null });

  /** One row of the table: its name, and a cell for each result. Set aside, a result's cells stay empty. */
  const row = (name: JSX.Element, cell: (one: Entrant) => JSX.Element) => (
    <tr>
      <th scope="row">{name}</th>
      <For each={entrants()}>
        {(one) => (
          <td classList={{ here: one.taskId === compare.onScreen(), aside: one.archived }}>
            {one.archived ? null : cell(one)}
          </td>
        )}
      </For>
    </tr>
  );

  return (
    <section class="race-board" aria-label="Side by side">
      <div class="race-board-head">
        <h2 class="race-kicker">Side by side</h2>
        <span class="fine">
          The best in each row is marked.
          <Show when={entrants().some((one) => one.archived)}>
            {' '}
            A result set aside keeps its copy of the code and can come back.
          </Show>
        </span>
        <span class="grow" />
        <Sure
          class="btn ghost"
          label={compare.busy()?.what === 'discard' ? 'Discarding' : discardLabel()}
          sure="Really discard?"
          about={compare.raceId()}
          disabled={compare.busy() !== null}
          onSure={() => compare.discard()}
        />
      </div>
      <div class="race-board-scroll">
        <table class="race-table" aria-label="The results side by side">
          <thead>
            <tr>
              <th scope="col">Result</th>
              <For each={entrants()}>
                {(one) => (
                  <th scope="col" classList={{ here: one.taskId === compare.onScreen(), aside: one.archived }}>
                    <span class="race-col-head">
                      <Chip agentId={one.agentId} short={one.short ?? '··'} />
                      <span class="who">{one.agentName}</span>
                      <Show when={one.taskId === compare.onScreen()}>
                        <span class="fine">in the chat</span>
                      </Show>
                    </span>
                  </th>
                )}
              </For>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">Checks</th>
              <For each={entrants()}>
                {(one) => (
                  <td classList={{ here: one.taskId === compare.onScreen(), aside: one.archived }}>
                    <Show when={one.archived}>
                      <span class="race-tag-aside">archived</span>
                    </Show>
                    <Show when={one.checks} fallback={<span class="quiet">No checks</span>}>
                      {(checks) => <ChecksPill taskId={one.taskId} checks={checks()} />}
                    </Show>
                    <Best row="checks" taskId={one.taskId} best={best()} />
                    <Show when={one.archived}>
                      <p class="quiet">Its copy of the code is kept.</p>
                    </Show>
                  </td>
                )}
              </For>
            </tr>
            {row('Tests', (one) => (
              <Show when={one.tests} fallback={<span class="quiet">Not run here</span>}>
                {(tests) => (
                  <span class="mono">
                    <Show when={tests().failed > 0} fallback={`${tests().passed} passed`}>
                      <span class="minus">{tests().failed} failed</span>
                      {` · ${tests().passed} passed`}
                    </Show>
                    <Best row="tests" taskId={one.taskId} best={best()} />
                  </span>
                )}
              </Show>
            ))}
            {row('Lines changed', (one) => (
              <Show
                when={one.files.length > 0}
                fallback={<span class="quiet">{one.problem ?? 'No file changed'}</span>}
              >
                <span class="mono">
                  <span class="plus">+{one.added}</span> <span class="minus">−{one.removed}</span>
                </span>{' '}
                in {one.files.length === 1 ? '1 file' : `${one.files.length} files`}
                <Best row="lines" taskId={one.taskId} best={best()} />
              </Show>
            ))}
            {row('New dependencies', (one) => (
              <>
                <Show
                  when={one.dependencies.added.length > 0}
                  fallback={<Show when={one.dependencies.unread.length === 0}>None</Show>}
                >
                  <span class="mono race-deps">
                    {one.dependencies.added.map((dependency) => dependency.name).join(', ')}
                  </span>
                </Show>
                <Show when={one.dependencies.unread.length > 0}>
                  <span class="quiet"> {one.dependencies.unread.join(', ')} changed: not read here</span>
                </Show>
                <Best row="dependencies" taskId={one.taskId} best={best()} />
              </>
            ))}
            {row('Time', (one) => (
              <span class="mono">
                {one.state === 'running'
                  ? 'working'
                  : one.state === 'waiting_permission'
                    ? 'waits for you'
                    : one.ms === null
                      ? 'not finished'
                      : longTime(one.ms)}
                <Best row="time" taskId={one.taskId} best={best()} />
              </span>
            ))}
            {row('Cost', (one) => (
              <Show when={one.cost !== null} fallback={<span class="quiet">Not told by its agent</span>}>
                <span class="mono">{money(one.cost!)}</span>
                <Best row="cost" taskId={one.taskId} best={best()} />
              </Show>
            ))}
            {row(
              <>
                Review notes
                <span class="fine">from another agent</span>
              </>,
              (one) => (
                <Reviews one={one} />
              ),
            )}
            {row('What it says', (one) => (
              <p classList={{ quiet: !one.said }}>
                {one.said ??
                  (one.state === 'running'
                    ? 'Working on it.'
                    : one.state === 'waiting_permission'
                      ? 'It asked a question and waits for your answer.'
                      : 'It has said nothing yet.')}
              </p>
            ))}
            <tr class="race-actions">
              <th scope="row">
                <span class="sr-only">What to do</span>
              </th>
              <For each={entrants()}>
                {(one) => (
                  <td classList={{ here: one.taskId === compare.onScreen(), aside: one.archived }}>
                    <div class="race-cell-actions" role="group" aria-label={`${one.agentName}'s result`}>
                      <Show
                        when={!one.archived}
                        fallback={
                          <>
                            <button
                              type="button"
                              class="btn tiny"
                              disabled={compare.busy() !== null}
                              onClick={() => compare.bringBack(one.taskId)}
                            >
                              {compare.busy()?.what === 'back' && compare.busy()?.taskId === one.taskId
                                ? 'Bringing it back'
                                : 'Bring it back'}
                            </button>
                            <Sure
                              class="btn tiny ghost"
                              label={
                                compare.busy()?.what === 'remove' && compare.busy()?.taskId === one.taskId
                                  ? 'Removing'
                                  : 'Remove for good'
                              }
                              sure="Really remove it?"
                              about={one.taskId}
                              disabled={compare.busy() !== null}
                              onSure={() => compare.remove(one.taskId)}
                            />
                          </>
                        }
                      >
                        <Show when={!busy(one)}>
                          <Sure
                            class="btn tiny"
                            label={
                              compare.busy()?.what === 'take' && compare.busy()?.taskId === one.taskId
                                ? 'Taking it'
                                : 'Take this one'
                            }
                            sure={sureToTake(others())}
                            about={one.taskId}
                            disabled={compare.busy() !== null}
                            onSure={() => compare.take(one.taskId, { byHand: false, mix: false })}
                          />
                        </Show>
                        <button type="button" class="btn tiny ghost" onClick={() => showChanges(one.taskId)}>
                          Diff
                        </button>
                        <Show when={!busy(one)}>
                          <Sure
                            class="btn tiny"
                            label={
                              compare.busy()?.what === 'hand' && compare.busy()?.taskId === one.taskId
                                ? 'Taking it'
                                : 'Fix it by hand'
                            }
                            sure={sureToTake(others())}
                            about={one.taskId}
                            disabled={compare.busy() !== null}
                            onSure={() => compare.take(one.taskId, { byHand: true, mix: false })}
                          />
                        </Show>
                        <button
                          type="button"
                          class="btn tiny ghost"
                          disabled={compare.busy() !== null}
                          title={
                            busy(one)
                              ? 'Its turn is stopped, and its copy of the code is kept'
                              : 'Its copy of the code is kept, and it can be brought back'
                          }
                          onClick={() => compare.archive(one.taskId)}
                        >
                          {compare.busy()?.what === 'archive' && compare.busy()?.taskId === one.taskId
                            ? 'Archiving'
                            : 'Archive'}
                        </button>
                      </Show>
                    </div>
                  </td>
                )}
              </For>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  );
}

/**
 * The strip over the files of the results: the mix being made and a way to take it, or the
 * result that would be taken (the agent's pick, else the one on screen) and a way to take that.
 */
function Decision(): JSX.Element {
  const compare = useCompare();
  const race = () => compare.race()!;
  const mix = () => compare.race() && compareOf(compare.raceId()).mix;
  const others = () => race().entrants.length - 1;
  /** The agent's pick when it has one, else the result on screen. */
  const target = () => {
    const judge = race().judge;
    const pick = judge && !judge.dismissed && judge.state === 'answered' ? judge.pick : null;
    const picked = pick ? race().entrants.find((one) => one.taskId === pick && !one.archived) : undefined;
    return picked
      ? { one: picked, said: `${judge!.agentName} picks ${picked.agentName}'s result` }
      : (() => {
          const here = race().entrants.find((one) => one.taskId === compare.onScreen() && !one.archived);
          return here ? { one: here, said: `${here.agentName}'s result, the one in the chat` } : undefined;
        })();
  };
  const busyOne = (taskId: string) => {
    const one = race().entrants.find((entrant) => entrant.taskId === taskId);
    return one?.state === 'running' || one?.state === 'waiting_permission';
  };
  return (
    <Show
      when={mix()}
      fallback={
        <Show when={target()}>
          {(chosen) => (
            <div class="race-decide" role="group" aria-label="The result to take">
              <Chip agentId={chosen().one.agentId} short={chosen().one.short ?? '··'} />
              <span class="said">{chosen().said}</span>
              <Show when={!busyOne(chosen().one.taskId)}>
                <Sure
                  class="btn tiny primary"
                  label={`Take ${chosen().one.agentName}'s result`}
                  sure={sureToTake(others())}
                  about={chosen().one.taskId}
                  disabled={compare.busy() !== null}
                  onSure={() => compare.take(chosen().one.taskId, { byHand: false, mix: false })}
                />
                <Sure
                  class="btn tiny"
                  label={`Fix it by hand from ${chosen().one.agentName}'s result`}
                  sure={sureToTake(others())}
                  about={chosen().one.taskId}
                  disabled={compare.busy() !== null}
                  onSure={() => compare.take(chosen().one.taskId, { byHand: true, mix: false })}
                />
              </Show>
            </div>
          )}
        </Show>
      }
    >
      {(made) => (
        <div class="race-decide mixing" role="group" aria-label="The mix">
          <span class="fine">Mix: </span>
          <span class="said">{mixWords(made(), compare.nameOf)}</span>
          <Sure
            class="btn tiny primary"
            label={compare.busy()?.what === 'take' ? 'Taking the mix' : 'Take this mix'}
            sure={sureToTake(others())}
            about={made().base}
            disabled={compare.busy() !== null || busyOne(made().base)}
            onSure={() => compare.take(made().base, { byHand: false, mix: true })}
          />
          <Sure
            class="btn tiny"
            label="Fix by hand from these parts"
            sure={sureToTake(others())}
            about={made().base}
            disabled={compare.busy() !== null || busyOne(made().base)}
            onSure={() => compare.take(made().base, { byHand: true, mix: true })}
          />
          <button type="button" class="btn tiny ghost" onClick={() => setCompare(compare.raceId(), { mix: null })}>
            Clear the mix
          </button>
        </div>
      )}
    </Show>
  );
}

const TABS: { tab: CompareTab; name: string }[] = [
  { tab: 'results', name: 'Results' },
  { tab: 'files', name: 'Files' },
  { tab: 'file', name: 'By file' },
  { tab: 'agent', name: 'By agent' },
];

/**
 * The Compare view of a race's entrant: the results side by side, the files each changed, one file
 * of every result laid along the base, and one result's whole change with the others' marks.
 */
export function CompareView(props: { task: Task }): JSX.Element {
  const race = useRace(() => props.task);
  const raceId = () => props.task.info.race?.id ?? '';
  // eslint-disable-next-line solid/reactivity -- the accessors are handed on and read where they are used, not here
  const compare = makeCompare(race, raceId, () => props.task.info.id);
  const view = () => compareOf(raceId());
  const fileCount = () => new Set(compare.shown().flatMap((one) => one.files.map((file) => file.path))).size;
  // What was said about one race is not about the next one.
  createEffect(on(raceId, () => compare.setProblem(null), { defer: true }));

  return (
    <CompareProvider value={compare}>
      <section class="race" aria-label="The results of the race, side by side">
        <RaceBar task={props.task} />
        <div class="race-body">
          <Show when={raceNotice(raceId())}>
            <p class="banner warn flush" role="status">
              <span class="grow">{raceNotice(raceId())}</span>
              <button type="button" class="btn tiny" onClick={() => setRaceNotice(raceId(), null)}>
                Dismiss
              </button>
            </p>
          </Show>
          <Show when={waitingNote(race()?.waiting)}>
            <p class="banner warn flush" role="status">
              {waitingNote(race()?.waiting)}
            </p>
          </Show>
          <Show when={raceProblem(raceId())}>
            <p class="banner danger flush" role="alert">
              {raceProblem(raceId())}
            </p>
          </Show>
          <div class="race-head">
            <div class="race-tabs" role="tablist" aria-label="Compare by">
              <For each={TABS}>
                {(one) => (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={view().tab === one.tab}
                    onClick={() => setCompare(raceId(), { tab: one.tab })}
                  >
                    {one.name}
                    <Show when={one.tab === 'files' && fileCount() > 0}>
                      <span class="count">{fileCount()}</span>
                    </Show>
                  </button>
                )}
              </For>
            </div>
            <span class="grow" />
            <Show when={race()}>
              <Show when={view().tab === 'results'} fallback={<Decision />}>
                <AskJudge />
              </Show>
            </Show>
          </div>
          <Show when={compare.problem()}>
            <p class="notice danger" role="alert">
              {compare.problem()}
            </p>
          </Show>
          <Show when={compare.note()}>
            <p class="fine race-note" role="status">
              {compare.note()}
            </p>
          </Show>
          <Show when={race()} fallback={<p class="fine">Reading the race</p>}>
            <Show when={view().tab === 'results'}>
              <Show when={compareOf(raceId()).mix}>
                <Decision />
              </Show>
              <Verdict />
              <Board />
            </Show>
            <Show when={view().tab === 'files'}>
              <FilesTable />
            </Show>
            <Show when={view().tab === 'file'}>
              <ByFile />
            </Show>
            <Show when={view().tab === 'agent'}>
              <ByAgent />
            </Show>
          </Show>
        </div>
      </section>
    </CompareProvider>
  );
}
