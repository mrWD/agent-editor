import { addressKind, type AddressKind, type TypedAccount } from './addresses';

/**
 * Connecting Jira: what is typed for it, and what is said about it. There are two kinds, and
 * they want different things. Jira Cloud wants the e-mail of an account with a token made under
 * it; a Jira on a company's own server wants a token by itself.
 */

/** Where an Atlassian account makes its API tokens. It opens in the system's browser. */
export const CLOUD_TOKENS = 'https://id.atlassian.com/manage-profile/security/api-tokens';

/**
 * Which kind of Jira an address is of, as far as it says: Atlassian's own names are the cloud's,
 * and any other whole name is a server of somebody's.
 */
export const jiraKind = (address: string): AddressKind => addressKind(address, /\.(atlassian\.net|jira\.com)$/);

/** Why what was typed is not enough to ask Jira yet; `null` when it is. */
export function jiraMissing(typed: TypedAccount): string | null {
  if (typed.url.trim() === '') return 'Give the address of your Jira first';
  if (jiraKind(typed.url) === 'cloud' && typed.email.trim() === '')
    return 'Give the e-mail of the Atlassian account the token was made under';
  if (typed.token.trim() === '') return 'Paste the token Jira gave you';
  return null;
}
