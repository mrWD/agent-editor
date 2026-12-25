/** What is typed to connect a service that has an address, an account and a token. */
export type TypedAccount = { url: string; email: string; token: string };

/**
 * Which kind of service an address is of: the maker's own cloud, or a server of somebody's.
 * `unknown` while it is half an address.
 */
export type AddressKind = 'cloud' | 'server' | 'unknown';

/** The kind of an address, by the names the maker's own cloud goes under. */
export function addressKind(address: string, cloud: RegExp): AddressKind {
  const host = address
    .trim()
    .replace(/^[a-z]+:\/\//i, '')
    .replace(/[/?#].*$/, '')
    .replace(/:\d+$/, '')
    .toLowerCase();
  if (cloud.test(host)) return 'cloud';
  return host === 'localhost' || /^[^\s.]+(\.[^\s.]+)+$/.test(host) ? 'server' : 'unknown';
}
