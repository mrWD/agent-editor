import AxeBuilder from '@axe-core/playwright';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Core } from './support/core';
import { expect, test, type App, type Project } from './support/fixtures';

const FIRST = '11111111-aaaa-4bbb-8ccc-000000000001';
const SECOND = '22222222-aaaa-4bbb-8ccc-000000000002';
const CODEX = '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const ELSEWHERE = '0199a1b2-c3d4-7e5f-8a9b-0000000000e1';
const GEMINI = '5f0c3a1e-2b4d-4e6f-8a9b-1c2d3e4f5a6b';

/** The home folder of the test's core: the agents' folders are written there, the real ones are never read. */
const homeOf = (core: Core) => path.join(core.root, 'home');

/** One line of a conversation, as Claude Code writes them. */
function line(session: string, cwd: string, branch: string, at: string, kind: 'user' | 'assistant', content: unknown) {
  return JSON.stringify({
    type: kind,
    sessionId: session,
    cwd,
    gitBranch: branch,
    timestamp: at,
    message: { role: kind, content, ...(kind === 'assistant' ? { model: 'claude-opus-test' } : {}) },
  });
}

/** Writes two conversations where Claude Code would keep them for a project's folder. */
function keepConversations(core: Core, shop: Project) {
  const folder = path.join(homeOf(core), '.claude', 'projects', '-code-shop');
  mkdirSync(folder, { recursive: true });
  const text = (words: string) => [{ type: 'text', text: words }];
  writeFileSync(
    path.join(folder, `${FIRST}.jsonl`),
    [
      line(FIRST, shop.dir, 'main', '2026-11-10T09:00:05.000Z', 'user', text('Take the login limit from config')),
      line(FIRST, shop.dir, 'fix/login-limit', '2026-11-10T09:00:09.000Z', 'assistant', [
        { type: 'text', text: 'I will run the tests first.' },
        { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } },
      ]),
      line(FIRST, shop.dir, 'fix/login-limit', '2026-11-10T09:00:30.000Z', 'user', [
        { type: 'tool_result', tool_use_id: 't1', content: '12 passed' },
      ]),
      line(
        FIRST,
        shop.dir,
        'fix/login-limit',
        '2026-11-10T09:01:00.000Z',
        'assistant',
        text('Done: the limit comes from config now.'),
      ),
    ].join('\n'),
  );
  writeFileSync(
    path.join(folder, `${SECOND}.jsonl`),
    [
      line(SECOND, shop.dir, 'main', '2026-11-12T10:00:00.000Z', 'user', 'Why is the cart slow?'),
      line(SECOND, shop.dir, 'main', '2026-11-12T10:00:20.000Z', 'assistant', text('It asks for every price twice.')),
    ].join('\n'),
  );
}

/** One line of a conversation of Codex, in the shape Codex writes them. */
const codexLine = (at: string, type: string, payload: unknown) => JSON.stringify({ timestamp: at, type, payload });

/**
 * Writes a conversation where Codex keeps them, in `cwd`: it adds a file, then runs the tests twice.
 * Each of `later` is one more turn: the user's words and the agent's answer.
 */
