import { createEffect, createSignal, For, Show, type JSX } from 'solid-js';
import { core } from '../core/client';
import { projectName, type SonarStatus } from '../core/store';
import { whenLabel } from './bits';
import { Mark } from './HealthMark';

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A project SonarQube's part knows nothing of yet, for the moment between two readings. */
const EMPTY = (projectId: string): SonarStatus['projects'][number] => ({ projectId, key: null, from: null });

/**
 * The row of Health about SonarQube: connecting it, which project of SonarQube
 * each project is, and in each project's place what it found, read anew with
 * "Check now". What it found is drawn by Health, with the rest of its findings.
 */
export function SonarRow(props: {
  status: SonarStatus;
  /** The projects in the order of the table's columns. */
  projectIds: string[];
  /** How many findings of SonarQube a project has, and those findings as Health draws them. */
  foundIn: (projectId: string) => number;
  found: (projectId: string) => JSX.Element;
  /** Called when something here changed what Health shows. */
  onChanged: () => void;
  /** The project's files are being read: what SonarQube found in it comes with them. */
  reading?: (projectId: string) => boolean;
}): JSX.Element {
  const [url, setUrl] = createSignal('');
  const [token, setToken] = createSignal('');
  const [connecting, setConnecting] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [problem, setProblem] = createSignal<string | null>(null);
  /** The project whose key is being typed, and what was typed. */
  const [keyOf, setKeyOf] = createSignal<string | null>(null);
  const [key, setKey] = createSignal('');
  let urlField: HTMLInputElement | undefined;
  // The press that opened the form is gone with it: the keyboard goes on in the form's first field.
  createEffect(() => {
    if (connecting()) urlField?.focus();
  });

  const act = async (work: () => Promise<unknown>) => {
    if (busy()) return;
    setBusy(true);
    setProblem(null);
    try {
      await work();
      props.onChanged();
    } catch (error) {
      setProblem(said(error));
    } finally {
      setBusy(false);
    }
  };

  const connect = () => {
    const given = { url: url().trim(), token: token().trim() };
    return act(async () => {
      await core.request('sonar.connect', given);
      setToken('');
      setConnecting(false);
    });
  };

  const saveKey = (projectId: string) => {
    const given = key().trim();
    return act(async () => {
      await core.request('sonar.key', { projectId, key: given });
      setKeyOf(null);
    });
  };

  return (
    <tr class="health-sonar">
      <th scope="row">
        <span class="health-row-title">SonarQube</span>
        <Show when={props.status.connected}>
          <span class="fine health-row-note">
            Connected to {props.status.url}.{' '}
            <Show when={props.status.checkedAt} fallback="Press Check now to read what it found.">
              {(at) => <>Last read {whenLabel(at())}.</>}
            </Show>
          </span>
          <button
            type="button"
            class="btn tiny ghost health-row-action"
            disabled={busy()}
            onClick={() => void act(() => core.request('sonar.connect', { token: '' }))}
          >
            Forget the token
          </button>
        </Show>
        <Show when={problem()}>
          <span class="fine danger health-row-note" role="alert">
            {problem()}
          </span>
        </Show>
      </th>
      <Show
        when={props.status.connected}
        fallback={
          <td colspan={Math.max(1, props.projectIds.length)}>
            <Show
              when={connecting()}
              fallback={
                <div class="health-cv">
                  <Mark mark="none" label="Not set up" />
                  <span>Not connected. It would add what SonarQube finds in each project here.</span>
                  <button type="button" class="btn tiny health-push" onClick={() => setConnecting(true)}>
                    Connect SonarQube
                  </button>
                </div>
              }
            >
              <div class="health-cv health-sonar-form">
                <span class="fine">
                  Give its address and a token of a user who may see the projects. The token is kept on this computer.
                </span>
                <label class="sr-only" for="sonar-url">
                  Address of SonarQube
                </label>
                <input
                  ref={urlField}
                  id="sonar-url"
                  class="field"
                  placeholder="https://sonarcloud.io"
                  autocomplete="off"
                  value={url()}
                  onInput={(event) => setUrl(event.currentTarget.value)}
                />
                <label class="sr-only" for="sonar-token">
                  SonarQube token
                </label>
                <input
                  id="sonar-token"
                  class="field"
                  type="password"
                  autocomplete="off"
                  placeholder="squ_…"
                  value={token()}
                  onInput={(event) => setToken(event.currentTarget.value)}
                  onKeyDown={(event) => event.key === 'Enter' && void connect()}
                />
                <button
                  type="button"
                  class="btn tiny primary"
                  disabled={busy() || url().trim() === '' || token().trim() === ''}
                  onClick={() => void connect()}
                >
                  {busy() ? 'Asking SonarQube' : 'Connect SonarQube'}
                </button>
                <button type="button" class="btn tiny ghost" onClick={() => setConnecting(false)}>
                  Cancel
                </button>
              </div>
            </Show>
          </td>
        }
      >
        {/* By the project's id, which stays the same while Health is read again: a place that was made
            anew for every reading would lose a press that lands between two of them. */}
        <For each={props.projectIds}>
          {(projectId) => {
            const project = () => props.status.projects.find((one) => one.projectId === projectId) ?? EMPTY(projectId);
            return (
              <td>
                <div class="health-stack">
                  <Show when={props.foundIn(projectId) > 0}>{props.found(projectId)}</Show>
                  <Show
                    when={keyOf() === projectId}
                    fallback={
                      <div class="health-cv">
                        <Show
                          when={project().key}
                          fallback={
                            <>
                              <Mark mark="none" label="Not set up" />
                              <span>Not a project of SonarQube yet</span>
                              <span class="fine">no key in its files</span>
                            </>
                          }
                        >
                          {(known) => (
                            <>
                              {/* Over the findings there is no mark of its own: they have theirs. */}
                              <Show when={props.foundIn(projectId) === 0 && props.reading?.(projectId)}>
                                <Mark mark="reading" />
                                <span>Reading…</span>
                              </Show>
                              <Show when={props.foundIn(projectId) === 0 && !props.reading?.(projectId)}>
                                <Mark mark={props.status.checkedAt ? 'ok' : 'none'} />
                                <span>{props.status.checkedAt ? 'Nothing open' : 'Not read yet'}</span>
                              </Show>
                              <code class="mono">{known()}</code>
                              <span class="fine">
                                {project().from === 'file' ? 'from its sonar-project.properties' : 'given here'}
                              </span>
                            </>
                          )}
                        </Show>
                        <button
                          type="button"
                          class="btn tiny ghost health-push"
                          aria-label={`Change the SonarQube key of ${projectName(projectId)}`}
                          onClick={() => {
                            setKey(project().from === 'set' ? (project().key ?? '') : '');
                            setKeyOf(projectId);
                          }}
                        >
                          {project().key ? 'Change the key' : 'Give its key'}
                        </button>
                      </div>
                    }
                  >
                    <div class="health-cv">
                      <input
                        class="field health-key"
                        aria-label={`SonarQube project key for ${projectName(projectId)}`}
                        placeholder="Project key, such as acme:shop-web"
                        value={key()}
                        onInput={(event) => setKey(event.currentTarget.value)}
                        onKeyDown={(event) => event.key === 'Enter' && void saveKey(projectId)}
                      />
                      <button
                        type="button"
                        class="btn tiny health-push"
                        disabled={busy()}
                        onClick={() => void saveKey(projectId)}
                      >
                        {key().trim() === '' ? "Use the files' key" : 'Save'}
                      </button>
                      <button type="button" class="btn tiny ghost" onClick={() => setKeyOf(null)}>
                        Cancel
                      </button>
                    </div>
                  </Show>
                </div>
              </td>
            );
          }}
        </For>
      </Show>
    </tr>
  );
}
