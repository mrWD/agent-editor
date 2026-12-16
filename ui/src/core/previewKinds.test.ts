import { describe, expect, it } from 'vitest';
import { kindsNotThere, notThere, OPTIONAL_KINDS } from './previewKinds';

describe('the kinds of preview a project has nothing for', () => {
  const none = { metrics: false, package: false, perf: false, infra: false, emails: false };

  it('are the ones the project has nothing for, in the order the kinds stand in', () => {
    expect(kindsNotThere(none).map((one) => one.name)).toEqual(['Metrics', 'Package', 'Perf', 'Infra', 'Emails']);
    expect(kindsNotThere({ ...none, infra: true, package: true }).map((one) => one.name)).toEqual([
      'Metrics',
      'Perf',
      'Emails',
    ]);
    expect(kindsNotThere({ metrics: true, package: true, perf: true, infra: true, emails: true })).toEqual([]);
  });

  it('each say what they show and at least two things that bring them', () => {
    for (const one of OPTIONAL_KINDS) {
      expect(one.shows.length, one.name).toBeGreaterThan(40);
      expect(one.comesWith.length, one.name).toBeGreaterThanOrEqual(2);
      for (const way of one.comesWith) expect(way.what.endsWith('.'), `${one.name}: ${way.what}`).toBe(true);
    }
  });

  it('take a command of the project where the core keeps one, and only there', () => {
    expect(notThere('perf')?.command).toMatchObject({ method: 'perf.set', param: 'bench' });
    expect(notThere('metrics')?.command).toMatchObject({ method: 'metrics.set', param: 'command' });
    expect(notThere('infra')?.command).toBeUndefined();
    expect(notThere('emails')?.command).toBeUndefined();
    expect(notThere('package')?.command).toBeUndefined();
  });

  it('say nothing of a kind that is always there', () => {
    expect(notThere('api')).toBeUndefined();
    expect(notThere('app')).toBeUndefined();
  });
});
