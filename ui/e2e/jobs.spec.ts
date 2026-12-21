import { expect, test, unique, writeIn, type App, type Project } from './support/fixtures';

const TASKS = [
  'from celery import shared_task',
  '',
  '',
  '@shared_task',
  'def send_receipt(order_id, copy_to=None):',
  '    ...',
  '',
].join('\n');

/** A shop with two tasks of Celery in its files and a worker among its services. */
function withTasks(shop: Project) {
  shop.write('shop/__init__.py', '');
  shop.write('shop/celery.py', "from celery import Celery\n\napp = Celery('shop')\n");
  shop.write('shop/tasks.py', TASKS);
  shop.write('shop/mail.py', 'from celery import shared_task\n\n\n@shared_task\ndef digest():\n    ...\n');
  shop.git(['add', '.']);
  shop.git(['commit', '-q', '-m', 'Tasks']);
}

/** A task with the Jobs of the Preview on show. The task has written one job more into a file of two. */
async function openJobs(app: App, shop: Project) {
  await app.openHome();
  const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
  writeIn(await app.folderOf(taskId), 'shop/tasks.py', `${TASKS}\n\n@shared_task\ndef refund(order_id):\n    ...\n`);
  await app.showView('Preview');
  const view = app.page.getByRole('region', { name: 'Preview', exact: true });
  await view
    .getByRole('group', { name: 'What to preview on' })
    .getByRole('button', { name: 'Jobs', exact: true })
    .click();
  return view;
}

