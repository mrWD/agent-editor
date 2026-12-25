import { describe, expect, it } from 'vitest';
import { bitbucketKind, bitbucketMissing, bitbucketWanted } from './bitbucket';

describe('connecting Bitbucket', () => {
  it('knows the cloud by its name, and takes any other whole name for a server of somebody’s', () => {
    for (const cloud of ['https://bitbucket.org', 'bitbucket.org/acme/shop', 'Bitbucket.org'])
      expect(bitbucketKind(cloud), cloud).toBe('cloud');
    for (const own of ['https://bitbucket.acme.com/projects/SHOP', 'http://127.0.0.1:7990', 'notbitbucket.org'])
      expect(bitbucketKind(own), own).toBe('server');
    expect(bitbucketKind('https://bit')).toBe('unknown');
  });

  it('says what is still missing: the address, the e-mail for the cloud alone, the token', () => {
    expect(bitbucketMissing({ url: ' ', email: '', token: 't' })).toContain('address');
    expect(bitbucketMissing({ url: 'https://bitbucket.org', email: ' ', token: 't' })).toContain('e-mail');
    expect(bitbucketMissing({ url: 'https://bitbucket.org', email: 'a@b.example', token: ' ' })).toContain('token');
    expect(bitbucketMissing({ url: 'https://bitbucket.acme.com', email: '', token: 't' })).toBeNull();
  });

  it('reads out of what the core says where the Bitbucket lives that nobody connected', () => {
    const said = 'Bitbucket is not connected at bitbucket.acme.com, where this project lives.';
    expect(bitbucketWanted(said)).toBe('bitbucket.acme.com');
    expect(bitbucketWanted(`${said} The one that is connected is bitbucket.org.`)).toBe('bitbucket.acme.com');
    expect(bitbucketWanted('Bitbucket refused: Two approvals are needed.')).toBeNull();
    expect(bitbucketWanted(null)).toBeNull();
  });
});
