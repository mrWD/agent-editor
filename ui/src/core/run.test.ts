import { describe, expect, it } from 'vitest';
import {
  baseWords,
  canReset,
  databaseWords,
  depsButton,
  depsWords,
  diskWords,
  envOwn,
  envSource,
  givenWords,
  readFrom,
  runTabWords,
  shownServices,
  size,
} from './run';
import type { RunDependencies, RunService, RunState } from './store';

const service = (name: string, more: Partial<RunService> = {}): RunService => ({
  name,
  kind: 'command',
  runs: `npm run ${name}`,
  state: 'stopped',
  address: null,
  note: null,
  termId: null,
  web: true,
  inProfile: true,
  ...more,
});

const run = (services: RunService[], composeFile: string | null = null): RunState => ({
  services,
  composeFile,
  composeProject: 'ae-shop-1a2b',
  dockerReady: true,
  dockerHint: null,
  problem: null,
  profiles: [],
  profile: 'Full stack',
  dependencies: null,
  databases: [],
  trace: { on: false, to: null, notes: [] },
});

const deps = (state: RunDependencies['state'], more: Partial<RunDependencies> = {}): RunDependencies => ({
  command: 'npm ci',
  lockFile: 'package-lock.json',
  state,
  installedAt: null,
  note: null,
  termId: null,
  ...more,
});

describe('a size in plain words', () => {
  it('is said in MB up to a thousand and in GB from there', () => {
    expect(size(18_000_000)).toBe('18 MB');
    expect(size(125_829_120)).toBe('126 MB');
    expect(size(999_400_000)).toBe('999 MB');
    expect(size(999_600_000)).toBe('1.0 GB');
    expect(size(1_700_000_000)).toBe('1.7 GB');
    expect(size(2_576_000_000)).toBe('2.6 GB');
  });

  it('does not round something small down to nothing', () => {
    expect(size(400_000)).toBe('under 1 MB');
    expect(size(0)).toBe('under 1 MB');
  });
});

describe('the rows of the Run tab', () => {
  it('are what the profile starts and whatever else is not at rest', () => {
    const shown = shownServices(
      run([
        service('dev'),
        service('api', { inProfile: false }),
        service('worker', { inProfile: false, state: 'running' }),
        service('mail', { inProfile: false, state: 'failed' }),
      ]),
    );
    expect(shown.map((one) => one.name)).toEqual(['dev', 'worker', 'mail']);
  });

  it('say which files they were read from', () => {
    expect(readFrom(run([service('dev'), service('db', { kind: 'docker' })], 'compose.yaml'))).toBe(
      'compose.yaml and package.json',
    );
    expect(readFrom(run([service('db', { kind: 'docker' })], 'docker-compose.yml'))).toBe('docker-compose.yml');
    expect(readFrom(run([service('dev')]))).toBe('package.json');
  });
});

describe('the label of the Run tab', () => {
  it('says first what did not start, then what runs, and nothing while nothing runs', () => {
    expect(runTabWords({ up: 1, of: 3, failed: 1 })).toEqual({ words: '1 failed', state: 'failed' });
    expect(runTabWords({ up: 2, of: 3, failed: 0 })).toEqual({ words: '2 running', state: 'running' });
    expect(runTabWords({ up: 0, of: 3, failed: 0 })).toBeNull();
    expect(runTabWords(undefined)).toBeNull();
  });
});

describe('the Environment card', () => {
  it('says which file the values come from', () => {
    expect(envSource({ files: ['.env', '.env.example'], values: [], own: 0 })).toBe('.env read from the project.');
    expect(envSource({ files: ['.env.example'], values: [], own: 0 })).toBe(
      '.env.example read from the project: it has no .env.',
    );
    expect(envSource({ files: [], values: [], own: 2 })).toBe('The project has no .env.');
  });

  it('counts what is set for the task alone', () => {
    expect(envOwn({ files: [], values: [], own: 0 })).toBe('Nothing is set for this task only.');
    expect(envOwn({ files: [], values: [], own: 1 })).toBe('1 value is set for this task only.');
    expect(envOwn({ files: [], values: [], own: 3 })).toBe('3 values are set for this task only.');
  });
});

describe('the Dependencies card', () => {
  it('says what will run before it runs', () => {
    expect(depsWords(deps('missing'), null)).toEqual({
      before: 'Not installed in this task yet. Starting runs',
      after: 'first.',
    });
    expect(depsWords(deps('stale'), null).before).toBe(
      'package-lock.json changed after the last install. Starting runs',
    );
    expect(depsWords(deps('installed'), '4 min ago')).toEqual({
      before: 'Installed 4 min ago. Reinstall runs',
      after: 'again.',
    });
    expect(depsWords(deps('failed', { note: 'It stopped with code 1.' }), null)).toEqual({
      before: '',
      after: 'did not finish. It stopped with code 1.',
    });
    expect(depsWords(deps('none'), null).before).toBe(
      'package.json names no packages, so there is nothing to install.',
    );
  });

  it('offers the step that makes sense', () => {
    expect(depsButton(deps('missing'))).toBe('Install');
    expect(depsButton(deps('stale'))).toBe('Install');
    expect(depsButton(deps('failed'))).toBe('Try again');
    expect(depsButton(deps('installed'))).toBe('Reinstall');
    expect(depsButton(deps('installing'))).toBeNull();
    expect(depsButton(deps('none'))).toBeNull();
  });
});

