import { SiteSetCard } from '../components/SiteSet';
import { SonarRow } from '../components/SonarCard';
import { Mark } from '../components/HealthMark';
import { createMemo, createSignal, For, mapArray, Match, onCleanup, onMount, Show, Switch, type JSX } from 'solid-js';
import { createKept } from '../core/kept';
import { go, taskHref } from '../app/router';
import { ChoiceSelects, createChoices } from '../components/AgentChoices';
import { whenLabel } from '../components/bits';
import { core } from '../core/client';
import {
  findingsByProject,
  findingsOf,
  kindsOf,
  missingSummary,
  nextToRead,
  NOTICED,
  placeOf,
  READING,
  readHolds,
  readingSummary,
  SECTIONS,
  siteSummary,
  toFixLabel,
  unknownYet,
  withKept,
  withRead,
  type HealthProject,
  type Place,
  type Row,
  type Section,
  type Word,
} from '../core/health';
import {
  auditHealth,
  createTask,
  defaultAgentId,
  getHealth,
  ignoreFinding,
  projectName,
  readHealthProject,
  showFindingAgain,
  state,
  turnProjectCheck,
  type Finding,
  type Health as HealthState,
} from '../core/store';
import { findingItems } from '../menus/lists';
import { showMenu } from '../menus/show';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A place of a project whose files could not be read. */
const NOT_READ: Place = { mark: 'none', words: ['Not read yet'] };

/** The width of the column of what the editor looks for, and the least a project's column takes. */
const WHAT_WIDTH = 330;
const PROJECT_WIDTH = 300;
/** How many projects are read side by side. */
const READ_AT_ONCE = 6;

/** Words and names from the project's files, one after the other. */
function Words(props: { words: Word[] }): JSX.Element {
  return (
    <span class="health-words">
      <For each={props.words}>
        {(word, at) => (
          <>
            {at() > 0 ? ' ' : ''}
            {typeof word === 'string' ? word : <code class="mono">{word.code}</code>}
          </>
        )}
      </For>
    </span>
  );
}

/**
 * Health, by kind: one row for each thing the editor looks for in a project's files, one column for each
 * project. A place says what is in place by its name in the files, or what is missing, with Fix and Ignore.
 */
