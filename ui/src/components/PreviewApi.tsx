import { sizeOf } from '../core/sizes';
import { Grip } from './Grip';
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, type JSX } from 'solid-js';
import {
  ANY,
  answerForAgent,
  answerTone,
  atBaseWords,
  bodyProblem,
  contractForAgent,
  contractWords,
  differencePlace,
  differenceWords,
  doubtWords,
  deployedWords,
  draftOf,
  errorsWords,
  graphqlRequest,
  grpcFailure,
  grpcRefusal,
  guessKind,
  levelWord,
  matching,
  operationName,
  operationShown,
  profileChange,
  requestChangesData,
  requestHeaders,
  requestPath,
  runsWords,
  serverTiming,
  serverTimingWords,
  shownBody,
  sinceWords,
  sizeWords,
  statusesWords,
  statusWords,
  streamWords,
  taskFromMeasure,
  tasksFromMeasure,
  timingWords,
  tookWords,
  unchangedWords,
  valueKey,
  whyOf,
  msWords,
  type ApiAnswer,
  type ApiAtBase,
  type ApiCompared,
  type ApiDeployed,
  type ApiDraft,
  type ApiOperation,
  type ApiProfile,
  type ApiState,
  type ApiTrace,
  type ContractChange,
  middleOf,
  describeWords,
  type DescribeRun,
} from '../core/api';
import { ApiSets } from './ApiSets';
import { BaseSamplerHelp, Breakdown, ProfileAgainstBase, ProfileView, TraceHelp } from './ApiTrace';
import { core } from '../core/client';
import { createKept, remember } from '../core/kept';
import { addShown } from '../core/previewState';
import { headersText, parseHeaders } from '../core/toolservers';

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A sentence of the core with the names it put in code marks shown as code. */
export function Marked(props: { text: string }): JSX.Element {
  return (
    <span>
      <For each={props.text.split('`')}>
        {(part, at) => (
          <Show when={at() % 2 === 1} fallback={part}>
            <code class="mono api-name">{part}</code>
          </Show>
        )}
      </For>
    </span>
  );
}

/** How long the files of a task are left to settle before the view reads again: an agent at work changes them in bursts. */
export const SETTLE = 1500;

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
/** How many times a request can be sent with one press. One time says little about how long it takes. */
const TIMES = [1, 5, 10, 20, 50];
/** Where the text of a task made of a measurement waits for Home to pick it up. */
export const TASK_DRAFT = 'home.fromMeasure';
/** What stands in the list of sets for a set that is not made yet: no set has an empty name. */
const NEW_SET = '';
const emptyDraft = (): ApiDraft => ({ values: {}, headers: '', body: '' });

/**
 * The Preview of a service that answers in data, not in pages: what its API
 * offers, a request sent to the task's own running service with the answer
 * and the time it took, and what the task changed in the contract against
 * the base. `guess` is where the task's services run, to ask for a
 * description when the user gave no address.
 */