describe('the Database card', () => {
  const own = { name: 'db', image: 'postgres:16', volumes: [{ name: 'ae-shop-1a2b_dbdata', own: true }], seed: true };

  it('names the volume of the task, with its size when Docker gave one', () => {
    expect(databaseWords(own, undefined)).toBe('Its own volume, ae-shop-1a2b_dbdata.');
    expect(databaseWords(own, { 'ae-shop-1a2b_dbdata': 84_200_000 })).toBe(
      'Its own volume, ae-shop-1a2b_dbdata. 84 MB.',
    );
    // A new database holds next to nothing, and that is said as a sentence too.
    expect(databaseWords(own, { 'ae-shop-1a2b_dbdata': 0 })).toBe('Its own volume, ae-shop-1a2b_dbdata. Under 1 MB.');
    const two = { ...own, volumes: [...own.volumes, { name: 'ae-shop-1a2b_wal', own: true }] };
    // One size of two is not the size of both.
    expect(databaseWords(two, { 'ae-shop-1a2b_dbdata': 84_200_000 })).toBe(
      'Its own volumes, ae-shop-1a2b_dbdata and ae-shop-1a2b_wal.',
    );
    expect(canReset(own)).toBe(true);
  });

  it('says so when the data is not the task’s alone, or is in no volume at all', () => {
    const shared = { ...own, volumes: [{ name: 'shop-data', own: false }] };
    expect(databaseWords(shared, undefined)).toContain('names the volume shop-data itself');
    expect(canReset(shared)).toBe(false);
    const none = { ...own, volumes: [] };
    expect(databaseWords(none, undefined)).toContain('gives it no volume');
    expect(canReset(none)).toBe(true);
  });
});

describe('Docker on disk', () => {
  it('is said in the words of the card, and not at all when Docker did not say', () => {
    expect(diskWords({ images: 2_200_000_000, volumes: 900_000_000, tasks: 4 })).toBe(
      'Docker on disk: images 2.2 GB, shared by all tasks. Volumes 900 MB in 4 tasks.',
    );
    expect(diskWords({ images: 2_576_000_000, volumes: 84_200_000, tasks: 1 })).toBe(
      'Docker on disk: images 2.6 GB, shared by all tasks. Volumes 84 MB in 1 task.',
    );
    expect(diskWords({ images: 2_576_000_000, volumes: 0, tasks: 0 })).toBe(
      'Docker on disk: images 2.6 GB, shared by all tasks. No task has a volume.',
    );
    expect(diskWords({ images: null, volumes: 84_200_000, tasks: 2 })).toBe(
      'Docker on disk: volumes 84 MB in 2 tasks.',
    );
    expect(diskWords({ images: null, volumes: 0, tasks: 0 })).toBeNull();
    expect(diskWords(null)).toBeNull();
    expect(diskWords(undefined)).toBeNull();
  });
});

describe('what a service is given', () => {
  const has = { computer: { cpus: 10 }, docker: { cpus: 4, memory: 8_215_977_984 } };
  const given = (more: Partial<NonNullable<RunService['given']>>) => ({
    workers: null,
    workersFrom: null,
    cpus: null,
    memory: null,
    ...more,
  });

  it('says the workers with where the number is from, and the limits of a container', () => {
    const api = service('api', {
      kind: 'docker',
      given: given({ workers: 4, workersFrom: '`--workers`', cpus: 0.5, memory: 536_870_912 }),
    });
    expect(givenWords(api, has)).toBe('4 workers: `--workers` · may use 0.5 processors and 537 MB');
    const one = service('web', { given: given({ workers: 1, workersFrom: 'uvicorn runs one unless told' }) });
    expect(givenWords(one, has)).toBe('1 worker: uvicorn runs one unless told · this computer has 10 processors');
  });

  it('says what a container without a limit of its own shares', () => {
    const worker = service('worker', {
      kind: 'docker',
      given: given({ workers: 2, workersFrom: '`WEB_CONCURRENCY`' }),
    });
    expect(givenWords(worker, has)).toBe(
      '2 workers: `WEB_CONCURRENCY` · no limit of its own: Docker has 4 processors and 8.2 GB for all its containers',
    );
    // Before Docker was asked, and when it does not say, only what the files say is said.
    expect(givenWords(worker, undefined)).toBe('2 workers: `WEB_CONCURRENCY`');
    expect(givenWords(worker, { computer: { cpus: 10 }, docker: null })).toBe('2 workers: `WEB_CONCURRENCY`');
  });

  it('says nothing of a service nothing is known of', () => {
    expect(givenWords(service('dev'), has)).toBeNull();
    expect(givenWords(service('db', { kind: 'docker', given: null }), has)).toBeNull();
  });
});

describe('the base of a service, run by the editor', () => {
  const base = { name: 'api', branch: 'main', commit: '9a2608e', note: null, termId: 4 };

  it('is said with its commit and where it answers', () => {
    expect(baseWords({ ...base, state: 'running', address: 'localhost:8001' })).toBe(
      'The base of api, main at 9a2608e, runs at localhost:8001. The API view compares the task with it.',
    );
    expect(baseWords({ ...base, state: 'starting', address: 'localhost:8001' })).toBe(
      'The base of api, main at 9a2608e, is starting at localhost:8001.',
    );
  });

  it('says why it did not start', () => {
    const failed = { ...base, state: 'failed' as const, address: null, note: 'It stopped with code 1.' };
    expect(baseWords(failed)).toBe('The base of api, main at 9a2608e, did not start. It stopped with code 1.');
  });
});