export function Health(): JSX.Element {
  // What was read last time is shown at once; it is read again behind that.
  const [health, setHealth] = createKept<HealthState | null>('health', null);
  const [problem, setProblem] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal<string | null>(null);
  const [agentId, setAgentId] = createSignal('');
  /** The project whose set of checks of its site is open under the row of the site. */
  const [siteOpen, setSiteOpen] = createSignal<string | null>(null);

  const agents = () => state.agents.filter((agent) => agent.available);
  const chosenAgent = () => agentId() || defaultAgentId();
  /** The model and the rest the agent offers to set: a fix starts with what is picked here. */
  const choices = createChoices(chosenAgent);
  const agentName = () => state.agents.find((agent) => agent.id === chosenAgent())?.name ?? 'an agent';

  // What the core kept of each project comes at once; a project whose files changed since it was read is
  // read by itself, the ones on screen first, a few side by side, and its column is filled in when it is.
  /** The projects being read now, and the ones that could not be, until Health is read again. */
  const busyReading = new Set<string>();
  const unreadable = new Set<string>();
  /** How many times what was kept came, and for each project to read, the time it last said so. */
  let kepts = 0;
  const toReadSince = new Map<string, number>();
  let gone = false;
  onCleanup(() => (gone = true));
  /** The table's scroller and the heads of its columns: what is on screen is read first. */
  let scroller: HTMLDivElement | undefined;
  const heads = new Map<string, HTMLElement>();
  /** The projects whose columns are on screen, as they were last looked at. `null`: to be looked at again. Where
      the columns stand is asked once and not after each project that is read: the table has just changed then,
      and the browser would have to lay all of it out to answer. What a column says does not move the others. */
  let seenOnScreen: Set<string> | null = null;
  const lookAgain = () => (seenOnScreen = null);
  const lookAtColumns = () => {
    const box = scroller?.getBoundingClientRect();
    const seen = new Set<string>();
    if (!box) return seen;
    for (const [projectId, head] of heads) {
      const place = head.getBoundingClientRect();
      if (place.right > box.left && place.left < box.right) seen.add(projectId);
    }
    return seen;
  };
  const onScreen = (projectId: string) => (seenOnScreen ??= lookAtColumns()).has(projectId);

  const readNext = () => {
    while (!gone && busyReading.size < READ_AT_ONCE) {
      const skipped = (projectId: string) => busyReading.has(projectId) || unreadable.has(projectId);
      const projectId = nextToRead(health()?.projects ?? [], skipped, onScreen);
      if (!projectId) return;
      busyReading.add(projectId);
      const asked = kepts;
      readHealthProject(projectId)
        .then((read) => {
          if (gone) return;
          setHealth((before) => {
            const now = before?.projects.find((one) => one.projectId === projectId);
            const holds = readHolds(now, read.project, asked >= (toReadSince.get(projectId) ?? 0));
            return before && holds ? withRead(before, read) : before;
          });
        })
        .catch((error: unknown) => {
          if (gone) return;
          // Its column keeps what it said before, or says it was not read; why is said above the table.
          unreadable.add(projectId);
          setProblem(message(error));
          const unread = (one: HealthProject) => (one.seen ? { ...one, reading: false } : { projectId });
          setHealth((before) =>
            before
              ? { ...before, projects: before.projects.map((one) => (one.projectId === projectId ? unread(one) : one)) }
              : before,
          );
        })
        .finally(() => {
          busyReading.delete(projectId);
          readNext();
        });
    }
  };

  const load = async () => {
    try {
      const kept = await getHealth(true);
      if (gone) return;
      kepts += 1;
      unreadable.clear();
      for (const one of kept.projects) if (one.reading) toReadSince.set(one.projectId, kepts);
      setHealth((before) => withKept(before, kept));
      lookAgain();
      readNext();
    } catch (error) {
      setProblem(message(error));
    }
  };
  onMount(() => {
    void load();
    const stop = core.onEvent((event) => {
      if (['projects.changed', 'checks.changed', 'health.changed'].includes(event.event)) void load();
    });
    window.addEventListener('resize', lookAgain);
    onCleanup(() => {
      stop();
      window.removeEventListener('resize', lookAgain);
    });
  });

  const findings = () => health()?.findings ?? [];
  /** The projects by id, the columns of the table. By id, so a column, what is typed and pressed in it, stays
      when Health is read again. */
  const projectIds = createMemo(() => (health()?.projects ?? []).map((one) => one.projectId), [] as string[], {
    equals: (before, now) => before.length === now.length && before.every((id, at) => id === now[at]),
  });
  // What a column says hangs on its own project and its own findings alone. Each project that is read makes
  // Health anew: with a hundred projects, every place of the table would be worked out again a hundred times.
  const projectsById = createMemo(() => new Map((health()?.projects ?? []).map((one) => [one.projectId, one])));
  const foundById = createMemo(() => findingsByProject(findings()));
  const columnList = createMemo(
    mapArray(projectIds, (projectId) => {
      const project = createMemo(() => projectsById().get(projectId));
      const found = createMemo(() => foundById().get(projectId) ?? [], [] as Finding[], {
        equals: (before, now) => before.length === now.length && before.every((one, at) => one === now[at]),
      });
      return [projectId, { project, found }] as const;
    }),
  );
  const columnOf = createMemo(() => new Map(columnList()));
  const projectOf = (projectId: string) => columnOf().get(projectId)?.project();
  /** What a project is missing. */
  const foundIn = (projectId: string) => columnOf().get(projectId)?.found() ?? [];
  /** The project's files are being read for the first time: its column says so until they are. */
  const reading = (projectId: string) => unknownYet(projectOf(projectId));
  const columns = () => projectIds().length;
  const noticed = () => findingsOf(findings(), ['noticed']);
  const left = () => (health()?.projects ?? []).filter(unknownYet).length;
  const summary = () =>
    left() > 0
      ? readingSummary(findings(), left(), columns())
      : missingSummary(
          findings(),
          projectIds().map((id) => ({ id, name: projectName(id) })),
        );

  const act = async (name: string, work: () => Promise<unknown>) => {
    if (busy()) return;
    setBusy(name);
    setProblem(null);
    try {
      await work();
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(null);
    }
  };

  const fix = (finding: Finding) =>
    act(finding.id, async () =>
      go(taskHref(await createTask(finding.projectId, chosenAgent(), finding.fix, choices.choices()))),
    );
  const ignore = (finding: Finding) => act('ignore', () => ignoreFinding(finding.id).then(load));
  const menuOf = (finding: Finding) => (event: MouseEvent) =>
    showMenu(
      event,
      findingItems(
        finding,
        { busy: Boolean(busy()), agentChosen: chosenAgent() !== '' },
        { fix: () => fix(finding), ignore: () => ignore(finding) },
      ),
      finding.title,
    );

  /** Fix and Ignore of one finding. Their names say what and where, for a reader that hears only the button. */
  const FindingButtons = (props: { finding: Finding; serious: boolean }) => {
    const where = () => `${props.finding.title}, in ${projectName(props.finding.projectId)}`;
    return (
      <span class="health-acts">
        <button
          type="button"
          class="btn tiny"
          classList={{ primary: props.serious }}
          aria-label={`Fix: ${where()}`}
          disabled={Boolean(busy()) || chosenAgent() === ''}
          title={`Starts a task in ${projectName(props.finding.projectId)} and tells ${agentName()} what is missing`}
          onClick={() => void fix(props.finding)}
        >
          {busy() === props.finding.id ? 'Starting' : 'Fix'}
        </button>
        <button
          type="button"
          class="btn tiny ghost"
          aria-label={`Ignore: ${where()}`}
          disabled={Boolean(busy())}
          onClick={() => void ignore(props.finding)}
        >
          Ignore
        </button>
      </span>
    );
  };

  /** What a place says: its mark, its words, a note, and Fix and Ignore when something is missing, or Show
      again when it is ignored. `row` names the place for a reader that hears only that button. */
  const PlaceView = (props: { place: Place; row?: string; projectId?: string }) => {
    const finding = () => ('finding' in props.place ? props.place.finding : null);
    return (
      <div class="health-cv" onContextMenu={(event) => finding() && menuOf(finding()!)(event)}>
        <Mark mark={props.place.mark} />
        <span class="health-said" title={finding()?.detail}>
          <span classList={{ 'health-strong': props.place.mark === 'missing' || props.place.mark === 'serious' }}>
            <Words words={props.place.words} />
          </span>
          <Show when={props.place.note}>
            <span class="fine"> {props.place.note}</span>
          </Show>
        </span>
        <Show when={finding()}>
          {(one) => <FindingButtons finding={one()} serious={props.place.mark === 'serious'} />}
        </Show>
        <Show when={props.place.mark === 'ignored' ? props.place.again : null}>
          {(id) => (
            <button
              type="button"
              class="btn tiny ghost health-push"
              aria-label={`Show again: ${props.row}, in ${projectName(props.projectId ?? '')}`}
              disabled={Boolean(busy())}
              onClick={() => act('ignore', () => showFindingAgain(id()).then(load))}
            >
              Show again
            </button>
          )}
        </Show>
      </div>
    );
  };

  const placeClass = (place: Place) => ({
    'health-missing': place.mark === 'missing',
    'health-serious': place.mark === 'serious',
  });

  /** A row the table draws from what the core read: one place for each project. */
  const PlainRow = (props: { row: Row }) => (
    <tr>
      <th scope="row">
        {props.row.title}
        {/* When the package managers were asked, beside what they said. */}
        <Show when={props.row.id === 'audit' && health()?.auditedAt}>
          {(at) => <span class="fine health-row-note">Last asked {whenLabel(at())}</span>}
        </Show>
      </th>
      <For each={projectIds()}>
        {(projectId) => {
          const place = () => {
            const project = projectOf(projectId);
            return project ? placeOf(props.row, project, foundIn(projectId)) : null;
          };
          return (
            <td classList={place() ? placeClass(place()!) : {}}>
              <Show when={place()}>
                {(one) => <PlaceView place={one()} row={props.row.title} projectId={projectId} />}
              </Show>
            </td>
          );
        }}
      </For>
    </tr>
  );

  /** The checks every task of a project gets, each with its switch. */
  const ChecksRow = (props: { row: Row }) => (
    <tr>
      <th scope="row">{props.row.title}</th>
      <For each={projectIds()}>
        {(projectId) => {
          const checks = () => projectOf(projectId)?.checks ?? [];
          return (
            <td>
              {/* While its files are read, and when they could not be, there are no checks to say. */}
              <Show
                when={!reading(projectId) && projectOf(projectId)?.checks}
                fallback={<PlaceView place={reading(projectId) ? READING : NOT_READ} />}
              >
                <Show
                  when={checks().length > 0}
                  fallback={
                    <div class="health-cv">
                      <Mark mark="none" />
                      <span class="health-said">
                        None found in its files
                        <span class="fine"> a lint or test command in the project becomes one</span>
                      </span>
                    </div>
                  }
                >
                  <ul class="health-checks" aria-label={`The checks of ${projectName(projectId)}`}>
                    <For each={checks()}>
                      {(check) => (
                        <li class="health-cv">
                          <button
                            type="button"
                            role="switch"
                            class="health-switch"
                            aria-checked={check.on}
                            aria-label={`${check.title} in ${projectName(projectId)}`}
                            disabled={Boolean(busy())}
                            onClick={() =>
                              act('turn', () => turnProjectCheck(projectId, check.id, !check.on).then(load))
                            }
                          >
                            <span />
                          </button>
                          <span class="health-said">
                            <span classList={{ 'health-strong': check.on, soft: !check.on }}>{check.title}</span>
                            {/* A line of the site's set is long, and said in the row of the site. */}
                            <Show
                              when={check.from !== "the project's set"}
                              fallback={<span class="fine"> from the set of the site</span>}
                            >
                              {' '}
                              <code class="mono fine">{check.command}</code>
                            </Show>
                            <Show when={check.from === 'you'}>
                              <span class="fine"> added by you</span>
                            </Show>
                          </span>
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
              </Show>
            </td>
          );
        }}
      </For>
    </tr>
  );

  /** The set of checks of each project's site, in a few words, with the press that opens it below. */
  const SiteRow = (props: { row: Row }) => (
    <>
      <tr>
        <th scope="row">{props.row.title}</th>
        <For each={projectIds()}>
          {(projectId) => {
            const project = () => projectOf(projectId);
            const lines = () =>
              (project()?.checks ?? []).filter((check) => check.from === "the project's set").map((one) => one.command);
            const said = () => {
              const site = project()?.site;
              return site ? siteSummary(site, lines().length) : null;
            };
            return (
              <td>
                <Show when={reading(projectId)}>
                  <PlaceView place={READING} />
                </Show>
                {/* What was read before the editor knew of sets has none. */}
                <Show when={!reading(projectId) && project()?.site}>
                  <div class="health-cv">
                    <Mark mark={said() ? 'ok' : 'none'} />
                    <span class="health-said">
                      {said()?.words || 'None kept'}
                      <Show when={said()}>
                        <span class="fine"> {said()!.note}</span>
                      </Show>
                    </span>
                    <button
                      type="button"
                      class="btn tiny ghost health-push"
                      aria-expanded={siteOpen() === projectId}
                      aria-label={`${said() ? 'Edit' : 'Set up'} the checks of the site of ${projectName(projectId)}`}
                      onClick={() => setSiteOpen(siteOpen() === projectId ? null : projectId)}
                    >
                      {said() ? 'Edit' : 'Set up'}
                    </button>
                  </div>
                </Show>
              </td>
            );
          }}
        </For>
      </tr>
      {/* The set that is open, by the project's id: what is typed in it stays when Health is read again. */}
      <Show when={siteOpen() && projectOf(siteOpen()!)?.site ? siteOpen() : null} keyed>
        {(projectId) => (
          <tr class="health-open">
            <td colspan={columns() + 1}>
              <SiteSetCard
                projectId={projectId}
                name={projectName(projectId)}
                set={projectOf(projectId)!.site!}
                lines={(projectOf(projectId)?.checks ?? [])
                  .filter((check) => check.from === "the project's set")
                  .map((one) => one.command)}
                crawlers={health()?.crawlers ?? []}
                frontend={health()?.frontend ?? []}
                onKept={() => void load()}
                onClose={() => setSiteOpen(null)}
              />
            </td>
          </tr>
        )}
      </Show>
    </>
  );

  /** What SonarQube found in a project: one line for each finding. */
  const sonarKinds = SECTIONS.flatMap((section) => section.rows).find((row) => row.id === 'sonar')!.kinds;
  const SonarFound = (props: { projectId: string }) => (
    <For each={findingsOf(foundIn(props.projectId), sonarKinds)}>
      {(finding) => {
        const place = (): Place => ({
          mark: finding.category === 'Security' ? 'serious' : 'missing',
          words: [finding.title],
          note: finding.detail,
          finding,
        });
        return (
          <div class="health-found" classList={placeClass(place())}>
            <PlaceView place={place()} />
          </div>
        );
      }}
    </For>
  );

  /** The head of a part of the table: its name, what it is about, and how much there is to fix in it. */
  const SectionHead = (props: {
    section: Omit<Section, 'rows'>;
    count: number;
    note?: string;
    children?: JSX.Element;
  }) => (
    <tr class="health-section">
      <th colspan={columns() + 1} scope="rowgroup">
        <div class="health-cv">
          <span class="health-section-name">{props.section.name}</span>
          <span class="fine health-section-note">{props.note ?? props.section.note}</span>
          <span class="health-count" classList={{ none: props.count === 0 }}>
            {toFixLabel(props.count)}
          </span>
          {props.children}
        </div>
      </th>
    </tr>
  );

  return (
    <main class="page health-page">
      <div class="page-inner health-inner">
        <div class="health-top">
          <div class="health-heading">
            <h1 class="headline">Health</h1>
            <p class="soft">
              {health() ? summary() : 'Looking at the projects'}
              <Show when={health() && projectIds().length > 0}>
                {' '}
                Each row is one thing the editor looks for in a project's files. Fix starts a task for an agent.
              </Show>
            </p>
          </div>
          <Show when={findings().length > 0 && agents().length > 0}>
            <div class="issues-agent issues-start health-fix-with">
              <label class="issues-agent">
                Fix with
                <select value={chosenAgent()} onChange={(event) => setAgentId(event.currentTarget.value)}>
                  <For each={agents()}>{(agent) => <option value={agent.id}>{agent.name}</option>}</For>
                </select>
              </label>
              <ChoiceSelects of={choices} what="the task that fixes it" />
            </div>
          </Show>
        </div>

        <Show when={problem()}>
          <p class="banner danger flush" role="alert">
            <span class="grow">{problem()}</span>
            <button type="button" class="btn tiny" onClick={() => setProblem(null)}>
              Dismiss
            </button>
          </p>
        </Show>

        <Show when={health() && projectIds().length === 0}>
          <p class="stage stage-row plain">No projects yet.</p>
        </Show>

        <Show when={projectIds().length > 0}>
          <div class="health-scroll" ref={scroller} onScroll={lookAgain}>
            <table
              class="health-table"
              aria-label="What the editor looks for"
              style={{ 'min-width': `${WHAT_WIDTH + columns() * PROJECT_WIDTH}px` }}
            >
              <colgroup>
                <col style={{ width: `${WHAT_WIDTH}px` }} />
                <For each={projectIds()}>{() => <col />}</For>
              </colgroup>
              <thead>
                <tr>
                  <th scope="col" class="health-corner">
                    What the editor looks for
                  </th>
                  <For each={projectIds()}>
                    {(projectId) => {
                      const count = () => foundIn(projectId).length;
                      onCleanup(() => heads.delete(projectId));
                      return (
                        <th scope="col" ref={(head) => heads.set(projectId, head)}>
                          <div class="health-cv">
                            <span class="health-project">{projectName(projectId)}</span>
                            <Show when={projectOf(projectId)?.seen?.host}>
                              {(host) => <span class="fine mono health-host">{host()}</span>}
                            </Show>
                            <span class="health-count" classList={{ none: count() === 0 || reading(projectId) }}>
                              {reading(projectId) ? 'Reading…' : toFixLabel(count())}
                            </span>
                          </div>
                        </th>
                      );
                    }}
                  </For>
                </tr>
              </thead>
              <For each={SECTIONS}>
                {(section) => (
                  <tbody>
                    <SectionHead
                      section={section}
                      count={findingsOf(findings(), kindsOf(section)).length}
                      note={
                        section.id === 'quality' && health()?.sonar.connected
                          ? 'What SonarQube finds in the code, read with Check now. It is only read: it closes a finding itself, with its next analysis of the fixed code.'
                          : undefined
                      }
                    >
                      <Show when={section.id === 'dependencies'}>
                        <button
                          type="button"
                          class="btn tiny"
                          disabled={Boolean(busy())}
                          title="Asks each project's package manager for known vulnerabilities, and SonarQube when it is connected. This reaches the network."
                          onClick={() => act('audit', async () => setHealth(await auditHealth()))}
                        >
                          {busy() === 'audit' ? 'Checking' : 'Check now'}
                        </button>
                      </Show>
                    </SectionHead>
                    <For each={section.rows}>
                      {(row) => (
                        <Switch fallback={<PlainRow row={row} />}>
                          <Match when={row.id === 'checks'}>
                            <ChecksRow row={row} />
                          </Match>
                          <Match when={row.id === 'site'}>
                            <SiteRow row={row} />
                          </Match>
                          <Match when={row.id === 'sonar' && health()?.sonar}>
                            {(sonar) => (
                              <SonarRow
                                status={sonar()}
                                projectIds={projectIds()}
                                foundIn={(projectId) => findingsOf(foundIn(projectId), sonarKinds).length}
                                reading={reading}
                                found={(projectId) => <SonarFound projectId={projectId} />}
                                onChanged={() => void load()}
                              />
                            )}
                          </Match>
                        </Switch>
                      )}
                    </For>
                  </tbody>
                )}
              </For>
              <Show when={noticed().length > 0}>
                <tbody>
                  <SectionHead section={NOTICED} count={noticed().length} />
                  <For each={noticed()}>
                    {(finding) => (
                      <tr>
                        <th scope="row">{finding.title}</th>
                        <For each={projectIds()}>
                          {(projectId) => (
                            <td classList={{ 'health-missing': projectId === finding.projectId }}>
                              <Show when={projectId === finding.projectId}>
                                <PlaceView place={{ mark: 'missing', words: [finding.detail], finding }} />
                              </Show>
                            </td>
                          )}
                        </For>
                      </tr>
                    )}
                  </For>
                </tbody>
              </Show>
            </table>
          </div>
        </Show>

        <Show when={(health()?.ignored ?? 0) > 0}>
          <p class="health-foot">
            <span class="grow soft">
              {health()!.ignored === 1 ? 'One finding is ignored.' : `${health()!.ignored} findings are ignored.`}
            </span>
            <button
              type="button"
              class="btn tiny"
              disabled={Boolean(busy())}
              onClick={() => act('ignore', () => ignoreFinding().then(load))}
            >
              Show them again
            </button>
          </p>
        </Show>
      </div>
    </main>
  );
}
