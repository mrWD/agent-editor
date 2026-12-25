/**
 * Connecting Jira: what is typed for it, and what is said about it. There are two kinds, and
 * they want different things. Jira Cloud wants the e-mail of an account with a token made under
 * it; a Jira on a company's own server wants a token by itself.
 */

/** Where an Atlassian account makes its API tokens. It opens in the system's browser. */
export const CLOUD_TOKENS = 'https://id.atlassian.com/manage-profile/security/api-tokens';

export type JiraKind = 'cloud' | 'server' | 'unknown';

/**
 * Which kind of Jira an address is of, as far as it says: Atlassian's own names are the cloud's,
 * and any other whole name is a server of somebody's. Half an address is of neither yet.
 */
export function jiraKind(address: string): JiraKind {
  const host = address
    .trim()
    .replace(/^[a-z]+:\/\//i, '')
    .replace(/[/?#].*$/, '')
    .replace(/:\d+$/, '')
    .toLowerCase();
  if (/\.(atlassian\.net|jira\.com)$/.test(host)) return 'cloud';
  return host === 'localhost' || /^[^\s.]+(\.[^\s.]+)+$/.test(host) ? 'server' : 'unknown';
}

/** Why what was typed is not enough to ask Jira yet; `null` when it is. */
export function jiraMissing(typed: { url: string; email: string; token: string }): string | null {
  if (typed.url.trim() === '') return 'Give the address of your Jira first';
  if (jiraKind(typed.url) === 'cloud' && typed.email.trim() === '')
    return 'Give the e-mail of the Atlassian account the token was made under';
  if (typed.token.trim() === '') return 'Paste the token Jira gave you';
  return null;
}
