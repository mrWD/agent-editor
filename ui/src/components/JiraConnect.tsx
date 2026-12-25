import { createSignal, Show, type JSX } from 'solid-js';
import { CLOUD_TOKENS, jiraKind, jiraMissing } from '../core/jira';
import { connectJira, forgetJira, type Integrations, type JiraAccount } from '../core/store';

/**
 * What is typed to connect Jira, and the press that connects it. The core asks Jira whose token it
 * is before it keeps anything, so what goes wrong is said while the fields still hold what was typed.
 */
export function createJiraForm(act: (work: () => Promise<unknown>) => Promise<void>) {
  const [url, setUrl] = createSignal('');
  const [email, setEmail] = createSignal('');
  const [token, setToken] = createSignal('');
  const [asking, setAsking] = createSignal(false);
  const connect = () =>
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    act(async () => {
      if (asking()) return;
      const typed = { url: url().trim(), email: email().trim(), token: token().trim() };
      const missing = jiraMissing(typed);
      if (missing) throw new Error(missing);
      setAsking(true);
      try {
        // A server of one's own takes the token alone: an e-mail typed for another address is not sent along.
        await connectJira(jiraKind(typed.url) === 'server' ? { ...typed, email: '' } : typed);
        setToken('');
      } finally {
        setAsking(false);
      }
    });
  return { url, setUrl, email, setEmail, token, setToken, asking, connect };
}

export type JiraForm = ReturnType<typeof createJiraForm>;

/** The three things Jira is connected with, one under another. `id` begins the names of the fields. */
export function JiraFields(props: { form: JiraForm; id: string }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- the card makes one of these and never another
  const form = props.form;
  const kind = () => jiraKind(form.url());
  return (
    <>
      <label for={`${props.id}-url`}>Address of your Jira</label>
      <input
        id={`${props.id}-url`}
        class="field"
        type="text"
        inputmode="url"
        autocomplete="off"
        autocapitalize="off"
        spellcheck={false}
        placeholder="https://acme.atlassian.net"
        value={form.url()}
        onInput={(event) => form.setUrl(event.currentTarget.value)}
      />
      <Show when={kind() !== 'server'}>
        <label for={`${props.id}-email`}>E-mail of your Atlassian account</label>
        <input
          id={`${props.id}-email`}
          class="field"
          type="email"
          autocomplete="off"
          spellcheck={false}
          placeholder="you@acme.com"
          value={form.email()}
          onInput={(event) => form.setEmail(event.currentTarget.value)}
        />
      </Show>
      <label for={`${props.id}-token`}>{kind() === 'server' ? 'Personal access token' : 'API token'}</label>
      <input
        id={`${props.id}-token`}
        class="field"
        type="password"
        autocomplete="off"
        spellcheck={false}
        value={form.token()}
        onInput={(event) => form.setToken(event.currentTarget.value)}
      />
      <p class="fine jira-where">
        <Show
          when={kind() === 'server'}
          fallback={
            <>
              Make a token on{' '}
              <a href={CLOUD_TOKENS} target="_blank" rel="noreferrer">
                Atlassian’s page of API tokens
              </a>{' '}
              with “Create API token”, the one without scopes. It runs out after a year at most.
            </>
          }
        >
          Make a token in your Jira: your picture at the top right, Profile, Personal Access Tokens, Create token.
        </Show>{' '}
        The core keeps it on this computer, in its own database, as it was typed.
      </p>
    </>
  );
}

/** The panel that says how to connect Jira, or which account is connected. */
export function JiraCard(props: {
  jira: Integrations['jira'];
  account: JiraAccount | null;
  accountProblem: string | null;
  act: (work: () => Promise<unknown>) => Promise<void>;
  onDone: () => void;
}): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- the screen gives one and never another
  const form = createJiraForm(props.act);
  const Done = () => (
    <button
      type="button"
      class="btn small ghost"
      aria-label="Done with the card of Jira"
      onClick={() => props.onDone()}
    >
      Done
    </button>
  );
  return (
    <Show
      when={!props.jira.connected}
      fallback={
        <section class="issues-connect" aria-label="Jira">
          <span class="grow soft">
            <Show
              when={props.account}
              fallback={
                props.accountProblem ?? `Jira is connected at ${props.jira.url}, with a token kept on this computer.`
              }
            >
              {(who) => (
                <>
                  Connected to Jira{who().name ? ` as ${who().name}` : ''} at {who().site}. The token is kept on this
                  computer.
                </>
              )}
            </Show>
          </span>
          <button type="button" class="btn small ghost" onClick={() => void props.act(() => forgetJira())}>
            Forget the token
          </button>
          <Done />
        </section>
      }
    >
      <section class="issues-connect connect-how" aria-label="Jira">
        <div class="issues-linear-how">
          <strong>Connect Jira</strong> to see the issues assigned to you and start tasks from them.{' '}
          <span class="soft">Jira Cloud and a Jira on your company’s own server both work.</span>
        </div>
        <form
          class="jira-form"
          aria-label="Connect Jira"
          onSubmit={(event) => {
            event.preventDefault();
            void form.connect();
          }}
        >
          <JiraFields form={form} id="jira" />
          <div class="connect-row">
            <button type="submit" class="btn small" disabled={form.asking()}>
              {form.asking() ? 'Asking Jira' : 'Connect Jira'}
            </button>
            <Done />
          </div>
        </form>
      </section>
    </Show>
  );
}