function keepCodex(core: Core, id: string, cwd: string, first: string, later: string[] = []) {
  const folder = path.join(homeOf(core), '.codex', 'sessions', '2026', '12', '01');
  mkdirSync(folder, { recursive: true });
  const patch =
    '*** Begin Patch\n*** Add File: src/health.ts\n+export const ok = true;\n+export const up = 1;\n*** End Patch\n';
  const lines = [
    codexLine('2026-12-01T10:00:00.000Z', 'session_meta', {
      id,
      timestamp: '2026-12-01T10:00:00.000Z',
      cwd,
      originator: 'codex_cli_rs',
      cli_version: '0.60.0',
      source: 'cli',
      git: { branch: 'main' },
    }),
    codexLine('2026-12-01T10:00:01.000Z', 'turn_context', { cwd, model: 'gpt-5-codex' }),
    codexLine('2026-12-01T10:00:01.000Z', 'event_msg', { type: 'user_message', message: first }),
    codexLine('2026-12-01T10:00:05.000Z', 'response_item', {
      type: 'custom_tool_call',
      status: 'completed',
      call_id: 'p1',
      name: 'apply_patch',
      input: patch,
    }),
    codexLine('2026-12-01T10:00:06.000Z', 'response_item', {
      type: 'custom_tool_call_output',
      call_id: 'p1',
      output: 'Success. Updated the following files:\nA src/health.ts\n',
    }),
    codexLine('2026-12-01T10:00:07.000Z', 'response_item', {
      type: 'function_call',
      name: 'shell_command',
      arguments: JSON.stringify({ command: 'npm test' }),
      call_id: 's1',
    }),
    codexLine('2026-12-01T10:00:09.000Z', 'response_item', {
      type: 'function_call_output',
      call_id: 's1',
      output: 'Exit code: 1\nWall time: 2 seconds\nOutput:\n1 failed',
    }),
    codexLine('2026-12-01T10:00:10.000Z', 'event_msg', { type: 'agent_message', message: 'One test fails.' }),
    codexLine('2026-12-01T10:05:00.000Z', 'event_msg', { type: 'user_message', message: 'Make it pass' }),
    codexLine('2026-12-01T10:05:05.000Z', 'response_item', {
      type: 'function_call',
      name: 'shell_command',
      arguments: JSON.stringify({ command: 'npm test' }),
      call_id: 's2',
    }),
    codexLine('2026-12-01T10:05:09.000Z', 'response_item', {
      type: 'function_call_output',
      call_id: 's2',
      output: 'Exit code: 0\nWall time: 2 seconds\nOutput:\n4 passed',
    }),
    codexLine('2026-12-01T10:05:10.000Z', 'event_msg', { type: 'agent_message', message: 'All four pass now.' }),
    ...later.flatMap((words, n) => [
      codexLine(`2026-12-01T10:1${n}:00.000Z`, 'event_msg', { type: 'user_message', message: words }),
      codexLine(`2026-12-01T10:1${n}:30.000Z`, 'event_msg', { type: 'agent_message', message: `Done: ${words}.` }),
    ]),
  ];
  writeFileSync(path.join(folder, `rollout-2026-12-01T10-00-00-${id}.jsonl`), lines.join('\n') + '\n');
}

/** Writes a conversation where Gemini CLI keeps them, in its own folder for `cwd`, which names `cwd`. */
function keepGemini(core: Core, cwd: string) {
  const folder = path.join(homeOf(core), '.gemini', 'tmp', 'shop');
  mkdirSync(path.join(folder, 'chats'), { recursive: true });
  writeFileSync(path.join(folder, '.project_root'), cwd);
  const lines = [
    {
      sessionId: GEMINI,
      projectHash: 'h',
      startTime: '2026-12-02T09:00:00.000Z',
      lastUpdated: '2026-12-02T09:00:05.000Z',
    },
    { id: 'm1', timestamp: '2026-12-02T09:00:01.000Z', type: 'user', content: 'Why is checkout slow on Gemini?' },
    { id: 'm2', timestamp: '2026-12-02T09:00:05.000Z', type: 'gemini', content: 'It waits for the tax service.' },
  ];
  writeFileSync(
    path.join(folder, 'chats', 'session-2026-12-02T09-00-5f0c3a1e.jsonl'),
    lines.map((one) => JSON.stringify(one)).join('\n') + '\n',
  );
}

const offer = (app: App) => app.page.getByRole('button', { name: /^Bring in/ });
const dialog = (app: App) => app.page.getByRole('dialog', { name: 'Bring in a conversation' });
const list = (app: App) => dialog(app).getByRole('navigation', { name: 'Conversations by project' });
const detail = (app: App) => dialog(app).getByRole('article');