test.describe('The background jobs of a task', () => {
  test('JB-01 JB-02 the jobs of the project are listed, the ones the task touched first, and one is started with its arguments', async ({
    app,
    project,
  }) => {
    const shop = await project({ worker: true, scripts: { 'job:prices': 'echo prices done' } });
    withTasks(shop);
    const view = await openJobs(app, shop);
    const list = view.getByRole('navigation', { name: 'The jobs of the project' });
    // By kind, each with what it takes, how its last run went and a button of its own.
    await expect(list.getByRole('heading', { level: 2 })).toHaveText(['Celery tasks 3', 'Package scripts 1']);
    await expect(list.getByRole('list', { name: 'Celery tasks' }).getByRole('listitem')).toHaveText([
      /^shop\.tasks\.refund\s*changed\s*\(order_id\)\s*Not run yet\s*Run$/,
      /^shop\.tasks\.send_receipt\s*changed\s*\(order_id, copy_to=None\)\s*Not run yet\s*Run$/,
      /^shop\.mail\.digest\s*\(\)\s*Not run yet\s*Run$/,
    ]);
    await expect(list.getByRole('list', { name: 'Package scripts' }).getByRole('listitem')).toHaveText([
      /^job:prices\s*package\.json\s*Not run yet\s*Run$/,
    ]);

    // The first is on show at once. Another shows where it is written and what it takes.
    const job = view.getByRole('region', { name: 'Job', exact: true });
    await expect(job.getByRole('heading')).toContainText('shop.tasks.refund');
    await list.getByRole('button', { name: /^shop\.tasks\.send_receipt/ }).click();
    await expect(job.getByRole('heading')).toContainText('shop.tasks.send_receipt');
    await expect(job).toContainText('shop/tasks.py:5');
    await expect(job.locator('.jobs-takes code')).toHaveText(['order_id', 'copy_to=None']);
    await expect(job.getByLabel('Arguments, a JSON list')).toHaveAttribute('placeholder', '[order_id]');
    // A queued job is done by a worker, and the view says whether one is there.
    await expect(job).toContainText('The worker is not running. Start it in Run, or the job waits on the queue.');

    // What is not JSON is not sent.
    await job.getByLabel('Arguments, a JSON list').fill('[42');
    await expect(job.getByRole('button', { name: 'Run through the queue' })).toBeDisabled();
    await expect(job).toContainText('The arguments are not JSON yet.');
    await job.getByLabel('Arguments, a JSON list').fill('[42]');
    await job.getByLabel('Named arguments, a JSON object').fill('{"copy_to": "a@b.c"}');

    // The project says how its jobs of this kind are started: here, a line that only says what it was given.
    await job.getByRole('button', { name: 'How it is started' }).click();
    const setup = job.getByRole('form', { name: 'How jobs of this kind are started' });
    await expect(setup.getByLabel('The command line of every celery task')).toHaveAttribute(
      'placeholder',
      /^id=\$\(celery -A shop\.celery:app call \{name\} --args \{args\} --kwargs \{kwargs\}\)/,
    );
    await setup
      .getByLabel('The command line of every celery task')
      .fill('echo called {name} with {args} and {kwargs}; exit 3');
    await setup.getByRole('button', { name: 'Save' }).click();
    await expect(setup).toHaveCount(0);

    await job.getByRole('button', { name: 'Run through the queue' }).click();
    const run = job.getByRole('region', { name: 'The run' });
    await expect(run.locator('.tag')).toHaveText('Ended with code 3');
    await expect(run).toContainText(/exit 3\s*\S+ to \S+/);
    // Its row says so too.
    await expect(list.getByRole('listitem').filter({ hasText: /^shop\.tasks\.send_receipt/ })).toContainText(
      /Ended with code 3 · \d/,
    );
    await expect(run).toContainText(
      `$ echo called shop.tasks.send_receipt with '[42]' and '{"copy_to":"a@b.c"}'; exit 3`,
    );
    await expect(run.getByLabel('What the job printed')).toContainText(
      'called shop.tasks.send_receipt with [42] and {"copy_to":"a@b.c"}',
    );

    // A run that went wrong goes to the agent with what was started and what it printed.
    await run.getByRole('button', { name: 'Show it to the agent' }).click();
    const card = app.conversation.getByRole('region', { name: 'From the preview: shop.tasks.send_receipt failed' });
    await expect(card).toContainText('Celery task shop.tasks.send_receipt (shop/tasks.py:5)');
    await expect(card).toContainText('It ended with code 3.');

    // Left and come back to, the view opens on the same job with its last run.
    await app.showView('Code');
    await app.showView('Preview');
    await expect(job.getByRole('heading')).toContainText('shop.tasks.send_receipt');
    await expect(job.getByLabel('Arguments, a JSON list')).toHaveValue('[42]');
    await expect(run.locator('.tag')).toHaveText('Ended with code 3');
  });

  test('JB-05 a job of a queue is run here, past its queue, by a line of its own, and the run says so', async ({
    app,
    project,
  }) => {
    const shop = await project({ worker: true });
    withTasks(shop);
    const view = await openJobs(app, shop);
    await view
      .getByRole('navigation', { name: 'The jobs of the project' })
      .getByRole('button', { name: /^shop\.tasks\.send_receipt/ })
      .click();
    const job = view.getByRole('region', { name: 'Job', exact: true });
    await job.getByLabel('Arguments, a JSON list').fill('[42]');
    // What running it here means is said beside the button, before anything runs.
    await expect(job).toContainText('Run here calls the job itself in this terminal, past its queue');
    await expect(job).toContainText('What the queue would do for it, such as retries and delays, does not happen.');

    // The line that runs one here is the function itself, called by Python; the project can name its own.
    await job.getByRole('button', { name: 'How it is started' }).click();
    const setup = job.getByRole('form', { name: 'How jobs of this kind are started' });
    const here = setup.getByLabel('The command line that runs one here, past the queue');
    await expect(here).toHaveAttribute(
      'placeholder',
      /from \{module\} import \{function\} as job; print\(job\.apply\(args=/,
    );
    await here.fill('echo "done here: {name} $AE_ARGS"');
    await setup.getByRole('button', { name: 'Save' }).click();
    await expect(setup).toHaveCount(0);

    await job.getByRole('button', { name: 'Run here, past the queue' }).click();
    const run = job.getByRole('region', { name: 'The run' });
    await expect(run.locator('.tag')).toHaveText(['Ended well', 'run here, past the queue']);
    await expect(run).toContainText('$ echo "done here: shop.tasks.send_receipt $AE_ARGS"');
    await expect(run.getByLabel('What the job printed')).toHaveText('done here: shop.tasks.send_receipt [42]');
    // The line for the queue is still the queue's: naming one for here did not touch it.
    await job.getByRole('button', { name: 'How it is started' }).click();
    await expect(setup.getByLabel('The command line of every celery task')).toHaveValue('');
    await expect(here).toHaveValue('echo "done here: {name} $AE_ARGS"');
    await setup.getByRole('button', { name: 'Cancel' }).click();

    // It goes to the agent saying that it was run past the queue.
    await run.getByRole('button', { name: 'Show it to the agent' }).click();
    const card = app.conversation.getByRole('region', { name: 'From the preview: shop.tasks.send_receipt ran' });
    await expect(card).toContainText('Run here, past its queue: the job itself was called, with no worker.');
    await expect(card).toContainText('done here: shop.tasks.send_receipt [42]');
  });

  test('JB-03 a script that is a job takes the rest of its command line, and a run that goes on can be stopped', async ({
    app,
    project,
  }) => {
    const shop = await project({
      scripts: { 'job:prices': 'echo prices done', 'cron:slow': 'echo started && sleep 30' },
    });
    withTasks(shop);
    const view = await openJobs(app, shop);
    const list = view.getByRole('navigation', { name: 'The jobs of the project' });
    await expect(list.getByRole('list', { name: 'Package scripts' }).getByRole('listitem')).toHaveText([
      /^cron:slow\s*package\.json\s*Not run yet\s*Run$/,
      /^job:prices\s*package\.json\s*Not run yet\s*Run$/,
    ]);
    const job = view.getByRole('region', { name: 'Job', exact: true });
    const run = job.getByRole('region', { name: 'The run' });

    await list.getByRole('button', { name: /^job:prices/ }).click();
    // A command is not put on a queue: no worker is spoken of, and what is typed goes on its command line.
    await expect(job).not.toContainText('worker');
    await job.getByLabel('The rest of the command line').fill('--fast');
    await job.getByLabel('The rest of the command line').press('Enter');
    await expect(run.locator('.tag')).toHaveText('Ended well', { timeout: 30_000 });
    await expect(run).toContainText('run job:prices -- --fast');
    await expect(run.getByLabel('What the job printed')).toContainText('prices done --fast');

    await list.getByRole('button', { name: /^cron:slow/ }).click();
    await expect(run).toHaveCount(0);
    await job.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(run.locator('.tag')).toHaveText('Running');
    await expect(run.getByLabel('What the job printed')).toContainText('started', { timeout: 30_000 });
    await job.getByRole('button', { name: 'Stop', exact: true }).click();
    await expect(job.getByRole('button', { name: 'Run', exact: true })).toBeEnabled();
    // What it had printed until then stays on show.
    await expect(run.locator('.tag')).toHaveText('Stopped');
    await expect(run.getByLabel('What the job printed')).toContainText('started');
  });

  test('JB-06 every job of the list has a Run of its own: it runs again as it ran last, and asks for what it takes first', async ({
    app,
    project,
  }) => {
    const shop = await project({ worker: true, scripts: { 'job:prices': 'echo prices done' } });
    withTasks(shop);
    const view = await openJobs(app, shop);
    const list = view.getByRole('navigation', { name: 'The jobs of the project' });
    const job = view.getByRole('region', { name: 'Job', exact: true });
    const run = job.getByRole('region', { name: 'The run' });
    const row = (name: RegExp) => list.getByRole('listitem').filter({ hasText: name });

    // A script takes nothing: its Run runs it at once, and shows it.
    await row(/^job:prices/)
      .getByRole('button', { name: 'Run job:prices' })
      .click();
    await expect(job.getByRole('heading')).toContainText('job:prices');
    await expect(run.locator('.tag')).toHaveText('Ended well', { timeout: 30_000 });
    await expect(run.getByLabel('What the job printed')).toContainText('prices done');
    await expect(row(/^job:prices/)).toContainText(/Ended well · \d/);

    // A task that takes an order it was never given is not run blind: its form is shown and asks.
    const receipt = row(/^shop\.tasks\.send_receipt/);
    await expect(receipt.getByRole('button', { name: 'Run shop.tasks.send_receipt' })).toHaveAttribute(
      'title',
      'It takes arguments: its form opens to fill them in',
    );
    await receipt.getByRole('button', { name: 'Run shop.tasks.send_receipt' }).click();
    await expect(job.getByRole('heading')).toContainText('shop.tasks.send_receipt');
    await expect(job.getByRole('status')).toHaveText('It takes [order_id]: fill them in, then run it.');
    await expect(job.getByLabel('Arguments, a JSON list')).toBeFocused();
    await expect(run).toHaveCount(0);

    // Given what it takes and run here, past the queue, by a line of the project's own...
    await job.getByRole('button', { name: 'How it is started' }).click();
    const setup = job.getByRole('form', { name: 'How jobs of this kind are started' });
    // It counts its runs in a file, so that a run made again is told from the one before.
    await setup
      .getByLabel('The command line that runs one here, past the queue')
      .fill('echo x >> runs.txt; echo "here: $AE_ARGS, run $(wc -l < runs.txt)"');
    await setup.getByRole('button', { name: 'Save' }).click();
    await job.getByLabel('Arguments, a JSON list').fill('[7]');
    await job.getByRole('button', { name: 'Run here, past the queue' }).click();
    await expect(run.getByLabel('What the job printed')).toHaveText(/^here: \[7\], run\s+1$/);

    // ...its Run in the list runs it the same way again, with the same arguments, whatever the form holds now.
    await job.getByLabel('Arguments, a JSON list').fill('[8]');
    await list.getByRole('button', { name: /^shop\.mail\.digest/ }).click();
    const again = receipt.getByRole('button', { name: 'Run shop.tasks.send_receipt' });
    await expect(again).toHaveAttribute('title', 'Runs it again as last time: [7], here, past the queue');
    await again.click();
    await expect(job.getByRole('heading')).toContainText('shop.tasks.send_receipt');
    await expect(run.getByLabel('What the job printed')).toHaveText(/^here: \[7\], run\s+2$/);
    await expect(run.locator('.tag')).toHaveText(['Ended well', 'run here, past the queue']);
    await expect(job.getByLabel('Arguments, a JSON list')).toHaveValue('[8]');

    // The queue says what a job sent to it needs, and starts the worker in Run.
    const queue = list.getByRole('region', { name: 'The queue' });
    await expect(queue).toContainText(/worker\s*not running/);
    await expect(queue).toContainText('A job sent to the queue waits for the worker.');
    await queue.getByRole('button', { name: 'Start worker' }).click();
    await expect
      .poll(() => app.core.calls('docker').some((call) => call.includes(' up ') && call.includes('worker')))
      .toBe(true);
  });

  test('JB-07 the console of a run says how long it took, counts its warnings and errors, and the job opens in the editor', async ({
    app,
    project,
  }) => {
    const shop = await project({ scripts: { 'job:prices': 'sh prices.sh' } });
    shop.write(
      'prices.sh',
      "printf '10:00:01  INFO  start\\n10:00:02  WARNING  3 prices are old\\n10:00:03  ERROR  1 price is gone\\ndone\\n'\n",
    );
    withTasks(shop);
    const view = await openJobs(app, shop);
    const list = view.getByRole('navigation', { name: 'The jobs of the project' });
    const job = view.getByRole('region', { name: 'Job', exact: true });
    const run = job.getByRole('region', { name: 'The run' });
    await list.getByRole('button', { name: 'Run job:prices' }).click();
    await expect(run.locator('.tag')).toHaveText('Ended well', { timeout: 30_000 });
    await expect(run).toContainText(/Ended well\s*in \d/);
    await expect(run).toContainText('1 warning');
    await expect(run).toContainText('1 error');
    const printed = run.getByLabel('What the job printed');
    await expect(printed.locator('[data-mark="warn"]')).toHaveText('10:00:02  WARNING  3 prices are old');
    await expect(printed.locator('[data-mark="bad"]')).toHaveText('10:00:03  ERROR  1 price is gone');
    await expect(run).toContainText(/exit 0\s*\S+ to \S+\s*\d+ lines/);

    // Left and come back to, every row still says how its last run went: the core is asked for all of them.
    await app.showView('Code');
    await app.showView('Preview');
    await expect(list.getByRole('listitem').filter({ hasText: /^job:prices/ })).toContainText(/Ended well · \d/);

    // Where a job is written is one press away.
    await list.getByRole('button', { name: /^shop\.tasks\.send_receipt/ }).click();
    await job.getByRole('button', { name: 'Open in the editor' }).click();
    await expect(app.tab('tasks.py')).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByText('Line 5, column 1')).toBeVisible();
  });

  test('JB-08 the last run through the queue and the last run here are both kept, a switch apart, after a reload too, and one runs at a time', async ({
    app,
    project,
  }) => {
    const shop = await project({ worker: true });
    withTasks(shop);
    const view = await openJobs(app, shop);
    const list = view.getByRole('navigation', { name: 'The jobs of the project' });
    const job = view.getByRole('region', { name: 'Job', exact: true });
    const run = job.getByRole('region', { name: 'The run' });
    const runs = run.getByRole('group', { name: 'Runs of this job' });
    const printed = run.getByLabel('What the job printed');
    const receipt = () => list.getByRole('button', { name: /^shop\.tasks\.send_receipt/ });
    await receipt().click();

    // Each way has a line of the project's own: the one through the queue fails, the one here does not.
    await job.getByRole('button', { name: 'How it is started' }).click();
    const setup = job.getByRole('form', { name: 'How jobs of this kind are started' });
    await setup.getByLabel('The command line of every celery task').fill('echo "through the queue: $AE_ARGS"; exit 3');
    await setup.getByLabel('The command line that runs one here, past the queue').fill('echo "done here: $AE_ARGS"');
    await setup.getByRole('button', { name: 'Save' }).click();
    await expect(setup).toHaveCount(0);
    await job.getByLabel('Arguments, a JSON list').fill('[42]');

    await job.getByRole('button', { name: 'Run through the queue' }).click();
    await expect(run.locator('.tag')).toHaveText('Ended with code 3');
    // One run: there is nothing to switch between yet.
    await expect(runs).toHaveCount(0);

    // Run here: it is on show, and the run through the queue is kept beside it, the newest first.
    await job.getByRole('button', { name: 'Run here, past the queue' }).click();
    await expect(run.locator('.tag')).toHaveText(['Ended well', 'run here, past the queue']);
    await expect(printed).toHaveText('done here: [42]');
    const here = runs.getByRole('button', { name: /^\d\d:\d\d here, ended well$/ });
    const queue = runs.getByRole('button', { name: /^\d\d:\d\d queue, ended with code 3$/ });
    await expect(runs.getByRole('button')).toHaveText([/^\d\d:\d\d here/, /^\d\d:\d\d queue/]);
    await expect(here).toHaveAttribute('aria-pressed', 'true');
    await expect(queue).toHaveAttribute('aria-pressed', 'false');
    await expect(queue).toHaveAttribute('title', /^Run through the queue, started \S+: ended with code 3 in \d/);
    // The row says how the newest went.
    await expect(list.getByRole('listitem').filter({ hasText: /^shop\.tasks\.send_receipt/ })).toContainText(
      /Ended well · \d/,
    );

    // The other is one press away, with its own line, what it printed and its code.
    await queue.click();
    await expect(queue).toHaveAttribute('aria-pressed', 'true');
    await expect(run.locator('.tag')).toHaveText('Ended with code 3');
    await expect(run).toContainText('$ echo "through the queue: $AE_ARGS"; exit 3');
    await expect(printed).toHaveText('through the queue: [42]');
    await expect(run).toContainText(/exit 3\s*\S+ to \S+/);
    // And it goes to the agent as it is: through the queue, failed.
    await run.getByRole('button', { name: 'Show it to the agent' }).click();
    const card = app.conversation.getByRole('region', { name: 'From the preview: shop.tasks.send_receipt failed' });
    await expect(card).toContainText('through the queue: [42]');
    await expect(card).not.toContainText('Run here, past its queue');

    // The window is loaded again: the core kept both.
    await app.page.reload();
    await view
      .getByRole('group', { name: 'What to preview on' })
      .getByRole('button', { name: 'Jobs', exact: true })
      .click();
    await receipt().click();
    await expect(runs.getByRole('button')).toHaveCount(2);
    await expect(here).toHaveAttribute('aria-pressed', 'true');
    await expect(printed).toHaveText('done here: [42]');
    await expect(run).toContainText('$ echo "done here: $AE_ARGS"');
    await queue.click();
    await expect(printed).toHaveText('through the queue: [42]');
    await expect(run).toContainText(/exit 3\s*\S+ to \S+/);

    // One run at a time: while one goes through the queue, there is no starting one here; Stop ends it.
    await job.getByRole('button', { name: 'How it is started' }).click();
    await setup.getByLabel('The command line of every celery task').fill('echo started; sleep 30');
    await setup.getByRole('button', { name: 'Save' }).click();
    await job.getByRole('button', { name: 'Run through the queue' }).click();
    await expect(printed).toContainText('started', { timeout: 30_000 });
    await expect(runs.getByRole('button', { name: /^\d\d:\d\d queue, running$/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(job.getByRole('button', { name: 'Run here, past the queue' })).toHaveCount(0);
    await expect(job).toContainText('It is running.');
    await job.getByRole('button', { name: 'Stop', exact: true }).click();
    await expect(job.getByRole('button', { name: 'Run here, past the queue' })).toBeEnabled();
    await expect(runs.getByRole('button')).toHaveText([/^\d\d:\d\d queue/, /^\d\d:\d\d here/]);
    await expect(runs.getByRole('button', { name: /^\d\d:\d\d queue, stopped$/ })).toBeVisible();
    await expect(here).toBeVisible();
  });

  test('JB-04 a project without jobs says what was looked for', async ({ app, project }) => {
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: (await project()).dir });
    await app.showView('Preview');
    const view = app.page.getByRole('region', { name: 'Preview', exact: true });
    await view
      .getByRole('group', { name: 'What to preview on' })
      .getByRole('button', { name: 'Jobs', exact: true })
      .click();
    await expect(view.getByRole('heading', { name: 'No background jobs were found' })).toBeVisible();
    await expect(view).toContainText('Tasks of Celery and Dramatiq');
  });
});
