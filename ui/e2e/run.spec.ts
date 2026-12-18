import { createServer, type Server } from 'node:net';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, unique, type App } from './support/fixtures';

/** Takes a port on every address of this machine, so the core must see it as taken. */
async function holdPort(): Promise<{ port: number; server: Server }> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve));
  const address = server.address();
  return { port: typeof address === 'object' && address ? address.port : 0, server };
}

async function openRun(app: App) {
  await app.openBottom('Run');
  await expect(app.services).toBeVisible();
}

/**
 * Looks for a text in what the picked service prints, at the right of the list. A terminal draws
 * nothing while it is out of sight: it is brought into view first.
 */
async function expectInLog(app: App, expected: string) {
  const log = app.bottom.locator('.run-log .xterm-rows');
  await log.scrollIntoViewIfNeeded();
  await expect(log).toContainText(expected);
}

/**
 * How many services are up, as the head of the tab says it: "1 of 2 running". The label of the
 * tab says how many run, and nothing when nothing does.
 */
async function expectUp(app: App, count: string) {
  await expect(app.bottom.getByText(/^\d+ of \d+ running$/)).toHaveText(`${count} running`);
  const up = count.split(' ')[0];
  await expect(app.bottom.getByRole('button', { name: /^Run( |$)/ })).toHaveText(
    up === '0' ? 'Run' : `Run ${up} running`,
  );
}

/** The line of the `docker` stand-in's log for one compose project. */
const composeCalls = (app: App, composeProject: string) =>
  app.core.calls('docker').filter((call) => call.includes(`-p ${composeProject} `));

