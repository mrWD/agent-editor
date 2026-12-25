import { Show, type JSX } from 'solid-js';
import { CLOUD_TOKENS, jiraKind, jiraMissing } from '../core/jira';
import { connectJira, forgetJira, type Integrations, type JiraAccount } from '../core/store';
import { AccountFields, createAccountForm, type AccountForm } from './AccountForm';

/** What is typed to connect Jira, and the press that connects it. */
export const createJiraForm = (act: (work: () => Promise<unknown>) => Promise<void>): AccountForm =>
  createAccountForm({ kind: jiraKind, missing: jiraMissing, connect: connectJira }, act);

/** The three things Jira is connected with, one under another. `id` begins the names of the fields. */
export function JiraFields(props: { form: AccountForm; id: string }): JSX.Element {
  return (
    <AccountFields
      form={props.form}
      id={props.id}
      name="Jira"
      such="https://acme.atlassian.net"
      serverToken="Personal access token"
    >
      <Show
        when={props.form.kind() === 'server'}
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
      </Show>
    </AccountFields>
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
          class="account-form"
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
