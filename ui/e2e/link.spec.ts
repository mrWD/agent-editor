import type { Page, WebSocketRoute } from '@playwright/test';
import { DEMO_FILE, DEMO_TEXT, expect, test, unique, writeIn } from './support/fixtures';

/**
 * Puts the test between the page and the core. While `holding` names a command, the answers to it
 * are held back. `letGo` hands them to the page at once; `drop` ends the page's connection with
 * them still on their way, as it ends when the core goes away, and in Firefox also for a page that
 * is being left.
 */
async function linkOf(page: Page) {
  const link = {
    /** Which commands get no answer for now. */
    holding: (() => false) as (method: string) => boolean,
    /** The answers that were held back, in the order they came. */
    held: [] as { method: string; send: () => void }[],
    /** How often the page connected. */
    connections: 0,
    letGo: () => {
      for (const { send } of link.held.splice(0)) send();
    },
    drop: async () => {},
  };
  await page.routeWebSocket(/\/ws$/, (socket) => {
    link.connections += 1;
    const toCore = socket.connectToServer();
    const asked = new Map<number, string>();
    socket.onMessage((message) => {
      const sent = typeof message === 'string' ? (JSON.parse(message) as { id: number; method: string }) : null;
      if (sent) asked.set(sent.id, sent.method);
      toCore.send(message);
    });
    toCore.onMessage((message) => {
      const id = typeof message === 'string' ? (JSON.parse(message) as { id?: number }).id : undefined;
      const method = id === undefined ? undefined : asked.get(id);
      if (method !== undefined && link.holding(method)) link.held.push({ method, send: () => socket.send(message) });
      else socket.send(message);
    });
    link.drop = async () => {
      await toCore.close();
      await socket.close();
    };
  });
  return link;
}