test.describe('Running the project of a task', () => {
  test('O-01 O-02 O-03 the dev script is read from package.json, started, found at its address and stopped', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await openRun(app);

    // What can run: the dev script and the service of the compose file.
    await expectUp(app, '0 of 2');
    await expect(app.bottom).toContainText('Read from compose.yaml and package.json.');
    const dev = app.service('dev');
    const db = app.service('db');
    await expect(dev).toContainText('npm run dev');
    await expect(dev).toContainText('stopped');
    await expect(db).toContainText('Docker');
    await expect(db).toContainText('postgres:16');
    // A command at rest prints nothing: its name, which picks what is shown at the right, cannot be pressed.
    await expect(dev.getByRole('button', { name: 'dev', exact: true })).toBeDisabled();

    await dev.getByRole('button', { name: 'Start' }).click();
    const address = dev.getByRole('link', { name: 'localhost:4567' });
    await expect(address).toHaveAttribute('href', 'http://localhost:4567');
    await expectUp(app, '1 of 2');
    await expect(db).toContainText('stopped');

    // What it prints is shown at the right by itself; its name is the one pressed.
    await expect(app.bottom.getByText('Output of dev')).toBeVisible();
    await dev.getByRole('button', { name: 'dev', exact: true }).click();
    await expect(dev.getByRole('button', { name: 'dev', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(app.bottom.getByText('Output of dev')).toBeVisible();
    await expectInLog(app, 'Local: http://localhost:4567/');
    await app.bottom.getByRole('button', { name: 'Close' }).click();
    await expect(app.bottom.getByText('Output of dev')).toBeHidden();

    // Stopped on purpose is "stopped", not "did not start".
    await dev.getByRole('button', { name: 'Stop' }).click();
    await expect(address).toBeHidden();
    await expect(dev).toContainText('stopped');
    await expect(dev).not.toContainText('did not start');
    await expect(dev.getByRole('button', { name: 'Start' })).toBeVisible();
    await expectUp(app, '0 of 2');
  });

  test('O-04 a command that ends by itself with an error "did not start", and can be handed to the agent', async ({
    app,
    project,
  }) => {
    const shop = await project({ devScript: 'echo "cannot find the config"; exit 7' });
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await openRun(app);
    const dev = app.service('dev');
    await dev.getByRole('button', { name: 'Start' }).click();
    await expect(dev).toContainText('It stopped with code 7. The log says why.');
    // A failed row stands out as the design has it: tinted, with the way to the agent as the one loud button.
    await expect(dev).toHaveCSS('background-color', 'rgba(255, 122, 122, 0.08)');
    await expect(dev.getByRole('img', { name: 'Failed' })).toHaveCSS('background-color', 'rgb(255, 138, 138)');
    await expect(dev.getByRole('button', { name: 'Send to Practice agent' })).toHaveCSS(
      'background-color',
      'rgb(245, 181, 68)',
    );

    await dev.getByRole('button', { name: 'Send to Practice agent' }).click();
    await expect(app.conversation.locator('.quote')).toContainText('service dev line 1');
    await expect(app.messageBox).toBeFocused();
  });

  test('O-05 O-07 O-08 Docker services run in a compose project of the task; logs are shown; "Stop all" takes them down', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await openRun(app);
    const composeProject = `ae-${shop.name}-${taskId.slice(0, 4)}`;
    await expect(app.bottom).toContainText(
      `Read from compose.yaml and package.json. This task has its own ports and its own compose project, ${composeProject}.`,
    );

    await app.bottom.getByRole('button', { name: 'Start all' }).click();
    const db = app.service('db');
    const dev = app.service('dev');
    // A database's address is said, not linked: it is not a page to open.
    await expect(db.getByText(/^localhost:\d+$/)).toBeVisible();
    await expect(db.getByRole('link')).toHaveCount(0);
    await expect(dev.getByRole('link', { name: 'localhost:4567' })).toBeVisible();
    await expectUp(app, '2 of 2');
    // The stand-in for Docker was what got called, with the task's own project name and compose file.
    const taskFile = path.join(app.core.dataDir, 'run', taskId, 'compose.json');
    expect(composeCalls(app, composeProject)).toContain(
      `compose -p ${composeProject} -f ${taskFile} up -d --remove-orphans`,
    );

    await db.getByRole('button', { name: 'db', exact: true }).click();
    await expect(app.bottom.getByText('Output of db')).toBeVisible();
    await expectInLog(app, 'database system is ready to accept connections');

    await app.bottom.getByRole('button', { name: 'Stop all' }).click();
    await expectUp(app, '0 of 2');
    await expect(db).toContainText('stopped');
    await expect(dev).toContainText('stopped');
    await expect(app.bottom.getByRole('button', { name: 'Stop all' })).toBeDisabled();
    expect(composeCalls(app, composeProject)).toContain(`compose -p ${composeProject} -f ${taskFile} down`);
  });

  test('O-06 a port that is taken is moved to a free one, and the task says so', async ({ app, project }) => {
    const held = await holdPort();
    try {
      const shop = await project({ dbPort: held.port });
      await app.openHome();
      await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
      await openRun(app);
      const db = app.service('db');
      await db.getByRole('button', { name: 'Start' }).click();

      const address = db.getByText(/^localhost:\d+$/);
      await expect(address).toBeVisible();
      const given = Number((await address.textContent())!.split(':')[1]);
      expect(given).toBeGreaterThan(held.port);
      await expect(db).toContainText(`Port ${held.port} was taken, so this task uses ${given}.`);
      // Only the service that was asked for is started.
      await expect(app.service('dev')).toContainText('stopped');

      await db.getByRole('button', { name: 'Stop' }).click();
      await expect(db).toContainText('stopped');
      await expect(db).not.toContainText('was taken');
    } finally {
      held.server.close();
    }
  });

  test('O-11 O-12 a container that stops after its start "did not start" with its code; archiving removes the containers', async ({
    app,
    project,
  }) => {
    const shop = await project({ worker: true });
    const title = unique('Describe the limiter');
    await app.openHome();
    const taskId = await app.createTask({ text: title, folder: shop.dir });
    await openRun(app);
    const composeProject = `ae-${shop.name}-${taskId.slice(0, 4)}`;
    const worker = app.service('worker');
    await expect(worker).toContainText('built from a Dockerfile');

    await app.bottom.getByRole('button', { name: 'Start all' }).click();
    await expect(app.service('db').getByText(/^localhost:\d+$/)).toBeVisible();
    await expect(worker).toContainText('It stopped with code 3. The log says why.');
    await worker.getByRole('button', { name: 'Send to Practice agent' }).click();
    await expect(app.conversation.locator('.quote')).toContainText('service worker line 1');

    // Archiving the task takes its containers and volumes with it.
    await app.goHome();
    await app.stageRow('Your turn', title).getByRole('button', { name: 'Archive' }).click();
    await expect(app.page.getByRole('main').getByRole('link', { name: title })).toHaveCount(0);
    await expect
      .poll(() => composeCalls(app, composeProject).filter((call) => call.endsWith('down --volumes --remove-orphans')))
      .toHaveLength(1);
  });

  test('a project with nothing to run says so', async ({ app, project }) => {
    const shop = await project({ git: false });
    writeFileSync(path.join(shop.dir, 'package.json'), '{ "name": "shop", "scripts": { "build": "true" } }\n');
    rmSync(path.join(shop.dir, 'compose.yaml'));
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await app.openBottom('Run');
    await expect(app.bottom).toContainText(
      'Nothing to run was found: no dev script in package.json and no compose file.',
    );
    await expect(app.bottom.getByRole('button', { name: 'Start all' })).toHaveCount(0);
  });

  test('RB-04 "Trace requests" is off until asked; on, a Python service is started with the instrumentation and told where to send its traces', async ({
    app,
    project,
  }) => {
    const shop = await project();
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(app.taskId());
    // A service of the project's own Python environment. It writes down how it was started.
    mkdirSync(path.join(folder, '.venv/bin'), { recursive: true });
    const program = (name: string, text: string) => {
      writeFileSync(path.join(folder, '.venv/bin', name), `#!/bin/sh\n${text}\nsleep 60\n`);
      chmodSync(path.join(folder, '.venv/bin', name), 0o755);
    };
    program('uvicorn', 'echo "plain $*" >> started.log; env | grep -c "^OTEL_" >> started.log');
    writeFileSync(path.join(folder, 'Procfile'), 'api: .venv/bin/uvicorn main:app\n');
    const log = path.join(folder, 'started.log');
    const started = () => (existsSync(log) ? readFileSync(log, 'utf8') : '');
    await openRun(app);
    const api = app.service('api');
    await expect(api).toContainText('.venv/bin/uvicorn main:app');

    // Off: the service starts exactly as the project says, with nothing added to its environment.
    const trace = app.bottom.getByLabel('Trace requests');
    await expect(trace).not.toBeChecked();
    await expect(app.bottom.getByTitle(/^Off: everything starts exactly as the project says\./)).toBeVisible();
    await api.getByRole('button', { name: 'Start' }).click();
    await expect.poll(started).toBe('plain main:app\n0\n');

    // On, without the wrapper in the environment: that is said, with what to install.
    await trace.check();
    await expect(app.bottom).toContainText('What is started from now on sends its traces to the editor');
    await expect(app.bottom).toContainText('Restart what is running to take it up.');
    const notes = app.bottom.getByRole('list', { name: 'What starts without the instrumentation' });
    await expect(notes).toContainText('opentelemetry-instrument is not in .venv/bin');

    // With the wrapper there, a restart puts it before the command and gives the address of the editor.
    program(
      'opentelemetry-instrument',
      'echo "traced $*" >> started.log; env | grep "^OTEL_EXPORTER_OTLP_ENDPOINT" >> started.log',
    );
    rmSync(log);
    await api.getByRole('button', { name: 'Restart' }).click();
    await expect
      .poll(started)
      .toBe(`traced .venv/bin/uvicorn main:app\nOTEL_EXPORTER_OTLP_ENDPOINT=${app.core.url}/otlp/${app.taskId()}\n`);
    await expect(notes).toHaveCount(0);

    // Off again: the next start is the project's own.
    await trace.uncheck();
    rmSync(log);
    await api.getByRole('button', { name: 'Restart' }).click();
    await expect.poll(started).toBe('plain main:app\n0\n');
    await api.getByRole('button', { name: 'Stop' }).click();
  });

  test('a service says how many workers answer for it and what it may use', async ({ app, project }) => {
    const shop = await project();
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(app.taskId());
    // A server of this computer that reloads, and two containers: one limited, one not.
    writeFileSync(path.join(folder, 'Procfile'), 'api: uvicorn main:app --reload --workers 4\n');
    const file = path.join(folder, 'compose.yaml');
    const compose = JSON.parse(readFileSync(file, 'utf8'));
    compose.services.web = { build: { context: '.' }, command: ['gunicorn', 'shop.wsgi', '--workers', '4'] };
    compose.services.cache = {
      image: 'redis:7',
      deploy: { resources: { limits: { cpus: '0.50', memory: '268435456' } } },
    };
    writeFileSync(file, JSON.stringify(compose, null, 2) + '\n');
    await openRun(app);

    // Read from the command: with `--reload` the four workers it names are not started.
    await expect(app.service('api').locator('.run-given')).toContainText('1 worker: `--reload` runs one process');
    // A limit of its own, as the compose file gives it.
    await expect(app.service('cache').locator('.run-given')).toHaveText('may use 0.5 processors and 268 MB');
    // No limit of its own: what Docker has is what it shares.
    await expect(app.service('web').locator('.run-given')).toHaveText(
      '4 workers: `--workers` · no limit of its own: Docker has 4 processors and 8.2 GB for all its containers',
    );
    // A database whose image starts it says nothing here: its command is not in the files.
    await expect(app.service('db').locator('.run-given')).toHaveCount(0);
  });
  test('the base of a service is started by the editor at the commit the task began from, on a port of its own', async ({
    app,
    project,
  }) => {
    const shop = await project();
    // A service that says who it is and where it listens, by the port it is given. The base has it as "the base".
    const web = (who: string) =>
      `web: echo "${who} on $PORT"; printf 'Local: http://localhost:%s/\\n' "$PORT"; exec sleep 60\n`;
    shop.write('Procfile', web('the base'));
    shop.git(['add', '.']);
    shop.git(['commit', '-q', '-m', 'A service']);
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    const folder = await app.folderOf(app.taskId());
    writeFileSync(path.join(folder, 'Procfile'), web('the task'));
    await openRun(app);

    // Two commands here, so which one's base is picked; nothing runs until it is asked for.
    const base = app.bottom.getByRole('group', { name: 'The base of a service' });
    await expect(base).toContainText('the editor runs the same service at the commit this task’s branch began at');
    await base.getByLabel('The service to run the base of').selectOption('web');
    await base.getByRole('button', { name: 'Start the base of web' }).click();
    await expect(base).toContainText(
      /The base of web, main at [0-9a-f]{7}, runs at localhost:\d+\. The API view compares the task with it\./,
    );
    // It is the base's code that runs, and the task's own service is still at rest.
    await base.getByRole('button', { name: 'Logs of the base' }).click();
    await expect(app.bottom.getByText('Output of the base of web')).toBeVisible();
    await expectInLog(app, 'the base on ');
    await expect(app.service('web')).toContainText('stopped');

    // The API view compares with it without being told where it is.
    const said = (await base.textContent()) ?? '';
    const address = /runs at (localhost:\d+)/.exec(said)![1]!;
    const api = await app.core.request<{ compareWith: string | null }>('api.get', { taskId: app.taskId() });
    expect(api.compareWith).toBe(address);

    await base.getByRole('button', { name: 'Stop the base' }).click();
    await expect(base.getByRole('button', { name: 'Start the base of web' })).toBeVisible();
    const after = await app.core.request<{ compareWith: string | null }>('api.get', { taskId: app.taskId() });
    expect(after.compareWith).toBeNull();
  });
});

test.describe('Docker that is not running', () => {
  // The stand-in's engine is switched off for the whole core, so this test gets a core of its own.
  test.use({ freshCore: true });

  test('O-10 when Docker is not running the tab says so and refuses to start the services', async ({
    app,
    project,
  }) => {
    writeFileSync(path.join(app.core.toolsDir, 'state', 'docker', 'engine-down'), '');
    const shop = await project();
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
    await openRun(app);
    await expect(app.bottom).toContainText(
      'Docker is installed but not running. Start Docker Desktop, then try again.',
    );

    await app.service('db').getByRole('button', { name: 'Start' }).click();
    await expect(app.bottom.getByRole('alert')).toContainText('Docker is installed but not running.');
    await expect(app.service('db')).toContainText('stopped');
    // The dev script needs no Docker and still starts.
    await app.service('dev').getByRole('button', { name: 'Start' }).click();
    await expect(app.service('dev').getByRole('link', { name: 'localhost:4567' })).toBeVisible();
    expect(app.core.calls('docker').filter((call) => call.includes(' up -d'))).toEqual([]);
  });
});

test.describe('Leaving a task', () => {
  test('Home shows after the Run tab was open in a task', async ({ app, project }) => {
    const shop = await project();
    const title = unique('Describe the limiter');
    await app.openHome();
    await app.createTask({ text: title, folder: shop.dir });
    await openRun(app);
    await expect(app.service('dev')).toBeVisible();

    await app.page.getByRole('link', { name: /^Home/ }).click();
    await expect(app.page.getByRole('textbox', { name: 'New task' })).toBeVisible();
    await expect(app.conversation).toHaveCount(0);
    await expect(app.stageRow('Your turn', title)).toBeVisible();
    // And the same from the task opened anew, to another section.
    await app.stageRow('Your turn', title).getByRole('link', { name: title }).click();
    await openRun(app);
    await expect(app.service('dev')).toBeVisible();
    await app.page.getByRole('link', { name: 'Issues', exact: true }).click();
    await expect(app.page.getByRole('heading', { level: 1, name: 'Issues' })).toBeVisible();
    await expect(app.conversation).toHaveCount(0);
  });
});
