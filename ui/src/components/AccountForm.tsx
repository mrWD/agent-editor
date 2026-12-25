import { createSignal, Show, type JSX } from 'solid-js';
import type { AddressKind, TypedAccount } from '../core/addresses';

/** What a service with an address, an account and a token wants, and how it is asked. */
export type AccountWays = {
  /** What the address begins as. */
  url?: string;
  kind: (address: string) => AddressKind;
  /** Why what was typed is not enough yet; `null` when it is. */
  missing: (typed: TypedAccount) => string | null;
  connect: (typed: TypedAccount) => Promise<unknown>;
};

/**
 * What is typed to connect such a service, and the press that connects it. The core asks the service
 * whose token it is before it keeps anything, so what goes wrong is said while the fields still hold
 * what was typed.
 */
export function createAccountForm(ways: AccountWays, act: (work: () => Promise<unknown>) => Promise<void>) {
  const [url, setUrl] = createSignal(ways.url ?? '');
  const [email, setEmail] = createSignal('');
  const [token, setToken] = createSignal('');
  const [asking, setAsking] = createSignal(false);
  const kind = () => ways.kind(url());
  const connect = () =>
    // eslint-disable-next-line solid/reactivity -- called later, as an event handler: it reads what is current then
    act(async () => {
      if (asking()) return;
      const typed = { url: url().trim(), email: email().trim(), token: token().trim() };
      const missing = ways.missing(typed);
      if (missing) throw new Error(missing);
      setAsking(true);
      try {
        // A server of one's own takes the token alone: an e-mail typed for another address is not sent along.
        await ways.connect(kind() === 'server' ? { ...typed, email: '' } : typed);
        setToken('');
      } finally {
        setAsking(false);
      }
    });
  return { url, setUrl, email, setEmail, token, setToken, asking, kind, connect };
}

export type AccountForm = ReturnType<typeof createAccountForm>;

/** The three things it is connected with, one under another. `id` begins the names of the fields. */
export function AccountFields(props: {
  form: AccountForm;
  id: string;
  /** What the service is called: "Address of your Jira". */
  name: string;
  /** An address as it may look. */
  such: string;
  /** What a token is called on a server of one's own. */
  serverToken: string;
  /** Where a token is made. */
  children: JSX.Element;
}): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- the card makes one of these and never another
  const form = props.form;
  return (
    <>
      <label for={`${props.id}-url`}>Address of your {props.name}</label>
      <input
        id={`${props.id}-url`}
        class="field"
        type="text"
        inputmode="url"
        autocomplete="off"
        autocapitalize="off"
        spellcheck={false}
        placeholder={props.such}
        value={form.url()}
        onInput={(event) => form.setUrl(event.currentTarget.value)}
      />
      <Show when={form.kind() !== 'server'}>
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
      <label for={`${props.id}-token`}>{form.kind() === 'server' ? props.serverToken : 'API token'}</label>
      <input
        id={`${props.id}-token`}
        class="field"
        type="password"
        autocomplete="off"
        spellcheck={false}
        value={form.token()}
        onInput={(event) => form.setToken(event.currentTarget.value)}
      />
      <p class="fine account-where">
        {props.children} The core keeps it on this computer, in its own database, as it was typed.
      </p>
    </>
  );
}