test.describe('The link to the core', () => {
  test.use({ freshCore: true });

  test('A-05 a question that arrives while the page still reads the history of its task is not lost', async ({
    app,
    project,
    core,
  }) => {
    // The page talks to the core through this test, which holds back the page's request for the
    // history of a task until the agent of that task has asked its question.
    let release: (() => void) | null = null;
    await app.page.routeWebSocket(/\/ws$/, (socket) => {
      const toCore = socket.connectToServer();
      toCore.onMessage((message) => socket.send(message));
      socket.onMessage((message) => {
        const asksHistory =
          typeof message === 'string' && (JSON.parse(message) as { method?: string }).method === 'tasks.history';
        if (asksHistory && !release) release = () => toCore.send(message);
        else toCore.send(message);
      });
    });
    const shop = await project();
    const title = unique('Change the limit');
    await app.openHome();
    await app.page.getByRole('textbox', { name: 'New task' }).fill(title);
    await app.page.getByLabel('Project', { exact: true }).selectOption({ label: 'Another folder' });
    await app.page.getByLabel('Folder of the new project').fill(shop.dir);
    await app.page.getByRole('button', { name: 'Start', exact: true }).click();

    // The task exists and its agent already waits for an answer; the page has not read its history yet.
    await expect
      .poll(async () => (await core.request<{ state: string }[]>('tasks.list')).map((task) => task.state))
      .toEqual(['waiting_permission']);
    expect(release).not.toBeNull();
    release!();

    await expect(app.question).toBeVisible();
    await expect(app.conversation.getByText('Waiting for you', { exact: true })).toBeVisible();
    await expect(app.conversation.getByText('Practice agent asked before going on. Answer above.')).toBeVisible();
    await app.goHome();
    await expect(app.columnCount('Needs you')).toHaveText('Needs you 1');
    await expect(app.page.getByRole('article').filter({ hasText: title })).toContainText(
      'Practice agent asks before it acts',
    );
    await expect(app.rail.getByRole('link', { name: `${title}: Practice agent asks` })).toBeVisible();
  });

  test('A-06 when the core says events were dropped the page reads everything anew', async ({ app, project, core }) => {
    // The page talks to the core through this test, which can lose what the core sends, as a slow link would.
    let losing = false;
    let toPage: WebSocketRoute | null = null;
    await app.page.routeWebSocket(/\/ws$/, (socket) => {
      toPage = socket;
      const toCore = socket.connectToServer();
      socket.onMessage((message) => toCore.send(message));
      toCore.onMessage((message) => {
        const isEvent =
          typeof message === 'string' && typeof (JSON.parse(message) as { event?: unknown }).event === 'string';
        if (!(losing && isEvent)) socket.send(message);
      });
    });
    const shop = await project();
    const projectId = await app.addProject(shop.dir);
    await app.openHome();
    await expect(app.page.locator('.home-count')).toHaveText('None yet');

    // A task is made elsewhere while every event to this page is lost.
    losing = true;
    const title = unique('Describe the limiter');
    const made = await core.request<{ id: string }>('tasks.create', { projectId, agentId: 'mock', text: title });
    await expect.poll(async () => (await core.task(made.id)).state).toBe('idle');
    await expect(app.page.locator('.home-count')).toHaveText('None yet');
    await expect(app.page.getByRole('main').getByRole('link', { name: title })).toHaveCount(0);

    // The core notices that this page fell behind and tells it so. The page asks for everything again.
    losing = false;
    toPage!.send(JSON.stringify({ event: 'resync', data: {} }));
    await expect(app.stageRow('Your turn', title)).toContainText('The limiter allows five attempts a minute');
    await expect(app.columnCount('Needs you')).toHaveText('Needs you 1');
  });

  test('A-10 the connection is lost while the page still reads everything: no error is left lying, and it reads everything again', async ({
    app,
    project,
    core,
  }) => {
    const shop = await project();
    const projectId = await app.addProject(shop.dir);
    const title = unique('Describe the limiter');
    const made = await core.request<{ id: string }>('tasks.create', { projectId, agentId: 'mock', text: title });
    await expect.poll(async () => (await core.task(made.id)).state).toBe('idle');

    // Lost with the first round of answers on its way, then with the histories. That nothing went
    // uncaught in the page is looked at by the `app` fixture, after every test.
    const link = await linkOf(app.page);
    for (const method of ['projects.list', 'tasks.history']) {
      const before = link.connections;
      link.held.length = 0;
      link.holding = (asked) => asked === method;
      if (before === 0) await app.page.goto(`${core.url}/#/`);
      else await link.drop();
      await expect.poll(() => link.held.map((one) => one.method)).toContain(method);
      expect(link.connections).toBe(before + 1);
    }
    link.holding = () => false;
    await link.drop();
    await expect(app.stageRow('Your turn', title)).toContainText('The limiter allows five attempts a minute');
    expect(link.connections).toBe(3);
  });

  test('A-11 the connection is lost while an open file is read again: its tab stays, and what changed meanwhile shows', async ({
    app,
    project,
  }) => {
    const link = await linkOf(app.page);
    await app.openHome();
    const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: (await project()).dir });
    const folder = await app.folderOf(taskId);
    await app.openFile(DEMO_FILE);
    await expect(app.editor).toContainText('limit: 5,');

    // The file is read again, as after every save, and the connection goes away before the answer.
    link.holding = (method) => method === 'files.read';
    await app.comeBackToWindow();
    await expect.poll(() => link.held.map((one) => one.method)).toContain('files.read');
    writeIn(folder, DEMO_FILE, DEMO_TEXT.replace('limit: 5', 'limit: 7'));
    link.holding = () => false;
    await link.drop();

    // Not being answered says nothing about the file: it is not gone, so neither is its tab.
    await expect.poll(() => link.connections).toBe(2);
    await expect(app.editor).toContainText('limit: 7,');
    await expect(app.tab('rateLimit.ts')).toHaveAttribute('aria-selected', 'true');
    await app.page.reload();
    await expect(app.tab('rateLimit.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(app.editor).toContainText('limit: 7,');
  });

  test('A-12 the histories of many tasks are taken in together: Home is not drawn anew for each of them', async ({
    app,
    project,
    core,
  }) => {
    const MANY = 12;
    const shop = await project();
    const projectId = await app.addProject(shop.dir);
    for (let made = 0; made < MANY; made++) {
      await core.request('tasks.create', { projectId, agentId: 'mock', text: unique('Describe the limiter') });
    }
    const states = async () => (await core.request<{ state: string }[]>('tasks.list')).map((task) => task.state);
    await expect.poll(states).toEqual(Array(MANY).fill('idle'));

    // Every card that is put on the board is counted, a card that is made a second time as well.
    await app.page.addInitScript(() => {
      const counted = window as unknown as { cardsMade: number };
      counted.cardsMade = 0;
      new MutationObserver((changes) => {
        for (const change of changes) {
          for (const node of change.addedNodes) {
            if (!(node instanceof Element)) continue;
            counted.cardsMade += node.matches('.home-card') ? 1 : node.querySelectorAll('.home-card').length;
          }
        }
      }).observe(document, { childList: true, subtree: true });
    });
    const cardsMade = () => app.page.evaluate(() => (window as unknown as { cardsMade: number }).cardsMade);
    const link = await linkOf(app.page);
    link.holding = (method) => method === 'tasks.history';
    await app.openHome();
    await expect(app.homeTasks).toHaveCount(MANY);
    await expect.poll(() => link.held.length).toBe(MANY);

    // They come one right after another, as they do when the page opens. Taken in one by one, each
    // would have the whole board made anew, and with some hundreds of tasks everything the user
    // does meanwhile, such as asking for the branches of a project, waits for the last of them.
    const before = await cardsMade();
    link.holding = () => false;
    link.letGo();
    await expect(app.homeTasks.filter({ hasText: 'The limiter allows five attempts a minute' })).toHaveCount(MANY);
    expect(await cardsMade()).toBeLessThanOrEqual(before + 4 * MANY);
  });
});
