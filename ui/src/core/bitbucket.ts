import { addressKind, type AddressKind, type TypedAccount } from './addresses';

/**
 * Connecting Bitbucket: what is typed for it, and what is said about it. Bitbucket Cloud wants the
 * e-mail of an account with a token made under it; a Bitbucket on a company's own server wants a
 * token by itself. Unlike GitHub and GitLab it has no program of its own to be reached through.
 */

export const BITBUCKET_CLOUD = 'https://bitbucket.org';

/** What a token of the cloud has to be allowed, as Atlassian's page lists it. The core asks for nothing else. */
export const BITBUCKET_SCOPES = [
  'read:user:bitbucket',
  'read:pullrequest:bitbucket',
  'write:pullrequest:bitbucket',
  'read:pipeline:bitbucket',
  'write:pipeline:bitbucket',
] as const;

export const bitbucketKind = (address: string): AddressKind => addressKind(address, /^(.+\.)?bitbucket\.org$/);

/** Why what was typed is not enough to ask Bitbucket yet; `null` when it is. */
export function bitbucketMissing(typed: TypedAccount): string | null {
  if (typed.url.trim() === '') return 'Give the address of your Bitbucket first';
  if (bitbucketKind(typed.url) === 'cloud' && typed.email.trim() === '')
    return 'Give the e-mail of the Atlassian account the token was made under';
  if (typed.token.trim() === '') return 'Paste the token Bitbucket gave you';
  return null;
}

/** Where the Bitbucket lives that a message from the core says is not connected; `null` when it says something else. */
export function bitbucketWanted(said: string | null | undefined): string | null {
  return /Bitbucket is not connected at (\S+?),/.exec(said ?? '')?.[1] ?? null;
}