test.describe('Bringing in a conversation', () => {
  test.use({ freshCore: true });

  test('BI-01 BI-02 BI-03 a conversation of Claude Code is listed under its project, found by its words, shown, and brought in as a sleeping task', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    await app.addProject(shop.dir);
    keepConversations(core, shop);
    await app.openHome();

    // The offer is a button; the list is read when it is opened. The newest conversation comes first.
    await expect(dialog(app)).toHaveCount(0);
    await offer(app).click();
    const group = list(app).getByRole('region', { name: shop.name });
    const rows = group.getByRole('button', { name: /^(Why is|Take the)/ });
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText('Why is the cart slow?');
    await expect(rows.nth(1)).toContainText('Take the login limit from config');
    // What it ended on stands under its first words.
    await expect(rows.nth(1)).toContainText('fix/login-limit');
    // The newest is picked, and shown beside: who had it, with which model, how long it ran.
    await expect(rows.nth(0)).toHaveAttribute('aria-current', 'true');
    await expect(detail(app).getByRole('heading', { name: 'Why is the cart slow?' })).toBeVisible();
    await expect(detail(app)).toContainText('Claude Code · claude-opus-test');
    await expect(detail(app)).toContainText('1 turn');
    await expect(detail(app)).toContainText('0 tool calls');
    await expect(detail(app)).toContainText('It changed no files');

    // Typing narrows the list, by the first words or the branch.
    const find = dialog(app).getByRole('searchbox', { name: 'Find a conversation' });
    await find.fill('LOGIN-limit');
    await expect(rows).toHaveCount(1);
    await find.fill('nothing like this');
    await expect(dialog(app)).toContainText('No conversation has those words.');
    await find.fill('');
    await expect(rows).toHaveCount(2);

    // Picked, it shows where it stopped: what was said, and the command with how it ended.
    await rows.nth(1).click();
    await expect(detail(app).getByRole('heading', { name: 'Take the login limit from config' })).toBeVisible();
    const stopped = detail(app).getByRole('list', { name: 'Where it stopped' });
    await expect(stopped).toContainText('I will run the tests first.');
    await expect(stopped).toContainText('Bash');
    await expect(stopped).toContainText('npm test');
    await expect(stopped).toContainText('Done: the limit comes from config now.');
    // What bringing it in does, said at the foot. Claude is known here, though it cannot start in this test.
    await expect(dialog(app).locator('.bring-happens')).toContainText(
      'Becomes a task that sleeps: your next message wakes Claude with all of this, in its folder on main.',
    );

    // Brought in, it is a task of the project: its words, its tool call and what the tool answered.
    await dialog(app).getByRole('button', { name: 'Go on with it here' }).click();
    await expect(app.page).toHaveURL(/#\/task\/[^/]+\/code$/);
    await expect(dialog(app)).toHaveCount(0);
    const talk = app.page.getByRole('complementary', { name: /^Conversation with / });
    await expect(talk.locator('.bubble')).toHaveText(['Take the login limit from config']);
    await expect(talk).toContainText('I will run the tests first.');
    await expect(talk).toContainText('npm test');
    await expect(talk).toContainText('Done: the limit comes from config now.');
    await expect(talk).toContainText(
      'This conversation was brought in from Claude Code. Your next message wakes Claude in it.',
    );
    const task = await core.task(app.taskId());
    expect(task.title).toBe('Take the login limit from config');
    // It works where the conversation worked, not in a copy of its own, and it sleeps.
    expect(task.cwd).toBe(shop.dir);
    expect(task.state).toBe('asleep');

    // BI-03: listed again, it is the task it is now, and is opened, not brought in twice.
    await app.openHome();
    await offer(app).click();
    const again = list(app).getByRole('button', { name: /^Take the login limit from config/ });
    await expect(again).toContainText('Already the task “Take the login limit from config”');
    await again.click();
    await dialog(app).getByRole('button', { name: 'Open its task' }).click();
    await expect(app.page).toHaveURL(new RegExp(`#/task/${task.id}/code$`));
    const all = await core.request<{ title: string }[]>('tasks.list');
    expect(all.filter((one) => one.title === 'Take the login limit from config')).toHaveLength(1);
  });

  test('BI-04 with no conversation kept on the computer the dialog says so, and it closes', async ({ app }) => {
    await app.openHome();
    await offer(app).click();
    await expect(dialog(app)).toContainText(
      'No conversation of Claude Code, Codex or Gemini CLI is kept on this computer.',
    );
    await expect(dialog(app).getByRole('button', { name: 'Go on with it here' })).toBeDisabled();
    await dialog(app).getByRole('button', { name: 'Not now' }).click();
    await expect(dialog(app)).toHaveCount(0);
    // Escape closes it too.
    await offer(app).click();
    await expect(dialog(app)).toBeVisible();
    await app.page.keyboard.press('Escape');
    await expect(dialog(app)).toHaveCount(0);
  });

  test('BI-09 conversations of Codex and Gemini CLI are listed with their marks, shown with what they left, and brought in', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    await app.addProject(shop.dir);
    keepCodex(core, CODEX, shop.dir, 'Add a health check');
    keepGemini(core, shop.dir);
    // What the patch made is still in the folder, not committed.
    shop.write('src/health.ts', 'export const ok = true;\nexport const up = 1;\n');
    await app.openHome();
    await offer(app).click();

    // The title names the agents whose conversations were found.
    await expect(dialog(app)).toContainText('Go on here with what you began in Codex or Gemini CLI');
    const group = list(app).getByRole('region', { name: shop.name });
    const gemini = group.getByRole('button', { name: /^Why is checkout slow on Gemini\?/ });
    const codex = group.getByRole('button', { name: /^Add a health check/ });
    await expect(gemini.locator('.chip')).toHaveText('Gm');
    await expect(codex.locator('.chip')).toHaveText('Cx');

    await codex.click();
    await expect(detail(app).getByRole('heading', { name: 'Add a health check' })).toBeVisible();
    await expect(detail(app)).toContainText('Codex · gpt-5-codex');
    await expect(detail(app)).toContainText('2 turns');
    await expect(detail(app)).toContainText('3 tool calls');
    // What it changed is still in its folder, not committed: the file it added, with its lines.
    await expect(detail(app)).toContainText('1 file, not committed, still in its folder');
    await expect(detail(app).getByRole('list', { name: 'What it changed' })).toContainText('src/health.ts');
    await expect(detail(app).getByRole('list', { name: 'What it changed' })).toContainText('+2');
    // Where it stopped: its patch with its lines, the tests that failed, then passed.
    const stopped = detail(app).getByRole('list', { name: 'Where it stopped' });
    await expect(stopped).toContainText('apply_patch');
    await expect(stopped).toContainText('exit 1');
    await expect(stopped).toContainText('passed');
    await expect(stopped).toContainText('All four pass now.');
    // Codex is known here but cannot start in this test, and the foot says so.
    await expect(dialog(app).locator('.bring-happens')).toContainText(
      'your next message wakes Codex with all of this, in its folder on main. Codex cannot start yet:',
    );

    await dialog(app).getByRole('button', { name: 'Go on with it here' }).click();
    await expect(app.page).toHaveURL(/#\/task\/[^/]+\/code$/);
    const talk = app.page.getByRole('complementary', { name: /^Conversation with / });
    // The last turn is open; the earlier ones are folded, as in any task.
    await expect(talk.locator('.bubble').last()).toHaveText('Make it pass');
    await expect(talk).toContainText('All four pass now.');
    await expect(talk).toContainText(
      'This conversation was brought in from Codex. Your next message wakes Codex in it.',
    );
    const task = (await core.request<{ id: string; agentId: string; cwd: string }[]>('tasks.list')).find(
      (one) => one.id === app.taskId(),
    );
    expect([task?.agentId, task?.cwd]).toEqual(['codex', shop.dir]);
  });

  test('BI-10 a folder that is no project is listed apart and can be added as one', async ({ app, core, project }) => {
    const scripts = await project({ name: 'scripts' });
    keepCodex(core, ELSEWHERE, scripts.dir, 'Rename the backup script');
    await app.openHome();
    await offer(app).click();

    const others = list(app).getByRole('region', { name: 'Other folders' });
    await expect(others).toContainText('not projects yet');
    await expect(others).toContainText('1 conversation');
    // Nothing is in a project yet, and the right side says how to bring one in.
    await expect(detail(app)).toContainText('Conversations are brought into a project.');
    await others.getByRole('button', { name: /^Add as a project: / }).click();

    // Added, the folder is a project and its conversation is listed under it.
    const group = list(app).getByRole('region', { name: scripts.name });
    await expect(group.getByRole('button', { name: /^Rename the backup script/ })).toBeVisible();
    await expect(list(app).getByRole('region', { name: 'Other folders' })).toHaveCount(0);
    await expect(detail(app).getByRole('heading', { name: 'Rename the backup script' })).toBeVisible();
    const projects = await core.request<{ path: string }[]>('projects.list');
    expect(projects.map((one) => one.path)).toContain(scripts.dir);
  });

  test('BI-11 an agent whose conversations cannot be read says so in one line, and the others are listed still', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    await app.addProject(shop.dir);
    keepCodex(core, CODEX, shop.dir, 'Add a health check', ['Add a test for the timeout']);
    keepGemini(core, shop.dir);
    const closed = path.join(homeOf(core), '.gemini', 'tmp');
    chmodSync(closed, 0o000);
    try {
      await app.openHome();
      await offer(app).click();
      await expect(dialog(app).getByRole('status')).toHaveText(
        /^Gemini CLI's conversations could not be read: Could not read /,
      );
      await expect(list(app).getByRole('button', { name: /^Add a health check/ })).toBeVisible();
      await expect(list(app).getByRole('button', { name: /on Gemini/ })).toHaveCount(0);

      // Where it stopped is its last two turns; all of it is shown when asked for, and the last turns again after.
      await expect(detail(app).getByRole('heading', { name: 'Add a health check' })).toBeVisible();
      const stopped = detail(app).getByRole('list', { name: 'Where it stopped' });
      await expect(stopped).toContainText('Done: Add a test for the timeout.');
      await expect(stopped).not.toContainText('apply_patch');
      await dialog(app).getByRole('button', { name: 'Show all 3 turns' }).click();
      await expect(stopped).toContainText('apply_patch');
      await dialog(app).getByRole('button', { name: 'Show the last turns' }).click();
      await expect(stopped).not.toContainText('apply_patch');
      await expect(dialog(app).getByRole('button', { name: 'Show all 3 turns' })).toBeVisible();
    } finally {
      chmodSync(closed, 0o755);
    }
  });

  for (const theme of ['dark', 'light'] as const) {
    test(`BI-12 the dialog passes the accessibility rules, in the ${theme} theme`, async ({ app, core, project }) => {
      const shop = await project();
      const scripts = await project({ name: 'scripts' });
      await app.addProject(shop.dir);
      keepConversations(core, shop);
      keepCodex(core, CODEX, shop.dir, 'Add a health check');
      keepCodex(core, ELSEWHERE, scripts.dir, 'Rename the backup script');
      keepGemini(core, shop.dir);
      shop.write('src/health.ts', 'export const ok = true;\nexport const up = 1;\n');
      if (theme === 'light') await app.page.addInitScript(() => localStorage.setItem('ae.theme', 'light'));
      await app.openHome();
      await offer(app).click();
      // A conversation picked with something of each kind: a mark of each agent, changes left, steps that failed and passed.
      await list(app)
        .getByRole('button', { name: /^Add a health check/ })
        .click();
      await expect(detail(app).getByRole('list', { name: 'What it changed' })).toBeVisible();
      await expect(list(app).getByRole('region', { name: 'Other folders' })).toBeVisible();
      const found = await new AxeBuilder({ page: app.page })
        .include('.bring-in')
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
        .analyze();
      expect(
        found.violations.flatMap((rule) => rule.nodes.map((node) => `${rule.id}: ${node.target.join(' ')}`)),
      ).toEqual([]);
    });
  }
});
