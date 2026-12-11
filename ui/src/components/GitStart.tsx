import { createEffect, createSignal, For, on, onMount, Show, type JSX } from 'solid-js';
import {
  checkRemote,
  connectLabel,
  connectRemote,
  createOnGithub,
  fitsGithub,
  foundTone,
  gitBeforeStart,
  gitStart,
  ignoreLine,
  remoteInfo,
  startLine,
  tickedLines,
  type BeforeStart,
  type RemoteFound,
  type RemoteInfo,
} from '../core/gitstart';
import type { GitState } from '../core/store';
import { Sure } from '../screens/Changes';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * What the Changes view shows for a folder without git: that there is nothing
 * to commit, and a way to change that. What the press does is said before it
 * is done: the command, the branch, and what would be left out of git.
 */
export function StartGit(props: { taskId: string; why: string; onStarted: (state: GitState) => void }): JSX.Element {
  const [before, setBefore] = createSignal<BeforeStart | null>(null);
  /** The offered lines that were unticked. */
  const [off, setOff] = createSignal<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = createSignal(false);
  const [problem, setProblem] = createSignal<string | null>(null);

  const look = async () => {
    try {
      setBefore(await gitBeforeStart(props.taskId));
    } catch (error) {
      setProblem(message(error));
    }
  };
  onMount(() => void look());

  const toggle = (line: string) => {
    const next = new Set(off());
    if (!next.delete(line)) next.add(line);
    setOff(next);
  };
  const start = async () => {
    const said = before();
    if (!said || busy()) return;
    setBusy(true);
    setProblem(null);
    try {
      props.onStarted(await gitStart(props.taskId, tickedLines(said, off())));
    } catch (error) {
      setProblem(message(error));
      // What was refused may have changed what can be offered: the folder is looked at again.
      void look();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="center-note git-start">
      <h2>Nothing to commit here</h2>
      <p>{props.why}</p>
      <Show when={before()}>
        {(said) => (
          <Show when={!said().refusal} fallback={<p class="git-start-refusal">{said().refusal}</p>}>
            <p>{startLine(said())}</p>
            <Show when={said().ignore.length > 0}>
              <fieldset class="git-after git-start-ignore">
                <legend>Leave out of git</legend>
                <For each={said().ignore}>
                  {(offer) => (
                    <label>
                      <input type="checkbox" checked={!off().has(offer.line)} onChange={() => toggle(offer.line)} />
                      <span class="mono">{offer.line}</span>
                      <span class="fine">{offer.why}</span>
                    </label>
                  )}
                </For>
              </fieldset>
            </Show>
            <Show when={ignoreLine(said(), tickedLines(said(), off()).length)}>
              {(line) => <p class="fine">{line()}</p>}
            </Show>
            <button type="button" class="btn primary" disabled={busy()} onClick={() => void start()}>
              {busy() ? 'Starting git' : 'Start git here'}
            </button>
          </Show>
        )}
      </Show>
      <Show when={problem()}>
        <p class="banner danger flush" role="alert">
          <span class="grow">{problem()}</span>
        </p>
      </Show>
    </div>
  );
}

/**
 * Where the pushes of a task's repository go. Without a remote it offers to
 * connect one: an address that is checked first, or a new repository on
 * GitHub when the editor can reach GitHub already. With one it shows the
 * address, and changes it only after asking. Nothing is pushed from here.
 */
export function RemoteBlock(props: {
  taskId: string;
  git: GitState;
  /** Whether the form is open. The view opens it from wherever a push finds no remote. */
  open: boolean;
  setOpen: (open: boolean) => void;
  onChanged: (state: GitState) => void;
}): JSX.Element {
  const [info, setInfo] = createSignal<RemoteInfo | null>(null);
  const [address, setAddress] = createSignal('');
  /** What was found at the address in the field. Typing another one forgets it. */
  const [found, setFound] = createSignal<RemoteFound | null>(null);
  const [busy, setBusy] = createSignal<'check' | 'connect' | 'create' | null>(null);
  const [problem, setProblem] = createSignal<string | null>(null);
  const [name, setName] = createSignal('');
  const [isPrivate, setPrivate] = createSignal(true);
  let field: HTMLInputElement | undefined;

  const connected = () => props.git.remoteAddress ?? null;
  const changing = () => Boolean(props.git.remote);

  // Opened, the form asks what can be offered here; closed, it forgets what was typed.
  createEffect(
    on(
      () => props.open,
      (open) => {
        setFound(null);
        setProblem(null);
        if (!open) {
          setAddress('');
          return;
        }
        setTimeout(() => field?.focus(), 0);
        void remoteInfo(props.taskId)
          .then((next) => {
            setInfo(next);
            if (!name()) setName(next.suggestedName);
          })
          .catch((error) => setProblem(message(error)));
      },
    ),
  );

  const act = async (what: 'check' | 'connect' | 'create', work: () => Promise<void>) => {
    if (busy()) return;
    setBusy(what);
    setProblem(null);
    try {
      await work();
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(null);
    }
  };
  const check = () =>
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    act('check', async () => {
      setFound(await checkRemote(props.taskId, address()));
    });
  const done = (state: GitState) => {
    props.onChanged(state);
    props.setOpen(false);
  };
  const connect = () =>
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    act('connect', async () => done(await connectRemote(props.taskId, address(), changing())));
  const create = () =>
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    act('create', async () => done(await createOnGithub(props.taskId, name().trim(), isPrivate())));

  return (
    <section class="git-block git-remote" aria-label="Remote repository">
      <div class="git-remote-line">
        <Show
          when={changing()}
          fallback={<span class="grow fine">Not connected to a remote repository, so nothing can be pushed.</span>}
        >
          <span class="grow fine">
            Pushes go to <span class="mono">{connected() ?? props.git.remote}</span>
          </span>
        </Show>
        <Show when={!props.open}>
          <button type="button" class="btn tiny" onClick={() => props.setOpen(true)}>
            {changing() ? 'Change' : 'Connect a remote repository'}
          </button>
        </Show>
      </div>

      <Show when={props.open}>
        <form
          class="git-remote-form"
          onSubmit={(event) => {
            event.preventDefault();
            void check();
          }}
        >
          <label class="pane-title" for={`remote-${props.taskId}`}>
            {changing() ? 'The new address' : 'Address of the repository'}
          </label>
          <input
            id={`remote-${props.taskId}`}
            ref={field}
            class="field mono"
            type="text"
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            placeholder="git@github.com:you/name.git"
            value={address()}
            onInput={(event) => {
              setAddress(event.currentTarget.value);
              setFound(null);
              setProblem(null);
            }}
          />
          <p class="fine">
            An https or ssh address. It is checked first and added as origin; nothing is pushed by connecting.
          </p>
          <Show when={found()}>
            {(result) => (
              <p class={`git-remote-found ${foundTone(result().found)}`} role="status">
                {result().says}
              </p>
            )}
          </Show>
          <Show when={problem()}>
            <p class="banner danger flush" role="alert">
              <span class="grow">{problem()}</span>
            </p>
          </Show>
          <div class="git-remote-actions">
            <Show
              when={found()}
              fallback={
                <button type="submit" class="btn small primary" disabled={Boolean(busy()) || address().trim() === ''}>
                  {busy() === 'check' ? 'Checking' : 'Check the address'}
                </button>
              }
            >
              {(result) => (
                <Show
                  when={changing()}
                  fallback={
                    <button
                      type="button"
                      class="btn small primary"
                      disabled={Boolean(busy())}
                      onClick={() => void connect()}
                    >
                      {busy() === 'connect' ? 'Connecting' : connectLabel(result().found, false)}
                    </button>
                  }
                >
                  {/* Where pushes go is changed for every task of the project: asked twice. */}
                  <Sure
                    class="btn small primary"
                    label={connectLabel(result().found, true)}
                    sure="Really change where pushes go?"
                    about={address()}
                    disabled={Boolean(busy())}
                    onSure={() => void connect()}
                  />
                </Show>
              )}
            </Show>
            <button type="button" class="btn small ghost" onClick={() => props.setOpen(false)}>
              Cancel
            </button>
          </div>

          <Show when={!changing() && info()?.github}>
            <fieldset class="git-after git-remote-github">
              <legend>Or make a new repository on GitHub</legend>
              <label class="pane-title" for={`remote-name-${props.taskId}`}>
                Its name
              </label>
              <input
                id={`remote-name-${props.taskId}`}
                class="field mono"
                type="text"
                autocomplete="off"
                autocapitalize="off"
                spellcheck={false}
                value={name()}
                onInput={(event) => setName(event.currentTarget.value)}
              />
              <label>
                <input
                  type="radio"
                  name={`remote-kind-${props.taskId}`}
                  checked={isPrivate()}
                  onChange={() => setPrivate(true)}
                />
                Private: only you and those you invite see it
              </label>
              <label>
                <input
                  type="radio"
                  name={`remote-kind-${props.taskId}`}
                  checked={!isPrivate()}
                  onChange={() => setPrivate(false)}
                />
                Public: anyone can see it
              </label>
              <p class="fine">
                Made under the account the gh command is signed in to, then added as origin. Nothing is pushed.
              </p>
              <Sure
                class="btn small"
                label={
                  busy() === 'create'
                    ? 'Creating'
                    : `Create a ${isPrivate() ? 'private' : 'public'} repository on GitHub`
                }
                sure={`Really create ${name().trim()} on GitHub, ${isPrivate() ? 'private' : 'public'}?`}
                about={`${name()}:${isPrivate()}`}
                disabled={Boolean(busy()) || !fitsGithub(name())}
                onSure={() => void create()}
              />
            </fieldset>
          </Show>
        </form>
      </Show>
    </section>
  );
}
