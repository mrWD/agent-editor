import { describe, expect, it } from 'vitest';
import { jiraKind, jiraMissing } from './jira';

describe('the kind of Jira an address is of', () => {
  it('is the cloud for the names of Atlassian, a server for any other whole name, and not known for half of one', () => {
    for (const cloud of [
      'acme.atlassian.net',
      'https://acme.atlassian.net/jira/software/projects/APP',
      'ACME.jira.com',
    ])
      expect(jiraKind(cloud), cloud).toBe('cloud');
    for (const own of ['https://jira.example.com/browse/APP-1', 'http://127.0.0.1:8080', 'localhost:8080'])
      expect(jiraKind(own), own).toBe('server');
    for (const half of ['', 'acme', 'https://', 'acme.', 'my jira.com']) expect(jiraKind(half), half).toBe('unknown');
    // A name that only has Atlassian's in it is somebody else's.
    expect(jiraKind('acme.atlassian.net.example.com')).toBe('server');
  });

  it('says what is still missing: the address, the e-mail for the cloud alone, the token', () => {
    expect(jiraMissing({ url: ' ', email: '', token: '' })).toContain('address');
    expect(jiraMissing({ url: 'acme.atlassian.net', email: '', token: 't' })).toContain('e-mail');
    expect(jiraMissing({ url: 'jira.example.com', email: '', token: '' })).toContain('token');
    expect(jiraMissing({ url: 'jira.example.com', email: '', token: 't' })).toBeNull();
    expect(jiraMissing({ url: 'acme.atlassian.net', email: 'a@b.example', token: 't' })).toBeNull();
  });
});
