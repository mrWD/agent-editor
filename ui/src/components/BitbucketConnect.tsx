import { createSignal, For, Show, type JSX } from 'solid-js';
import { BITBUCKET_CLOUD, BITBUCKET_SCOPES, bitbucketKind, bitbucketMissing } from '../core/bitbucket';
import { CLOUD_TOKENS } from '../core/jira';
import { connectBitbucket, forgetBitbucket, type Integrations } from '../core/store';
import { AccountFields, createAccountForm, type AccountForm } from './AccountForm';

type Act = (work: () => Promise<unknown>) => Promise<void>;

/** What is typed to connect Bitbucket, and the press that connects it. The address begins as the one that is wanted. */
export const createBitbucketForm = (act: Act, url = BITBUCKET_CLOUD): AccountForm =>
  createAccountForm({ url, kind: bitbucketKind, missing: bitbucketMissing, connect: connectBitbucket }, act);

/** The three things Bitbucket is connected with, one under another. `id` begins the names of the fields. */
export function BitbucketFields(props: { form: AccountForm; id: string }): JSX.Element {
  return (
    <AccountFields
      form={props.form}
      id={props.id}
      name="Bitbucket"
      such={BITBUCKET_CLOUD}
      serverToken="HTTP access token"
    >
      <Show
        when={props.form.kind() === 'server'}
        fallback={
          <>
            Make a token on{' '}
            <a href={CLOUD_TOKENS} target="_blank" rel="noreferrer">
              Atlassian’s page of API tokens
            </a>{' '}
            with “Create API token with scopes”: pick Bitbucket, then{' '}
            <For each={BITBUCKET_SCOPES}>
              {(scope, at) => (
                <>
                  <code>{scope}</code>
                  {at() < BITBUCKET_SCOPES.length - 2 ? ', ' : at() === BITBUCKET_SCOPES.length - 2 ? ' and ' : '. '}
                </>
              )}
            </For>
            App passwords do not work any more.
          </>
        }
      >
        Make a token in your Bitbucket: your picture at the top right, Manage account, HTTP access tokens, Create token,
        with the permission to write to repositories.
      </Show>
    </AccountFields>
  );
}

/** The fields with their buttons. `onCancel` puts the form away again. */
export function BitbucketForm(props: {
  form: AccountForm;
  id: string;
  /** How the form looks where it stands. */
  class?: string;
  cancel: string;
  cancelLabel?: string;
  onCancel: () => void;
}): JSX.Element {
  return (
    <form
      class={props.class ?? 'account-form'}
      aria-label="Connect Bitbucket"
      onSubmit={(event) => {
        event.preventDefault();
        void props.form.connect();
      }}
    >
      <BitbucketFields form={props.form} id={props.id} />
      <div class="connect-row">
        <button type="submit" class="btn small primary" disabled={props.form.asking()}>
          {props.form.asking() ? 'Asking Bitbucket' : 'Connect Bitbucket'}
        </button>
        <button type="button" class="btn small ghost" aria-label={props.cancelLabel} onClick={() => props.onCancel()}>
          {props.cancel}
        </button>
      </div>
    </form>
  );
}

/** The panel that says how to connect Bitbucket, or which account is connected. */
export function BitbucketCard(props: {
  bitbucket: Integrations['bitbucket'];
  act: Act;
  onDone: () => void;
}): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- the screen gives one and never another
  const form = createBitbucketForm(props.act);
  return (
    <Show
      when={!props.bitbucket.connected}
      fallback={
        <section class="issues-connect" aria-label="Bitbucket">
          <span class="grow soft">
            Connected to Bitbucket{props.bitbucket.name ? ` as ${props.bitbucket.name}` : ''} at{' '}
            {props.bitbucket.url?.replace(/^https?:\/\//, '')}. The token is kept on this computer.
          </span>
          <button type="button" class="btn small ghost" onClick={() => void props.act(() => forgetBitbucket())}>
            Forget the token
          </button>
          <button
            type="button"
            class="btn small ghost"
            aria-label="Done with the card of Bitbucket"
            onClick={() => props.onDone()}
          >
            Done
          </button>
        </section>
      }
    >
      <section class="issues-connect connect-how" aria-label="Bitbucket">
        <div class="issues-linear-how">
          <strong>Connect Bitbucket</strong> to open pull requests, follow their pipelines and merge from a task.{' '}
          <span class="soft">
            Bitbucket Cloud and a Bitbucket on your company’s own server both work. It keeps no issues: those come from
            Jira or Linear.
          </span>
        </div>
        <BitbucketForm
          form={form}
          id="bitbucket"
          cancel="Done"
          cancelLabel="Done with the card of Bitbucket"
          onCancel={() => props.onDone()}
        />
      </section>
    </Show>
  );
}

/**
 * What a card says when its project lives on a Bitbucket nobody connected yet: that, and the form that
 * connects it. The cards look again by themselves once it is: the core tells them (`tools.changed`).
 */
export function BitbucketWanted(props: { host: string; said: string }): JSX.Element {
  const [open, setOpen] = createSignal(false);
  const [failed, setFailed] = createSignal<string | null>(null);
  const form = createBitbucketForm(
    async (work) => {
      setFailed(null);
      try {
        await work();
      } catch (error) {
        setFailed(error instanceof Error ? error.message : String(error));
      }
    },
    // eslint-disable-next-line solid/reactivity -- what the field begins as; the user may change it
    `https://${props.host}`,
  );
  return (
    <div class="tool-missing" role="group" aria-label="Bitbucket is not connected">
      <div class="tool-missing-text">
        {/* The core says where the project lives, and which other Bitbucket is connected when one is. */}
        <strong>{props.said}</strong>
        <span class="fine">Pull requests, their pipelines and comments are read there with a token of yours.</span>
      </div>
      <Show
        when={open()}
        fallback={
          <button type="button" class="btn small primary" onClick={() => setOpen(true)}>
            Connect Bitbucket
          </button>
        }
      >
        <div class="tool-missing-form">
          <Show when={failed()}>
            {(why) => (
              <p class="tool-missing-note danger" role="alert">
                {why()}
              </p>
            )}
          </Show>
          <BitbucketForm form={form} id="wanted-bitbucket" cancel="Cancel" onCancel={() => setOpen(false)} />
        </div>
      </Show>
    </div>
  );
}