export function ApiView(props: { taskId: string; guess: string[] }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- made anew for each task
  const taskId = props.taskId;
  const [api, setApi] = createKept<ApiState | null>(`task:${taskId}:api.state`, null);
  const [picked, setPicked] = createKept<string>(`task:${taskId}:api.picked`, '');
  const [drafts, setDrafts] = createKept<Record<string, ApiDraft>>(`task:${taskId}:api.drafts`, {});
  const [answers, setAnswers] = createKept<Record<string, ApiAnswer>>(`task:${taskId}:api.answers`, {});
  /** What each answer was the answer to: the draft may have been changed since. */
  const [sentWith, setSentWith] = createKept<Record<string, { headers: [string, string][]; body: string }>>(
    `task:${taskId}:api.sent`,
    {},
  );
  /** Where the time of each answer went, once the service has said: by the trace the request named. */
  const [traces, setTraces] = createKept<Record<string, ApiTrace & { of: string }>>(`task:${taskId}:api.traces`, {});
  /**
   * The profile of the same request at the service that runs the base, once it was asked for:
   * by the answer it was asked beside. `profile` is null for a base without the sampler.
   */
  const [baseProfiles, setBaseProfiles] = createKept<Record<string, { profile: ApiProfile | null; of: number }>>(
    `task:${taskId}:api.baseProfiles`,
    {},
  );
  const [comparing, setComparing] = createSignal(false);
  /**
   * The same request sent to the service that runs the base, beside the answer of the task: by the
   * answer it was sent beside, which `of` names by when that answer's request went.
   */
  const [atBase, setAtBase] = createKept<Record<string, ApiAtBase>>(`task:${taskId}:api.atBase`, {});
  const [toBase, setToBase] = createSignal(false);
  /** When the contract was last compared with the base, by this view. */
  const [comparedAt, setComparedAt] = createSignal<number | null>(null);
  const [rereading, setRereading] = createSignal(false);
  /** What was last put before the agent from the contract, to say so beside the button. */
  const [contractHanded, setContractHanded] = createSignal<string | null>(null);
  /** The time it is, a minute at a time: "compared 2 min ago" moves on by itself. */
  const [now, setNow] = createSignal(Date.now());
  const ticking = setInterval(() => setNow(Date.now()), 30_000);
  onCleanup(() => clearInterval(ticking));
  /** Which of the project's own code each answer's time went to, once the sampler in the service has said: by when the request went. */
  const [profiles, setProfiles] = createKept<Record<string, { profile: ApiProfile | null; of: number }>>(
    `task:${taskId}:api.profiles`,
    {},
  );
  /**
   * How long the endpoint of each answer takes where the app is deployed, as Sentry has it: by
   * the request it was asked for. A refusal of Sentry's is kept as words, to be said and not hidden.
   */
  const [deployed, setDeployed] = createKept<Record<string, { found: ApiDeployed | string; of: string }>>(
    `task:${taskId}:api.deployed`,
    {},
  );
  /** The request that is not in the description. */
  const [free, setFree] = createKept<{ method: string; path: string }>(`task:${taskId}:api.free`, {
    method: 'GET',
    path: '/',
  });
  const [view, setView] = createKept<'request' | 'contract' | 'sets'>(`task:${taskId}:api.view`, 'request');
  /** How many times "Send" sends. */
  const [times, setTimes] = createKept<number>(`task:${taskId}:api.times`, 1);
  /** The set a request is being added to, while the user chooses it. `null` when nobody is adding. */
  const [adding, setAdding] = createSignal<{ to: string; name: string } | null>(null);
  /** What was last added, to say so under the request. */
  const [added, setAdded] = createSignal<string | null>(null);
  /** The set on show in the view of sets: the one a request was just added to opens there. */
  const [, setPickedSet] = createKept<string>(`task:${taskId}:api.set`, '');
  const [filter, setFilter] = createSignal('');
  /** Which operations the list holds. `null` until the user says: then what the task touched, if anything. */
  const [scope, setScope] = createKept<'touched' | 'all' | null>(`task:${taskId}:api.scope`, null);
  const [problem, setProblem] = createSignal<string | null>(null);
  const [sendProblem, setSendProblem] = createSignal<string | null>(null);
  const [sending, setSending] = createSignal(false);
  const [setting, setSetting] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  /** The last run of the command that prints the description of the base, as it was looked at. */
  const [described, setDescribed] = createKept<DescribeRun | null>(`task:${taskId}:api.described`, null);
  const [describing, setDescribing] = createSignal(false);
  /** The title of what was last put before the agent, to say so next to the button. */
  const [handed, setHanded] = createSignal<string | null>(null);

  /** Where the task's services run, as last said from above. */
  let guess: string[] = [];
  // One reading at a time; one asked for meanwhile follows it.
  let reading = false;
  let again = false;
  const load = async () => {
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    try {
      const read = await core.request<ApiState>('api.get', { taskId, guess });
      setApi(read);
      setProblem(null);
      if (read.contract) {
        setComparedAt(Date.now());
        setNow(Date.now());
      }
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
    let soon: ReturnType<typeof setTimeout> | undefined;
    const stop = core.onEvent((event) => {
      if (event.event === 'link.open') void load();
      if (event.data?.taskId !== taskId) return;
      // A description kept as a file changes with the files; one a service gives, when the service starts anew.
      if (['files.changed', 'review.changed', 'git.changed', 'run.changed'].includes(event.event)) {
        clearTimeout(soon);
        soon = setTimeout(() => void load(), SETTLE);
      }
    });
    onCleanup(() => {
      stop();
      clearTimeout(soon);
    });
  });
  // Asked at once, and again when another service of the task comes up or goes.
  createEffect(
    on(
      () => props.guess.join(' '),
      (joined) => {
        guess = joined === '' ? [] : joined.split(' ');
        void load();
      },
    ),
  );

  const operations = () => api()?.operations ?? [];
  // The first operation is on show until another is picked. It is picked for good once it is shown:
  // the list is put in another order when the task touches an operation, and what is being filled
  // in must not change under the user's hands.
  createEffect(() => {
    const first = operations()[0];
    if (picked() === '' && first) setPicked(first.id);
  });
  const byId = createMemo(() => new Map(operations().map((operation) => [operation.id, operation])));
  /** The operations the task added or changed, when the contract was compared with the base. */
  const touched = createMemo(() => operations().filter((operation) => operation.change !== null));
  /** Only what the task touched is listed: as chosen, else whenever the task touched something. */
  const onlyTouched = () =>
    Boolean(api()?.contract) && (scope() ?? (touched().length > 0 ? 'touched' : 'all')) === 'touched';
  /** The rows of the list, by name: a row stays the same row when the list is read again. */
  const shownIds = createMemo(() =>
    matching(onlyTouched() ? touched() : operations(), filter()).map((operation) => operation.id),
  );
  /** The operation on show: the one picked, else the first, so the view never opens on nothing. */
  const operation = (): ApiOperation | null =>
    picked() === ANY ? null : (byId().get(picked()) ?? operations()[0] ?? null);
  const key = () => operation()?.id ?? ANY;
  const draft = (): ApiDraft => drafts()[key()] ?? (operation() ? draftOf(operation()!) : emptyDraft());
  const change = (next: Partial<ApiDraft>) => {
    const [at, whole] = [key(), { ...draft(), ...next }];
    setDrafts((before) => ({ ...before, [at]: whole }));
  };
  const setValue = (name: string, value: string) => change({ values: { ...draft().values, [name]: value } });
  const answer = (): ApiAnswer | null => answers()[key()] ?? null;
  /** What the service said of the answer on show. `null` until it has said, and for an answer that named no trace. */
  const traced = (): ApiTrace | null => {
    const [got, found] = [answer(), traces()[key()]];
    return got?.trace && found?.of === got.trace ? found : null;
  };
  /** The profile of the answer on show. `null` until the sampler has said, and for a service without one. */
  const profiled = (): ApiProfile | null => {
    const [got, found] = [answer(), profiles()[key()]];
    return got?.at && found?.of === got.at.from ? found.profile : null;
  };
  /** What Sentry says of the endpoint of the answer on show, in a line. `null` when it says nothing. */
  const deployedLine = (): string | null => {
    const [got, kept] = [answer(), deployed()[key()]];
    if (!got || !kept || kept.of !== `${got.sent.method} ${got.sent.url}`) return null;
    if (typeof kept.found === 'string')
      return `Sentry was not asked how long this takes where it is deployed: ${kept.found}`;
    const runs = got.runs ?? [];
    const here = runs.length > 1 ? [...runs].sort((a, b) => a - b)[Math.floor(runs.length / 2)]! : got.took;
    return deployedWords(kept.found, here);
  };
  /** What was measured of the answer on show becomes the text of a new task, on Home, for the user to start. */
  const writeTask = () => {
    const got = answer();
    if (!got) return;
    const said = deployedLine();
    // Only what Sentry said: a refusal of Sentry's is no number.
    const made = taskFromMeasure(got, traced()?.breakdown ?? null, profiled(), said?.startsWith('Where') ? said : null);
    remember(TASK_DRAFT, { ...made, taskId });
    location.hash = '#/';
  };
  /**
   * What the task changed in one operation. For one of GraphQL, the changes of the types it
   * gives and takes are among them: those are said once, under the type, and not under each operation.
   */
  const changesOf = (id: string): (ContractChange & { of?: string })[] => {
    const contract = api()?.contract;
    const types = contract?.touches?.[id] ?? [];
    return (contract?.changes ?? []).flatMap((one) => {
      if (one.operation === id) return [one];
      return types.includes(one.operation) ? [{ ...one, of: one.operation }] : [];
    });
  };

  /** A task for each thing the measurement of the answer on show found to work on. Empty with fewer than two. */
  const eachThing = () => {
    const got = answer();
    return got ? tasksFromMeasure(got, traced()?.breakdown ?? null, profiled()) : [];
  };
  /** They all go to Home: the first is in the box, the others wait their turn behind it. */
  const writeTasks = () => {
    const [first, ...more] = eachThing();
    if (!first) return;
    remember(TASK_DRAFT, { ...first, taskId, more });
    location.hash = '#/';
  };

  /** The base's profile of the answer on show. `undefined` until it was asked for. */
  const baseProfiled = (): ApiProfile | null | undefined => {
    const [got, found] = [answer(), baseProfiles()[key()]];
    return got?.at && found?.of === got.at.from ? found.profile : undefined;
  };
  /** The profile of the answer on show against the base's. `null` until both are there. */
  const against = () => {
    const [mine, theirs] = [profiled(), baseProfiled()];
    return mine && theirs ? profileChange(theirs, mine) : null;
  };
  /**
   * Sends the request of the answer on show to the service that runs the base, the same number
   * of times, and asks what the sampler in that service saw of it.
   */
  const compareWithBase = async () => {
    const [got, address, at] = [answer(), api()?.address, key()];
    if (!got?.at || !address || comparing()) return;
    const sent = sentWith()[at] ?? { headers: [], body: '' };
    const of = got.at.from;
    setComparing(true);
    setSendProblem(null);
    try {
      const there = await core.request<ApiAnswer>('api.send', {
        taskId,
        address,
        base: true,
        grpc: Boolean(got.grpc),
        method: got.sent.method,
        path: got.sent.url.replace(/^https?:\/\/[^/]+/, ''),
        headers: sent.headers,
        body: sent.body,
        times: Math.max(1, (got.runs ?? []).length),
      });
      const when = there.at;
      const found = when
        ? await core.request<{ profile: ApiProfile | null }>('api.profile', { taskId, from: when.from, to: when.to })
        : { profile: null };
      setBaseProfiles((before) => ({ ...before, [at]: { profile: found.profile, of } }));
    } catch (error) {
      setSendProblem(said(error));
    } finally {
      setComparing(false);
    }
  };

  /** How the same request went at the base, beside the answer on show. `null` until it was sent there. */
  const baseAnswer = (): ApiAtBase | null => {
    const [got, found] = [answer(), atBase()[key()]];
    return got?.at && found?.of === String(got.at.from) ? found : null;
  };
  /**
   * Sends the request of the answer on show to the service that runs the base, as many times as it
   * went to the task, and has the core compare the two answers field by field.
   */
  const sendToBase = async () => {
    const [got, address, at] = [answer(), api()?.address, key()];
    if (!got?.at || !address || toBase()) return;
    const sent = sentWith()[at] ?? { headers: [], body: '' };
    const of = String(got.at.from);
    setToBase(true);
    setSendProblem(null);
    try {
      const there = await core.request<ApiAnswer>('api.send', {
        taskId,
        address,
        base: true,
        grpc: Boolean(got.grpc),
        method: got.sent.method,
        path: got.sent.url.replace(/^https?:\/\/[^/]+/, ''),
        headers: sent.headers,
        body: sent.body,
        times: Math.max(1, (got.runs ?? []).length),
      });
      // What is not text is not compared: its body is not given.
      const compared =
        got.kind === 'binary' || there.kind === 'binary'
          ? null
          : await core.request<ApiCompared>('api.differ', {
              base: { status: there.status, body: there.body, cut: there.cut },
              task: { status: got.status, body: got.body, cut: got.cut },
            });
      setAtBase((before) => ({ ...before, [at]: { answer: there, compared, of } }));
    } catch (error) {
      setSendProblem(said(error));
    } finally {
      setToBase(false);
    }
  };

  /** Reads the API again, and with it compares the contract with the base anew. */
  const compareAgain = async () => {
    if (rereading()) return;
    setRereading(true);
    try {
      await load();
    } finally {
      setRereading(false);
    }
  };
  const showContract = (only: string | null) => {
    const contract = api()?.contract;
    if (!contract) return;
    const made = contractForAgent(only ? { against: contract.against, changes: changesOf(only) } : contract, only);
    addShown(taskId, made.title, made.text);
    setContractHanded(made.title);
  };

  const request = createMemo(() => {
    const one = operation();
    if (!one) return { method: free().method, path: free().path.trim(), missing: [] as string[] };
    // Every operation of GraphQL goes to the one path its schema was asked at, and a method of
    // gRPC to the path of its own name: neither has blanks to fill.
    if (one.graphql || one.grpc) return { method: 'POST', path: one.path, missing: [] as string[] };
    return { method: one.method, ...requestPath(api()?.prefix ?? '', one, draft()) };
  });
  /** The operation on show is one of GraphQL: it is written as a document and variables, not as a path and a body. */
  const asGraphql = () => Boolean(operation()?.graphql);
  /** The operation on show is a method of gRPC: its body is a message written as JSON, and it goes as protobuf. */
  const asGrpc = () => Boolean(operation()?.grpc);
  /** What the draft on show asks, for an operation of GraphQL. */
  const asked = createMemo(() => graphqlRequest(draft()));
  const takesBody = () => (operation() ? operation()!.body !== null : !['GET', 'HEAD'].includes(free().method));
  /** The body the request on show goes with. */
  const bodyNow = () => (asGraphql() ? asked().body : takesBody() ? draft().body : '');
  /** What the request on show is called when its method and its path do not tell it. */
  const called = () => (operation()?.graphql || operation()?.grpc ? operationName(operation()!) : null);
  /** Why the request cannot be sent yet, in words. `null` when it can. */
  const refusal = (): string | null => {
    if (!api()?.address) return 'Give the address of the service first';
    if (request().missing.length > 0) return `Fill in ${request().missing.join(', ')} in the path`;
    if (!request().path.startsWith('/')) return 'The path starts with /';
    const made = requestHeaders(operation(), draft());
    if (made.problem) return made.problem;
    if (asGraphql()) return asked().problem;
    if (asGrpc()) return grpcRefusal(operation()!) ?? bodyProblem('application/json', draft().body);
    const kind = made.headers.find(([name]) => name.toLowerCase() === 'content-type')?.[1] ?? guessKind(draft().body);
    return takesBody() ? bodyProblem(kind, draft().body) : null;
  };

  const send = async () => {
    const address = api()?.address;
    if (sending() || refusal() || !address) return;
    const at = key();
    const { method, path } = request();
    const body = bodyNow();
    const { headers } = requestHeaders(operation(), { ...draft(), body });
    // A request of GraphQL is given to the core as what it is: the core then reads the answer as one.
    const graphql = asGraphql() ? { query: asked().query, variables: asked().variables } : undefined;
    // And so is one of gRPC: the core sends the body as the message the method takes.
    const grpc = asGrpc() || undefined;
    setSending(true);
    setSendProblem(null);
    setHanded(null);
    try {
      const got = await core.request<ApiAnswer>('api.send', {
        taskId,
        address,
        method,
        path,
        headers,
        body,
        graphql,
        grpc,
        times: times(),
      });
      setAnswers((before) => ({ ...before, [at]: got }));
      setSentWith((before) => ({ ...before, [at]: { headers, body } }));
      // The service says what it did a moment after it answers: asked for beside the answer, not before it.
      const named = got.trace;
      if (named)
        void core
          .request<ApiTrace>('api.trace', { taskId, trace: named })
          .then((found) => setTraces((before) => ({ ...before, [at]: { ...found, of: named } })))
          .catch(() => undefined);
      // And what Sentry has of the same endpoint where the app is deployed, for a project joined to one of Sentry's.
      // Not for GraphQL: every operation of it is one endpoint there, and its time says nothing of this one.
      // Nor for gRPC: a method is not looked up there by a path of HTTP.
      const template = operation() ? `${api()?.prefix ?? ''}${operation()!.path}` : '';
      const sentTo = `${got.sent.method} ${got.sent.url}`;
      if (!graphql && !grpc)
        void core
          .request<ApiDeployed>('sentry.times', { taskId, method, path, template })
          .then((found) => setDeployed((before) => ({ ...before, [at]: { found, of: sentTo } })))
          .catch((error) => setDeployed((before) => ({ ...before, [at]: { found: said(error), of: sentTo } })));
      // The same for the sampler of a Python service: it knows the request only by its time.
      const when = got.at;
      if (when)
        void core
          .request<{ profile: ApiProfile | null }>('api.profile', { taskId, from: when.from, to: when.to })
          .then((found) => setProfiles((before) => ({ ...before, [at]: { profile: found.profile, of: when.from } })))
          .catch(() => undefined);
    } catch (error) {
      setSendProblem(said(error));
    } finally {
      setSending(false);
    }
  };

  const showAgent = () => {
    const got = answer();
    if (!got) return;
    const made = answerForAgent(
      got,
      sentWith()[key()] ?? { headers: [], body: '' },
      api()?.settings.headers ?? [],
      traced()?.breakdown ?? null,
      profiled(),
      against(),
      called(),
    );
    addShown(taskId, made.title, made.text);
    setHanded(made.title);
  };

  // ----- keeping a request in a set -----

  const sets = () => api()?.sets ?? [];
  /** Why the request on show cannot be kept in a set yet. `null` when it can. */
  const cannotKeep = (): string | null => {
    if (request().missing.length > 0) return `Fill in ${request().missing.join(', ')} in the path`;
    if (!request().path.startsWith('/')) return 'The path starts with /';
    // A set is sent the way requests of HTTP are, and compared field by field: gRPC is not sent that way yet.
    if (asGrpc()) return 'A request of gRPC cannot be kept in a set yet';
    return requestHeaders(operation(), draft()).problem ?? (asGraphql() ? asked().problem : null);
  };
  const startAdding = () => {
    setAdded(null);
    setSendProblem(null);
    setAdding(adding() ? null : { to: sets()[0]?.name ?? NEW_SET, name: '' });
  };
  const addToSet = async () => {
    const choice = adding();
    if (!choice || cannotKeep()) return;
    const body = bodyNow();
    const { headers } = requestHeaders(operation(), { ...draft(), body });
    const one = { method: request().method, path: request().path, headers, body };
    const into = sets().find((set) => set.name === choice.to);
    const name = into ? into.name : choice.name.trim();
    try {
      await core.request('api.keepSet', {
        taskId,
        name,
        requests: [...(into?.requests ?? []), one],
        ignore: into?.ignore ?? [],
      });
      await load();
      setAdding(null);
      setAdded(name);
    } catch (error) {
      setSendProblem(said(error));
    }
  };

  const keep = async (what: Record<string, unknown>) => {
    setProblem(null);
    try {
      await core.request('api.set', { taskId, ...what });
      await load();
      return true;
    } catch (error) {
      setProblem(said(error));
      return false;
    }
  };

  // The address on show follows what the core says, but never under the user's hands:
  // an answer that was on its way must not wipe what is being typed.
  let addressInput: HTMLInputElement | undefined;
  createEffect(() => {
    const now = api()?.address ?? '';
    if (addressInput && document.activeElement !== addressInput) addressInput.value = now;
  });

  // ----- the settings -----

  const [specAt, setSpecAt] = createSignal('');
  const [baseAt, setBaseAt] = createSignal('');
  const [describeBy, setDescribeBy] = createSignal('');
  const [everyHeader, setEveryHeader] = createSignal('');
  const openSettings = () => {
    const now = api()?.settings;
    setSpecAt(now?.spec ?? '');
    setBaseAt(now?.base ?? '');
    setDescribeBy(now?.describe ?? '');
    setEveryHeader(headersText(now?.headers ?? []));
    setSetting(true);
  };
  const saveSettings = async () => {
    const parsed = parseHeaders(everyHeader());
    if (parsed.problem) {
      setProblem(parsed.problem);
      return;
    }
    setSaving(true);
    // Another command: what the one before said of itself is not left standing beside it.
    const renamed = describeBy().trim() !== (api()?.settings.describe ?? '');
    const kept = await keep({ spec: specAt(), base: baseAt(), describe: describeBy(), headers: parsed.headers });
    if (kept && renamed && !described()?.running) setDescribed(null);
    setSaving(false);
    if (kept) setSetting(false);
  };

  // ----- the base, described by a command of the project -----

  let describeTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(describeTimer));
  /** Asks how the command stands, and keeps asking while it runs. When it has ended, the contract is read anew. */
  const watchDescribed = async () => {
    clearTimeout(describeTimer);
    try {
      const now = await core.request<DescribeRun>('api.described', { taskId });
      const before = described();
      if (now.running || now.exit !== null) setDescribed(now);
      if (now.running) describeTimer = setTimeout(() => void watchDescribed(), 700);
      else if (before?.running) await load();
    } catch {
      // The task may be gone; the next look says so.
    }
  };
  const describeBase = async () => {
    if (describing()) return;
    setDescribing(true);
    setProblem(null);
    try {
      await core.request('api.describe', { taskId });
      setDescribed({ running: true, exit: null, output: null });
      await watchDescribed();
    } catch (error) {
      setProblem(said(error));
    } finally {
      setDescribing(false);
    }
  };
  const stopDescribing = async () => {
    await core.request('api.describeStop', { taskId }).catch(() => {});
    await watchDescribed();
  };

  /** "Describe the base", with what it does and how its last run went. Only for a service that describes itself in code. */
  const Describe = () => (
    <Show when={api()?.canDescribe}>
      <section class="api-describe" aria-label="The base, described by a command">
        <div class="api-send">
          <Show
            when={described()?.running}
            fallback={
              <button type="button" class="btn small" disabled={describing()} onClick={() => void describeBase()}>
                {describing() ? 'Starting' : api()?.describedBase ? 'Describe the base again' : 'Describe the base'}
              </button>
            }
          >
            <button type="button" class="btn small" onClick={() => void stopDescribing()}>
              Stop
            </button>
          </Show>
          <span class="fine">{describeWords(api()!, described())}</span>
        </div>
        <Show when={!described()?.running && described()?.problem && described()?.output}>
          <pre class="api-body mono" tabindex="0" aria-label="What the command said">
            {described()!.output}
          </pre>
        </Show>
      </section>
    </Show>
  );

  const sourceWords = () => {
    const source = api()?.source;
    if (!source) return null;
    const named = [api()!.title, api()!.version].filter(Boolean).join(' ');
    if (source.kind === 'graphql') return `GraphQL, as the service gives its schema at ${source.where}`;
    if (source.kind === 'grpc') return `gRPC, as the service says what it offers by reflection (${source.where})`;
    const from = source.kind === 'file' ? `read from ${source.where}` : `as the service gives it at ${source.where}`;
    return `${named || 'The API'}, ${from}`;
  };

  const Row = (row: { id: string }) => {
    const one = () => byId().get(row.id);
    return (
      <Show when={one()}>
        {(shown) => (
          <li>
            <button
              type="button"
              class="api-row"
              aria-current={operation()?.id === row.id && view() === 'request' ? 'true' : undefined}
              onClick={() => {
                setPicked(row.id);
                setView('request');
                setSendProblem(null);
                setHanded(null);
                setAdding(null);
                setAdded(null);
              }}
            >
              <span class="api-method mono" data-method={operationShown(shown()).tone}>
                {operationShown(shown()).tag}
              </span>
              <span class="api-path mono" classList={{ old: shown().deprecated }}>
                {operationShown(shown()).name}
              </span>
              <Show when={shown().change}>
                {(mark) => (
                  <span class="tag" classList={{ accent: mark() === 'changed', good: mark() === 'new' }}>
                    {mark() === 'new' ? 'new' : 'changed'}
                  </span>
                )}
              </Show>
            </button>
          </li>
        )}
      </Show>
    );
  };

  /** Under a change of the contract: what changed field by field, and why it matters to a client. */
  const ChangeMore = (props: { change: ContractChange }) => (
    <span class="api-change-more">
      <Show when={props.change.delta}>{(delta) => <code class="mono api-delta">{delta()}</code>}</Show>
      <span class="fine">{whyOf(props.change)}</span>
    </span>
  );

  const Contract = () => (
    <section class="api-one" aria-label="What the task changes in the contract">
      <Show
        when={api()?.contract}
        fallback={
          <>
            <p class="soft">{api()?.contractNote ?? 'There is no description of the API to compare.'}</p>
            <Describe />
          </>
        }
      >
        {(contract) => (
          <>
            <h2 class="api-title">
              {contractWords(contract().changes)}
              <span class="fine"> against {contract().against}</span>
            </h2>
            <div class="api-send">
              <button type="button" class="btn small" disabled={rereading()} onClick={() => void compareAgain()}>
                {rereading() ? 'Comparing' : 'Compare again'}
              </button>
              <Show when={comparedAt()}>
                {(when) => <span class="fine">Compared {sinceWords(when(), now())}</span>}
              </Show>
              <span class="grow" />
              <Show when={contractHanded() && !contractHanded()!.startsWith('What the task changed in')}>
                <span class="fine">It goes along with your next message.</span>
              </Show>
              <Show when={contract().changes.length > 0}>
                <button type="button" class="btn small ghost" onClick={() => showContract(null)}>
                  Show the contract to the agent
                </button>
              </Show>
            </div>
            <Show when={contract().changes.length === 0}>
              <p class="soft">A client written against {contract().against} sees the same API in this task.</p>
            </Show>
            <Show when={api()?.describedBase}>
              <Describe />
            </Show>
            <For each={['breaking', 'careful', 'safe'] as const}>
              {(level) => (
                <Show when={contract().changes.some((one) => one.level === level)}>
                  <h3 class="api-level" data-level={level}>
                    {levelWord[level]}
                  </h3>
                  <ul class="api-changes">
                    <For each={contract().changes.filter((one) => one.level === level)}>
                      {(one) => (
                        <li>
                          <Show
                            when={byId().has(one.operation)}
                            fallback={<span class="mono api-change-op">{one.operation}</span>}
                          >
                            <button
                              type="button"
                              class="link mono api-change-op"
                              onClick={() => {
                                setPicked(one.operation);
                                setView('request');
                              }}
                            >
                              {one.operation}
                            </button>
                          </Show>
                          <Marked text={one.text} />
                          <ChangeMore change={one} />
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
              )}
            </For>
            <Show when={contract().changes.length > 0 && unchangedWords(operations(), contract().against)}>
              {(words) => <p class="fine api-unchanged">{words()}</p>}
            </Show>
          </>
        )}
      </Show>
    </section>
  );

  /**
   * How fast the answer on show came: of many sendings, the middle time and the 95th percentile;
   * and, with a base that runs here, the same request at the base beside it, with whether the two
   * answers say the same.
   */
  const Speed = (props: { got: ApiAnswer }) => {
    const there = () => baseAnswer();
    const against = () => (there() ? atBaseWords(there()!.answer, props.got) : null);
    const compared = () => there()?.compared ?? null;
    return (
      <section class="api-speed" aria-label="Speed">
        <div class="api-send">
          <span class="api-speed-time mono">{msWords(middleOf(props.got))}</span>
          <Show when={props.got.timing}>{(timing) => <span class="fine mono">{timingWords(timing())}</span>}</Show>
          <Show when={against()}>
            {(words) => (
              <>
                <span>{words().was}</span>
                <Show when={words().change}>
                  {(change) => (
                    <span class="api-run-change" data-way={change().way}>
                      {change().words}
                      <Show when={change().doubt}>{(doubt) => <span class="fine"> ({doubtWords[doubt()]})</span>}</Show>
                    </span>
                  )}
                </Show>
              </>
            )}
          </Show>
          <span class="grow" />
          <Show when={api()?.compareWith}>
            <button type="button" class="btn small ghost" disabled={toBase()} onClick={() => void sendToBase()}>
              {toBase() ? 'Waiting for the base' : there() ? 'Send to the base again' : 'Send to the base too'}
            </button>
          </Show>
        </div>
        <Show when={!there() && api()?.compareWith}>
          <p class="fine">
            Sends the same request{' '}
            {Math.max(1, (props.got.runs ?? []).length) === 1 ? 'once' : `${props.got.runs!.length} times`} to{' '}
            <span class="mono">{api()!.compareWith}</span>, where the base runs, and compares the answers field by
            field.
            {requestChangesData({ method: props.got.sent.method, body: sentWith()[key()]?.body ?? '' })
              ? ' It changes data: the base’s data changes too.'
              : ''}
          </p>
        </Show>
        <Show when={there()}>
          {(found) => (
            <>
              <Show when={found().answer.status !== props.got.status}>
                <p class="fine">
                  The base answered {statusWords(found().answer)}; the task {statusWords(props.got)}.
                </p>
              </Show>
              <Show when={compared()} fallback={<p class="fine">The answers are not text, and were not compared.</p>}>
                {(one) => (
                  <Show
                    when={one().differences.length > 0}
                    fallback={
                      <p class="fine">
                        {one().answers === 'same'
                          ? 'The answer is the same as the base’s.'
                          : (one().note ?? 'The answers were not compared.')}
                      </p>
                    }
                  >
                    <ul class="api-differences" aria-label="Where the answer differs from the base’s">
                      <For each={one().differences}>
                        {(difference) => (
                          <li>
                            <code class="mono api-name">{differencePlace(difference)}</code>
                            <span>{differenceWords(difference)}</span>
                          </li>
                        )}
                      </For>
                      <Show when={one().more > 0}>
                        <li class="fine">and {one().more} more</li>
                      </Show>
                    </ul>
                    <p class="fine">
                      Each was sent once here, so a field that changes by itself from call to call shows as a difference
                      too. A set sent in rounds tells the two apart.
                    </p>
                  </Show>
                )}
              </Show>
            </>
          )}
        </Show>
      </section>
    );
  };

  const Request = () => (
    <section class="api-one" aria-label="Request">
      <Show
        when={operation()}
        fallback={
          <>
            <h2 class="api-title">Any request</h2>
            <div class="api-free">
              <label class="sr-only" for={`api-method-${taskId}`}>
                Method
              </label>
              <select
                id={`api-method-${taskId}`}
                class="issue-place mono"
                value={free().method}
                onChange={(event) => setFree({ ...free(), method: event.currentTarget.value })}
              >
                <For each={METHODS}>{(method) => <option value={method}>{method}</option>}</For>
              </select>
              <label class="sr-only" for={`api-path-${taskId}`}>
                Path of the request
              </label>
              <input
                id={`api-path-${taskId}`}
                class="field mono grow"
                spellcheck={false}
                placeholder="/health"
                value={free().path}
                onInput={(event) => setFree({ ...free(), path: event.currentTarget.value })}
                onKeyDown={(event) => event.key === 'Enter' && void send()}
              />
            </div>
          </>
        }
      >
        {(one) => (
          <>
            <h2 class="api-title">
              <span class="api-method mono" data-method={operationShown(one()).tone}>
                {operationShown(one()).tag}
              </span>
              <span class="mono">{operationShown(one()).name}</span>
              <Show when={one().deprecated}>
                <span class="tag">deprecated</span>
              </Show>
            </h2>
            <Show when={one().summary}>
              <p class="soft">{one().summary}</p>
            </Show>
            <Show when={changesOf(one().id).length > 0}>
              <ul class="api-changes of-one" aria-label="What the task changed here">
                <For each={changesOf(one().id)}>
                  {(change) => (
                    <li>
                      <span class="tag" data-level={change.level}>
                        {levelWord[change.level]}
                      </span>
                      <Show when={change.of}>
                        <span class="mono api-change-op">{change.of}</span>
                      </Show>
                      <Marked text={change.text} />
                      <ChangeMore change={change} />
                    </li>
                  )}
                </For>
              </ul>
              <div class="api-send">
                <button type="button" class="btn small ghost" onClick={() => showContract(one().id)}>
                  Show these changes to the agent
                </button>
                <Show when={contractHanded() === `What the task changed in ${one().id}`}>
                  <span class="fine">It goes along with your next message.</span>
                </Show>
              </div>
            </Show>
            <Show when={one().parameters.length > 0}>
              <div class="api-params">
                <For each={one().parameters}>
                  {(parameter) => (
                    <>
                      <label
                        for={`api-${taskId}-${one().id}-${valueKey(parameter)}`}
                        title={parameter.about || undefined}
                      >
                        <span class="mono">{parameter.name}</span>
                        <span class="fine">
                          {parameter.in}
                          {parameter.required ? ', needed' : ''}
                        </span>
                      </label>
                      <input
                        id={`api-${taskId}-${one().id}-${valueKey(parameter)}`}
                        class="field mono"
                        spellcheck={false}
                        placeholder={parameter.kind}
                        value={draft().values[valueKey(parameter)] ?? ''}
                        onInput={(event) => setValue(valueKey(parameter), event.currentTarget.value)}
                        onKeyDown={(event) => event.key === 'Enter' && void send()}
                      />
                    </>
                  )}
                </For>
              </div>
            </Show>
          </>
        )}
      </Show>

      <Show when={asGraphql()}>
        <label class="api-label" for={`api-document-${taskId}`}>
          Document
          <span class="fine"> what is asked for, in GraphQL</span>
        </label>
        <textarea
          id={`api-document-${taskId}`}
          class="api-text mono"
          rows={Math.min(22, Math.max(4, (draft().document ?? '').split('\n').length + 1))}
          spellcheck={false}
          value={draft().document ?? ''}
          onInput={(event) => change({ document: event.currentTarget.value })}
        />
        <label class="api-label" for={`api-variables-${taskId}`}>
          Variables
          <span class="fine"> as JSON; one that is left out takes the value the schema has for it</span>
        </label>
        <textarea
          id={`api-variables-${taskId}`}
          class="api-text mono"
          rows={Math.min(10, Math.max(2, (draft().variables ?? '').split('\n').length + 1))}
          spellcheck={false}
          placeholder="{}"
          value={draft().variables ?? ''}
          onInput={(event) => change({ variables: event.currentTarget.value })}
        />
      </Show>
      <Show when={takesBody() && !asGraphql()}>
        <label class="api-label" for={`api-body-${taskId}`}>
          Body
          <span class="fine"> {asGrpc() ? 'the message, written as JSON' : (operation()?.body?.kind ?? '')}</span>
        </label>
        <textarea
          id={`api-body-${taskId}`}
          class="api-text mono"
          rows={Math.min(14, Math.max(4, draft().body.split('\n').length + 1))}
          spellcheck={false}
          value={draft().body}
          onInput={(event) => change({ body: event.currentTarget.value })}
        />
      </Show>
      <details class="api-more">
        <summary>Headers of this request{draft().headers.trim() ? ' (some are set)' : ''}</summary>
        <label class="sr-only" for={`api-headers-${taskId}`}>
          Headers of this request, one on a line
        </label>
        <textarea
          id={`api-headers-${taskId}`}
          class="api-text mono"
          rows={3}
          spellcheck={false}
          placeholder="X-Request-Id: try-1"
          value={draft().headers}
          onInput={(event) => change({ headers: event.currentTarget.value })}
        />
        <Show when={(api()?.settings.headers.length ?? 0) > 0}>
          <p class="fine">
            Sent with every request: {(api()?.settings.headers ?? []).map(([name]) => name).join(', ')}.
          </p>
        </Show>
      </details>

      <div class="api-send">
        <button type="button" class="btn" disabled={sending() || refusal() !== null} onClick={() => void send()}>
          {sending() ? 'Waiting for the answer' : times() > 1 ? `Send ${times()} times` : 'Send'}
        </button>
        <label class="sr-only" for={`api-times-${taskId}`}>
          How many times to send
        </label>
        <select
          id={`api-times-${taskId}`}
          class="issue-place"
          value={String(times())}
          onChange={(event) => setTimes(Number(event.currentTarget.value))}
        >
          <For each={TIMES}>{(n) => <option value={String(n)}>{n === 1 ? 'once' : `${n} times`}</option>}</For>
        </select>
        <button type="button" class="btn ghost" aria-expanded={adding() !== null} onClick={startAdding}>
          Add to a set
        </button>
        <span class="mono api-url" aria-label="Where the request goes">
          {request().method} {api()?.address ? `http://${api()!.address}` : ''}
          {request().path}
        </span>
      </div>
      <Show when={refusal() && api()?.address}>
        <p class="fine">{refusal()}.</p>
      </Show>
      <Show when={adding()}>
        {(choice) => (
          <form
            class="api-add"
            aria-label="Add the request to a set"
            onSubmit={(event) => {
              event.preventDefault();
              void addToSet();
            }}
          >
            <label class="sr-only" for={`api-add-to-${taskId}`}>
              Which set
            </label>
            <select
              id={`api-add-to-${taskId}`}
              class="issue-place"
              value={choice().to}
              onChange={(event) => setAdding({ ...choice(), to: event.currentTarget.value })}
            >
              <For each={sets()}>{(set) => <option value={set.name}>{set.name}</option>}</For>
              <option value={NEW_SET}>A new set</option>
            </select>
            <Show when={choice().to === NEW_SET}>
              <label class="sr-only" for={`api-add-name-${taskId}`}>
                Name of the new set
              </label>
              <input
                id={`api-add-name-${taskId}`}
                class="field grow"
                placeholder="The reads of the dashboard"
                value={choice().name}
                onInput={(event) => setAdding({ ...choice(), name: event.currentTarget.value })}
              />
            </Show>
            <button
              type="submit"
              class="btn small"
              disabled={cannotKeep() !== null || (choice().to === NEW_SET && choice().name.trim() === '')}
            >
              Add
            </button>
            <button type="button" class="btn small ghost" onClick={() => setAdding(null)}>
              Cancel
            </button>
            <Show when={cannotKeep()}>
              <span class="fine">{cannotKeep()}.</span>
            </Show>
          </form>
        )}
      </Show>
      <Show when={added()}>
        {(name) => (
          <p class="fine" role="status">
            Added to “{name()}”.{' '}
            <button
              type="button"
              class="btn small ghost"
              onClick={() => {
                setPickedSet(name());
                setView('sets');
              }}
            >
              Open the set
            </button>
          </p>
        )}
      </Show>
      <Show when={sendProblem()}>
        <p class="banner danger" role="alert">
          <span class="grow">{sendProblem()}</span>
        </p>
      </Show>

      <Show when={answer()}>
        {(got) => (
          <section class="api-answer" aria-label="Answer">
            <div class="api-answer-head">
              <span class="tag mono" data-tone={answerTone(got())}>
                {statusWords(got())}
                {(got().errors ?? []).length > 0 ? `, ${errorsWords(got().errors!)}` : ''}
              </span>
              <span class="fine">
                {(got().runs ?? []).length > 1 ? runsWords(got().runs!) : tookWords(got().took)} ·{' '}
                {sizeWords(got().size)}
                {streamWords(got()) ? ` · ${streamWords(got())}` : got().cut ? ', the start of it' : ''}
              </span>
              <Show when={(got().statuses ?? []).length > 1}>
                <span class="tag" data-tone="refused">
                  statuses {statusesWords(got())}
                </span>
              </Show>
              <span class="grow" />
              <Show when={handed()}>
                <span class="fine">It goes along with your next message.</span>
              </Show>
              <button type="button" class="btn small" onClick={showAgent}>
                Show it to the agent
              </button>
            </div>
            <Show when={got().timing || baseAnswer() || api()?.compareWith}>
              <Speed got={got()} />
            </Show>
            <Show when={serverTiming(got().headers).length > 0}>
              <section class="api-trace api-server-timing" aria-label="Where the time went, as the service said">
                <h3 class="api-run-title">
                  Where the time went
                  <span class="fine"> as the service said in its Server-Timing header</span>
                </h3>
                <ul class="api-parts" aria-label={serverTimingWords(serverTiming(got().headers))}>
                  <For each={serverTiming(got().headers)}>
                    {(one) => (
                      <li>
                        <span>{one.about || one.name}</span>
                        <Show when={one.about}>
                          <span class="fine mono">{one.name}</span>
                        </Show>
                        <span class="mono">{one.ms === null ? 'no time given' : msWords(one.ms)}</span>
                      </li>
                    )}
                  </For>
                </ul>
              </section>
            </Show>
            <Show when={(got().errors ?? []).length > 0}>
              <div class="banner danger api-errors" role="alert">
                <span class="grow">
                  The service answered {got().status} and says in the body that the request failed:
                  <ul aria-label="What the service says went wrong">
                    <For each={got().errors}>{(error) => <li>{error}</li>}</For>
                  </ul>
                </span>
              </div>
            </Show>
            <Show when={grpcFailure(got())}>
              {(words) => (
                <p class="banner danger api-errors" role="alert">
                  <span class="grow">{words()}</span>
                </p>
              )}
            </Show>
            <Show when={deployedLine()}>{(line) => <p class="fine api-deployed">{line()}</p>}</Show>
            <Show when={traced()}>
              {(found) => (
                <Show
                  when={found().breakdown}
                  fallback={<TraceHelp tracesTo={found().tracesTo} heard={found().heard} door={found().door ?? null} />}
                >
                  {(split) => <Breakdown found={split()} taskId={taskId} />}
                </Show>
              )}
            </Show>
            <Show when={profiled()}>{(found) => <ProfileView found={found()} />}</Show>
            <Show when={profiled() && api()?.compareWith}>
              {(base) => (
                <>
                  <Show when={against()}>{(change) => <ProfileAgainstBase change={change()} base={base()} />}</Show>
                  <Show when={baseProfiled() === null && api()?.profileTo}>
                    {(postTo) => (
                      <BaseSamplerHelp folder={api()?.samplerFolder ?? ''} postTo={postTo()} base={base()} />
                    )}
                  </Show>
                  <div class="api-send">
                    <button
                      type="button"
                      class="btn small ghost"
                      disabled={comparing()}
                      onClick={() => void compareWithBase()}
                    >
                      {comparing() ? 'Asking the base' : 'Profile the base too'}
                    </button>
                    <span class="fine">
                      Sends the same request to <span class="mono">{base()}</span>, where the base runs, and sets the
                      functions of the two against each other.
                    </span>
                  </div>
                </>
              )}
            </Show>
            <Show when={traced()?.breakdown ?? profiled()}>
              <div class="api-send">
                <button type="button" class="btn small ghost" onClick={writeTask}>
                  Write a task from this
                </button>
                <span class="fine">
                  Opens a new task on Home with these numbers as its text. Nothing starts until you start it.
                </span>
              </div>
            </Show>
            <Show when={eachThing().length > 1}>
              <div class="api-send">
                <button type="button" class="btn small ghost" onClick={writeTasks}>
                  Write {eachThing().length} tasks, one for each thing found
                </button>
                <span class="fine">
                  Each is about one function or one fault and leaves the others alone, so several agents can work at
                  once, each in its own copy of the code. They wait on Home; you start each one yourself.
                </span>
              </div>
            </Show>
            <Show
              when={got().kind !== 'binary'}
              fallback={<p class="soft">The answer is {sizeWords(got().size)} that are not text.</p>}
            >
              <Show
                when={got().body !== ''}
                fallback={
                  // An answer of gRPC that failed has said all it has to say above.
                  <Show when={!grpcFailure(got())}>
                    <p class="soft">{got().grpc ? 'The answer has no message.' : 'The answer has no body.'}</p>
                  </Show>
                }
              >
                <pre class="api-body mono" tabindex="0" aria-label="Body of the answer">
                  {shownBody(got())}
                </pre>
              </Show>
            </Show>
            <details class="api-more">
              <summary>Headers of the answer</summary>
              <dl class="api-headers mono">
                <For each={got().headers}>
                  {([name, value]) => (
                    <>
                      <dt>{name}</dt>
                      <dd>{value}</dd>
                    </>
                  )}
                </For>
              </dl>
            </details>
          </section>
        )}
      </Show>
    </section>
  );

  return (
    <div class="api">
      <div class="preview-bar">
        <span class="preview-address">
          <input
            class="mono"
            type="text"
            aria-label="Address of the service"
            placeholder="localhost:8000"
            spellcheck={false}
            ref={addressInput}
            onChange={(event) => void keep({ address: event.currentTarget.value })}
          />
        </span>
        <Show when={sourceWords()}>
          <span class="fine api-source">{sourceWords()}</span>
        </Show>
        <span class="grow" />
        <Show when={api()?.source}>
          <button
            type="button"
            class="btn small"
            classList={{ ghost: view() !== 'contract' }}
            aria-pressed={view() === 'contract'}
            onClick={() => setView(view() === 'contract' ? 'request' : 'contract')}
          >
            {api()?.contract ? contractWords(api()!.contract!.changes) : 'Contract'}
          </button>
        </Show>
        <button
          type="button"
          class="btn small"
          classList={{ ghost: view() !== 'sets' }}
          aria-pressed={view() === 'sets'}
          title="Requests kept together, sent in rounds: alone, or against a service that runs the base branch"
          onClick={() => setView(view() === 'sets' ? 'request' : 'sets')}
        >
          Sets
          <Show when={sets().length > 0}>
            <span class="count">{sets().length}</span>
          </Show>
        </button>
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
          aria-label="How the API is read"
          onSubmit={(event) => {
            event.preventDefault();
            void saveSettings();
          }}
        >
          <label for={`api-spec-${taskId}`}>Where the description is</label>
          <input
            id={`api-spec-${taskId}`}
            class="field mono"
            spellcheck={false}
            placeholder="found by itself: openapi.json in the project, /openapi.json or /graphql on the service, or the reflection of gRPC"
            value={specAt()}
            onInput={(event) => setSpecAt(event.currentTarget.value)}
          />
          <label for={`api-base-${taskId}`}>A service that runs the base branch</label>
          <input
            id={`api-base-${taskId}`}
            class="field mono"
            spellcheck={false}
            placeholder="localhost:8001 to compare times and answers too; https://staging.example.com for the contract alone"
            value={baseAt()}
            onInput={(event) => setBaseAt(event.currentTarget.value)}
          />
          <label for={`api-describe-${taskId}`}>A command that prints the description</label>
          <input
            id={`api-describe-${taskId}`}
            class="field mono"
            spellcheck={false}
            placeholder={
              api()?.settings.describeFound ??
              'for a service that describes itself only in code: it is run in a copy of the base, to compare the contract with no base running'
            }
            value={describeBy()}
            onInput={(event) => setDescribeBy(event.currentTarget.value)}
          />
          <label for={`api-every-${taskId}`}>Headers for every request</label>
          <textarea
            id={`api-every-${taskId}`}
            class="api-text mono"
            rows={2}
            spellcheck={false}
            placeholder="Authorization: Bearer …"
            value={everyHeader()}
            onInput={(event) => setEveryHeader(event.currentTarget.value)}
          />
          <span />
          <span class="api-setup-end">
            <button type="submit" class="btn small" disabled={saving()}>
              Save
            </button>
            <button type="button" class="btn small ghost" onClick={() => setSetting(false)}>
              Cancel
            </button>
            <span class="fine">Kept for the project, on this computer.</span>
          </span>
        </form>
      </Show>
      <Show when={problem() ?? api()?.note}>
        <p class="banner flush" classList={{ danger: problem() !== null }} role={problem() ? 'alert' : 'status'}>
          <span class="grow">{problem() ?? api()?.note}</span>
        </p>
      </Show>
      <Show when={api()} fallback={<p class="bottom-note">Reading the API of this task</p>}>
        <div class="api-split">
          <nav class="api-list" aria-label="What the API offers" style={{ flex: `0 0 ${sizeOf('list')}px` }}>
            <Show when={api()?.contract}>
              <div class="switcher api-scope" role="group" aria-label="Which operations to list">
                <button
                  type="button"
                  aria-pressed={onlyTouched()}
                  title={`The operations this task added or changed, against ${api()!.contract!.against}`}
                  onClick={() => setScope('touched')}
                >
                  Changed <span class="count">{touched().length}</span>
                </button>
                <button type="button" aria-pressed={!onlyTouched()} onClick={() => setScope('all')}>
                  All <span class="count">{operations().length}</span>
                </button>
              </div>
            </Show>
            <Show when={operations().length > 6}>
              <label class="sr-only" for={`api-filter-${taskId}`}>
                Find an operation
              </label>
              <input
                id={`api-filter-${taskId}`}
                class="field"
                type="search"
                placeholder="Find"
                value={filter()}
                onInput={(event) => setFilter(event.currentTarget.value)}
              />
            </Show>
            <Show when={onlyTouched() && touched().length === 0}>
              <p class="fine api-none">This task changes no operation of the API.</p>
            </Show>
            <ul>
              <For each={shownIds()}>{(id) => <Row id={id} />}</For>
              <li>
                <button
                  type="button"
                  class="api-row"
                  aria-current={!operation() && view() === 'request' ? 'true' : undefined}
                  onClick={() => {
                    setPicked(ANY);
                    setView('request');
                  }}
                >
                  <span class="api-path">Any request</span>
                </button>
              </li>
            </ul>
          </nav>
          <Grip name="list" edge="right" label="Drag to make the list of operations wider or narrower" />
          <Show when={view() !== 'sets'} fallback={<ApiSets taskId={taskId} api={api} reload={load} />}>
            <Show when={view() === 'contract'} fallback={<Request />}>
              <Contract />
            </Show>
          </Show>
        </div>
      </Show>
    </div>
  );
}
