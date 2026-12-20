import type { Page } from '@playwright/test';
import { AGENT, DEMO_FILE, expect, PLAIN_ANSWER, readIn, test, unique, type App } from './support/fixtures';
import type { Core } from './support/core';

const GREEN = 'rgb(91, 208, 138)';
const ACCENT = 'rgb(245, 181, 68)';

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The Plan view of the task on screen, in one page. */
const planIn = (page: Page) => {
  const view = page.getByRole('region', { name: 'Plan of this task' });
  const chart = view.getByRole('group', { name: 'The plan as a flow chart' });
  return {
    view,
    chart,
    /** A block of the chart: a button whose name starts with its kind and its text, as one sentence. */
    block: (text: string) =>
      chart.getByRole('button', {
        name: new RegExp(`^(Step|Question|Note): ${escaped(text)}${/[.?!]$/.test(text) ? '' : '\\.'}( |$)`),
      }),
    /** The panel of the chosen block. */
    detail: view.getByRole('region', { name: 'The selected block' }),
    tool: (name: string) => view.getByRole('button', { name, exact: true }),
    counts: view.locator('.plan-counts'),
    labels: chart.locator('.map-flow-label'),
  };
};
const plan = (app: App) => planIn(app.page);
const planLink = (app: App) =>
  app.page.getByRole('navigation', { name: 'Views of this task' }).getByRole('link', { name: /^Plan/ });
/** The card in the conversation for blocks the agent proposed while building. */
const proposals = (app: App) =>
  app.conversation.getByRole('region', { name: 'Blocks the agent wants to add to the plan' });

type Kept = {
  blocks: {
    id: string;
    kind: string;
    text: string;
    state: string;
    details: string;
    agent?: string;
    inside?: string;
    pos?: { x: number; y: number };
    code?: { place: { path: string; line: number; to?: number } | null; why: string };
  }[];
  arrows: { from: string; to: string; label: string | null }[];
  links?: { from: string; to: string; kind: string; label: string | null }[];
  only: boolean;
};

/** The second practice agent, as the core with `twoAgents` names it. */
const SECOND = 'Second practice agent';

/** Adds a block through the core, for cases that are not about adding. Returns its id. */
async function add(core: Core, taskId: string, text: string, more: Record<string, unknown> = {}): Promise<string> {
  const answer = await core.request<{ blockId: string }>('plan.add', { taskId, kind: 'step', text, ...more });
  return answer.blockId;
}

/** A task whose first turn is over, with the Plan view not opened yet. */
async function newTask(app: App, folder: string): Promise<string> {
  await app.openHome();
  return app.createTask({ text: unique('Describe the limiter'), folder });
}

/** Types a name over the one in the name box, which is selected when a block is new or double-clicked. */
async function typeName(app: App, text: string) {
  const name = plan(app).detail.getByRole('textbox', { name: 'Name' });
  await expect(name).toBeFocused();
  await app.page.keyboard.type(text);
  await app.page.keyboard.press('Enter');
  await expect(plan(app).detail.getByRole('heading', { level: 2 })).toHaveText(text);
}

test.describe('Plan: the flow chart a task is built from', () => {
  test('PL-01 a plan is drawn by hand: a block of each kind, renamed, joined and removed', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    const taskId = await newTask(app, shop.dir);
    await app.showView('Plan');
    const { view, chart, block, detail, tool, counts, labels } = plan(app);

    // An empty plan says what to do, and offers everything the design's toolbar has.
    await expect(view).toContainText(
      `Nothing is planned yet. Add a step, or let ${AGENT} draft the plan from the issue.`,
    );
    await expect(view.getByRole('group', { name: 'Add to the plan' }).getByRole('button')).toHaveText([
      'Step',
      'Question',
      'Note',
    ]);
    for (const name of ['Draft from the issue', 'Draw from the code', 'Tidy up'])
      await expect(tool(name)).toBeVisible();
    await expect(view.locator('.plan-legend > span')).toHaveText([
      'Built',
      'Being built',
      'Planned',
      'Yours',
      'YouDone by you',
      'Proposed by an agent',
      'Was in the code before',
    ]);
    await expect(tool('Build the next block')).toBeDisabled();
    await expect(tool('Build the next block')).toHaveAttribute(
      'title',
      'The plan has no blocks yet. Add a step first.',
    );
    await expect(counts).toHaveText('Nothing to build yet');
    await expect(detail).toContainText('No block is picked');
    await expect(planLink(app)).toHaveText('Plan');

    // A step. It is chosen at once and its name is ready to be typed over.
    await tool('Step').click();
    await expect(detail.getByRole('textbox', { name: 'Name' })).toHaveValue('New step');
    await typeName(app, 'Request to POST /login');
    const request = block('Request to POST /login');
    await expect(request).toHaveAttribute('aria-pressed', 'true');
    await expect(request).toHaveAccessibleName('Step: Request to POST /login. Planned.');
    await expect(request).toHaveCSS('border-top-style', 'dashed');
    await expect(detail.locator('.plan-state')).toHaveText('Planned');
    await expect(detail).toContainText('Nothing yet. It stands on its own.');

    // A question, added while the step is chosen: it comes after the step.
    await tool('Question').click();
    await typeName(app, 'Over the limit?');
    const question = block('Over the limit?');
    await expect(request).toHaveAccessibleName('Step: Request to POST /login. Planned. Then Over the limit?.');
    await expect(question.locator('.plan-diamond')).toHaveCount(1);
    await expect(chart.locator('.map-lines path[marker-end]')).toHaveCount(1);

    // The button under the last block adds a step after it. The arrow out of a question gets its label.
    await chart.getByRole('button', { name: 'Add a step after Over the limit?' }).click();
    await typeName(app, 'Respond 429');
    const label = detail.getByRole('textbox', { name: 'Label on the arrow from Over the limit?' });
    await label.fill('yes');
    await label.press('Tab');
    await expect(labels).toHaveText(['yes']);

    // A step that stands on its own: nothing is chosen when it is added. It is joined in its panel.
    await block('Respond 429').click();
    await expect(detail).toContainText('No block is picked');
    await tool('Step').click();
    await typeName(app, 'Check the password');
    await expect(chart.locator('.map-lines path[marker-end]')).toHaveCount(2);
    await detail.getByRole('combobox', { name: 'Connect it after' }).selectOption({ label: 'Over the limit?' });
    await detail.getByRole('textbox', { name: 'Label on the new arrow' }).fill('no');
    await detail.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(labels).toHaveText(['yes', 'no']);
    await expect(question).toHaveAccessibleName(
      'Question: Over the limit? Planned. Then yes: Respond 429; no: Check the password.',
    );
    // Laid out as the design draws it: the question under the first step, one answer down, the other to the right.
    const [first, asked, yes, no] = await Promise.all(
      [request, question, block('Respond 429'), block('Check the password')].map(
        async (one) => (await one.boundingBox())!,
      ),
    );
    expect(asked.y).toBeGreaterThan(first.y + first.height);
    expect(yes.x).toBeGreaterThan(asked.x + asked.width);
    expect(no.y).toBeGreaterThan(asked.y + asked.height);

    // A note stands on its own and is not counted as something to build.
    await block('Check the password').click();
    await tool('Note').click();
    await typeName(app, 'Never hardcode the limit');
    await expect(block('Never hardcode the limit')).toHaveAccessibleName('Note: Never hardcode the limit.');
    await expect(detail.getByRole('group', { name: 'What it comes after' })).toHaveCount(0);
    await expect(counts).toHaveText('0 of 4 built · 4 planned');
    await expect(planLink(app)).toHaveText(/^Plan\s*0 of 4$/);

    // Double-click renames. "What this block should do" says more than the name.
    await block('Check the password').dblclick();
    await typeName(app, 'Check the password hash');
    const more = detail.getByRole('textbox', { name: 'What this block should do' });
    await more.fill('Compare it with the stored hash.');
    await more.press('Tab');
    await expect
      .poll(async () => (await core.request<Kept>('plan.get', { taskId })).blocks.map((one) => one.details))
      .toContain('Compare it with the stored hash.');

    // Disconnected, the block stands on its own again; removed, it is gone.
    await detail.getByRole('button', { name: 'Disconnect from Over the limit?' }).click();
    await expect(labels).toHaveText(['yes']);
    await expect(detail).toContainText('Nothing yet. It stands on its own.');
    await detail.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(block('Check the password hash')).toHaveCount(0);
    await expect(detail).toContainText('No block is picked');
    await expect(counts).toHaveText('0 of 3 built · 3 planned');

    // The core keeps the plan: it is there after a reload, as it was drawn.
    await app.page.reload();
    await expect(block('Respond 429')).toBeVisible();
    await expect(labels).toHaveText(['yes']);
    const kept = await core.request<Kept>('plan.get', { taskId });
    expect(kept.blocks.map((one) => [one.kind, one.text, one.state])).toEqual([
      ['step', 'Request to POST /login', 'planned'],
      ['ask', 'Over the limit?', 'planned'],
      ['step', 'Respond 429', 'planned'],
      ['note', 'Never hardcode the limit', 'planned'],
    ]);
    expect(kept.arrows).toEqual([
      { from: 'b1', to: 'b2', label: null },
      { from: 'b2', to: 'b3', label: 'yes' },
    ]);
  });

  test('PL-02 "Build the next block" sends the plan and one block; the block ends built, with its file as a link', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    const taskId = await newTask(app, shop.dir);
    const folder = await app.folderOf(taskId);
    const first = await add(core, taskId, 'Answer 429');
    await add(core, taskId, 'Tell the form how long to wait', { after: first });
    await app.showView('Plan');
    const { block, detail, tool, counts } = plan(app);
    const next = tool('Build the next block');
    await expect(block('Answer 429')).toBeVisible();
    await expect(next).toHaveAttribute('title', 'Builds “Answer 429”');

    // The agent gets one message: the whole plan, and the one block to build.
    await next.click();
    await expect(app.messages.last()).toContainText("Build one block of this task's plan, and nothing else.");
    await expect(app.messages.last()).toContainText('step b1: Answer 429');
    await expect(app.messages.last()).toContainText('Build only this block: `b1`, “Answer 429”.');

    // While it is being built the block says so by its mark, its tip says who, and nothing else can be started.
    await expect(block('Answer 429').locator('.plan-mark.building')).toHaveCount(1);
    await block('Answer 429').hover();
    await expect(app.page.getByRole('tooltip')).toContainText(`Built now byPr${AGENT}`);
    await expect(block('Answer 429')).toHaveAccessibleName(
      'Step: Answer 429. Being built. Then Tell the form how long to wait.',
    );
    await expect(next).toBeDisabled();
    await expect(next).toHaveAttribute('title', `${AGENT} is building “Answer 429”`);
    await expect(tool('Draft from the issue')).toBeDisabled();
    await expect(counts).toHaveText('0 of 2 built · 1 being built · 1 planned');
    await block('Answer 429').click();
    await expect(detail).toContainText(`${AGENT} is building this block. Stop its turn to change the block.`);
    await expect(detail.getByRole('button', { name: 'Remove' })).toHaveCount(0);

    // The turn ends well: built, by the agent, in the file it changed.
    await app.answer('Allow this edit');
    await app.turnEnds();
    await expect(block('Answer 429')).toHaveCSS('border-top-color', GREEN);
    await expect(block('Answer 429')).toHaveAccessibleName(
      'Step: Answer 429. Built. Then Tell the form how long to wait.',
    );
    await expect(detail.locator('.plan-state')).toHaveText('Built');
    await expect(detail.locator('.plan-facts')).toContainText('Built in');
    await expect(detail.locator('.plan-by')).toHaveText(new RegExp(`${AGENT}, just now$`));
    await expect(counts).toHaveText('1 of 2 built · 1 planned');
    await expect(planLink(app)).toHaveText(/^Plan\s*1 of 2$/);
    await expect(next).toHaveAttribute('title', 'Builds “Tell the form how long to wait”');
    expect(readIn(folder, DEMO_FILE)).toContain('limit: limits.login,');

    // The file is a link that opens the editor.
    await detail.getByRole('link', { name: DEMO_FILE }).click();
    await expect(app.page).toHaveURL(new RegExp(`#/task/${taskId}/code$`));
    await expect(app.tab('rateLimit.ts')).toHaveAttribute('aria-selected', 'true');

    // Back in the plan the block is still the chosen one. Its text changes: it is planned again.
    await app.showView('Plan');
    await expect(block('Answer 429')).toHaveAttribute('aria-pressed', 'true');
    const name = detail.getByRole('textbox', { name: 'Name' });
    await name.fill('Answer 429 with Retry-After');
    await name.press('Enter');
    await expect(detail.locator('.plan-state')).toHaveText('Planned');
    await expect(detail.locator('.plan-facts')).toHaveCount(0);
    await expect(counts).toHaveText('0 of 2 built · 2 planned');

    // A single block is built from its panel, and the agent is told how it read before.
    await detail.getByRole('button', { name: 'Build this block' }).click();
    await expect(app.messages.last()).toContainText('It was built before, when it read: Answer 429');
    await app.answer('Allow this edit');
    await app.turnEnds();
    await expect(detail.locator('.plan-state')).toHaveText('Built');
    await expect(detail.getByRole('button', { name: 'Build it again' })).toBeEnabled();

    // "I will do it myself": the block is the user's, and with it nothing is left for the agent.
    await block('Tell the form how long to wait').click();
    await detail.getByRole('button', { name: 'I will do it myself' }).click();
    await expect(block('Tell the form how long to wait')).toHaveAccessibleName(/Planned, yours\./);
    await expect(block('Tell the form how long to wait').locator('.plan-mark.yours')).toHaveCount(1);
    await expect(detail.locator('.plan-state')).toHaveText('Planned, yours');
    await expect(detail.getByRole('button', { name: /^Build/ })).toHaveCount(0);
    await expect(next).toBeDisabled();
    await expect(next).toHaveAttribute('title', 'Nothing is left to build: every block of the plan is built or yours.');
    await detail.getByRole('button', { name: 'Give it back to the agent' }).click();
    await expect(next).toBeEnabled();
  });

  test('PL-03 a block the agent proposes waits in the conversation for "Add it to the plan" or "Not needed"', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    const taskId = await newTask(app, shop.dir);
    await add(core, taskId, 'Count against the limit');
    await app.showView('Plan');
    const { chart, block, detail, tool, counts } = plan(app);
    const card = proposals(app);
    await expect(card).toHaveCount(0);

    // Building a block about a limit, the practice agent misses a block in the plan and says so.
    await tool('Build the next block').click();
    await app.answer('Allow this edit');
    await app.turnEnds();
    await expect(card.getByRole('heading')).toHaveText(`${AGENT} wants to add one block`);
    await expect(card).toContainText('“Reset the count after a correct password.”');
    await expect(card).toContainText(`It is not in the plan, so ${AGENT} will not build it until you say yes.`);
    await expect(card.getByRole('button')).toHaveText(['Add it to the plan', 'Not needed']);

    // In the chart it hangs after the block that was built, dashed and in the colour of what needs the user.
    const proposed = block('Reset the count after a correct password');
    await expect(proposed).toHaveCSS('border-top-style', 'dashed');
    await expect(proposed).toHaveCSS('border-top-color', ACCENT);
    await proposed.hover();
    await expect(app.page.getByRole('tooltip')).toContainText(`Proposed byPr${AGENT}`);
    await expect(chart.locator('.plan-lines-proposed path[marker-end]')).toHaveCount(1);
    await expect(counts).toHaveText('1 of 2 built · 1 proposed');
    await expect(tool('Build the next block')).toBeDisabled();
    await expect(tool('Build the next block')).toHaveAttribute(
      'title',
      'The blocks that are left wait for your yes. Add them to the plan first.',
    );

    // The card is in the conversation whichever view is open. "Not needed": the block leaves the plan.
    await app.showView('Code');
    await card.getByRole('button', { name: /^Not needed/ }).click();
    await expect(card).toHaveCount(0);
    await app.showView('Plan');
    await expect(proposed).toHaveCount(0);
    await expect(counts).toHaveText('1 of 1 built');

    // A new session of the agent proposes it again. "Add it to the plan": it is planned, and next.
    await core.request('tasks.stopAgent', { taskId });
    await expect(app.conversation.getByText('No agent is running')).toBeVisible();
    await block('Count against the limit').click();
    await detail.getByRole('button', { name: 'Build it again' }).click();
    await app.answer('Allow this edit');
    await app.turnEnds();
    await card.getByRole('button', { name: /^Add it to the plan/ }).click();
    await expect(card).toHaveCount(0);
    await expect(proposed).toHaveAccessibleName('Step: Reset the count after a correct password. Planned.');
    await expect(proposed).not.toHaveCSS('border-top-color', ACCENT);
    await expect(chart.locator('.plan-lines-proposed path[marker-end]')).toHaveCount(0);
    await expect(counts).toHaveText('1 of 2 built · 1 planned');
    await expect(tool('Build the next block')).toHaveAttribute(
      'title',
      'Builds “Reset the count after a correct password”',
    );
  });

  test('PL-04 "Draft from the issue" brings the agent’s plan as proposed blocks; "Draw from the code" what is there', async ({
    app,
    project,
  }) => {
    const shop = await project();
    const taskId = await newTask(app, shop.dir);
    const folder = await app.folderOf(taskId);
    const before = readIn(folder, DEMO_FILE);
    await app.showView('Plan');
    const { view, chart, block, detail, tool, counts, labels } = plan(app);

    // The agent is asked for a plan in the format the editor can draw.
    await tool('Draft from the issue').click();
    await expect(app.messages.last()).toContainText('Draft a plan for this task as a flow chart');
    await expect(app.messages.last()).toContainText('The task, as it was first described:');
    await expect(app.messages.last()).toContainText('```flow');
    await expect(view.getByRole('status')).toContainText(`Waiting for ${AGENT} to draft the plan.`);
    await app.turnEnds();

    // What it drew is in the plan, and every block of it waits for a yes.
    await expect(chart.locator('.map-step-text')).toHaveText([
      'Request to POST /login',
      'Over the limit?',
      'Respond 429',
      'Check the password',
    ]);
    await expect(chart.locator('.plan-block.proposed')).toHaveCount(4);
    await expect(labels).toHaveText(['yes', 'no']);
    await expect(chart.locator('.plan-lines-proposed path[marker-end]')).toHaveCount(3);
    await expect(view).toContainText('4 blocks wait for your yes.');
    await expect(counts).toHaveText('0 of 4 built · 4 proposed');
    await expect(planLink(app)).toHaveText(/^Plan\s*0 of 4$/);
    await expect(tool('Build the next block')).toBeDisabled();
    // A draft the user asked for is answered in the plan; the conversation has no card for it.
    await expect(proposals(app)).toHaveCount(0);
    await expect(app.question).toBeHidden();
    expect(readIn(folder, DEMO_FILE)).toBe(before);

    // One by one: yes to the first, no to the last.
    await block('Request to POST /login').click();
    await expect(detail.locator('.plan-state')).toHaveText('Proposed');
    await detail.getByRole('button', { name: 'Add it to the plan' }).click();
    await expect(detail.locator('.plan-state')).toHaveText('Planned');
    await expect(view).toContainText('3 blocks wait for your yes.');
    await block('Check the password').click();
    await detail.getByRole('button', { name: 'Not needed' }).click();
    await expect(block('Check the password')).toHaveCount(0);
    await expect(labels).toHaveText(['yes']);
    // And the rest at once.
    await view.getByRole('button', { name: 'Add all to the plan' }).click();
    await expect(chart.locator('.plan-block.proposed')).toHaveCount(0);
    await expect(view).not.toContainText('for your yes');
    await expect(counts).toHaveText('0 of 3 built · 3 planned');
    await expect(tool('Build the next block')).toHaveAttribute('title', 'Builds “Request to POST /login”');

    // "Draw from the code": what the code does now. Nothing of it is to be built, and each step names its place.
    await tool('Draw from the code').click();
    await expect(app.messages.last()).toContainText('Draw the code this task is about as a flow chart');
    await app.turnEnds();
    const drawn = chart.locator('.plan-block.before');
    await expect(drawn).toHaveCount(4);
    await expect(counts).toHaveText('0 of 3 built · 3 planned');
    await drawn.filter({ hasText: 'Over the limit?' }).click();
    await expect(detail.locator('.plan-state')).toHaveText('Was in the code before');
    await detail.getByRole('link', { name: `${DEMO_FILE}, line 3` }).click();
    await expect(app.tab('rateLimit.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByText('Line 3, column 1', { exact: true })).toBeVisible();
  });

  test('PL-05 "Agents build only what is in the plan": on, every message carries the plan; off, none does', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    const taskId = await newTask(app, shop.dir);
    await add(core, taskId, 'Answer 429');
    await app.showView('Plan');
    const only = plan(app).view.getByRole('checkbox', { name: 'Agents build only what is in the plan' });
    await expect(only).toBeChecked();

    // On: the agent is shown the plan and told to keep to it. The user sees only what they typed.
    await app.say('What else is there?');
    // What the agent was sent is read from its thought, and a thought is shown only with every step.
    await app.allSteps();
    await expect(app.thoughts.last()).toContainText('Note from the editor: this task is built from a plan');
    await expect(app.thoughts.last()).toContainText('Build nothing that is not a block of this plan');
    await expect(app.thoughts.last()).toContainText('step b1: Answer 429');
    await expect(app.messages.last()).toHaveText('What else is there?');
    // The plan in front of a message is not a request to draw one: the answer is the plain one.
    await expect(app.answers.last()).toHaveText(PLAIN_ANSWER);

    // Off: not a word about the plan.
    await only.uncheck();
    await expect(only).not.toBeChecked();
    await expect.poll(async () => (await core.request<Kept>('plan.get', { taskId })).only).toBe(false);
    await app.say('And now?');
    await expect(app.thoughts.last()).toHaveText('The user asked: And now?');

    // The switch is the task's, kept by the core.
    await app.page.reload();
    await expect(only).not.toBeChecked();
    // The conversation is read again after a reload; the next message is counted from all of it.
    await expect(app.answers).toHaveCount(3);
    await only.check();
    await app.say('And again?');
    await expect(app.thoughts.last()).toContainText('Note from the editor: this task is built from a plan');
  });

  test('PL-06 nothing scrolls sideways at 800 wide; a large plan is shrunk and dragged, and "Tidy up" puts it back', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    const taskId = await newTask(app, shop.dir);
    // Five questions, each off to the right of the one before, each with a line of steps under it:
    // wider than any card, and taller than a card lets a picture be.
    const questions = [
      'Is there a session?',
      'Over the limit?',
      'Is the password right?',
      'Is a code needed?',
      'Is the device known?',
    ];
    let question: string | null = null;
    for (const [index, text] of questions.entries()) {
      question = await add(core, taskId, text, { kind: 'ask', ...(question ? { after: question, label: 'yes' } : {}) });
      // The line under a question is longer than everything to its right, so it is what goes down.
      let last = question;
      for (let step = 1; step <= 10 - 2 * index; step++) {
        const label = step === 1 ? 'no' : undefined;
        last = await add(core, taskId, `Step ${index + 1}.${step}`, { after: last, label });
      }
    }
    await add(core, taskId, 'Let them in', { after: question!, label: 'yes' });
    await app.showView('Plan');
    const { page } = app;
    const { view, chart, block, detail, tool } = plan(app);
    await expect(block('Let them in')).toBeAttached();

    /** How far anything of the view reaches past its own right edge. Zero means nothing scrolls sideways. */
    const sideways = () =>
      page.evaluate(() => {
        const over = (el: Element) => el.scrollWidth - el.clientWidth;
        const parts = '.plan-view, .plan-tools, .plan-legend, .plan-body, .plan-chart, .plan-detail';
        return Math.max(...[document.documentElement, ...document.querySelectorAll(parts)].map(over));
      });
    const stage = async () => (await chart.boundingBox())!;
    const place = async (text: string) => (await block(text).boundingBox())!;

    // A wide window: the chart and the panel of the chosen block side by side.
    let chartBox = await stage();
    let panel = (await detail.boundingBox())!;
    expect(panel.x).toBeGreaterThan(chartBox.x + chartBox.width);
    expect(await sideways()).toBe(0);
    // The plan is shrunk, and still larger than its card: it says so, and it is dragged.
    await expect(view.getByText('The picture is larger than this card. Drag it to see the rest.')).toBeVisible();
    expect((await place('Is there a session?')).height).toBeLessThan(88);
    const far = await place('Let them in');
    expect(far.x).toBeGreaterThan(chartBox.x + chartBox.width);

    // 800 wide: the tools wrap, the panel goes under the chart, and still nothing scrolls sideways.
    await page.setViewportSize({ width: 800, height: 900 });
    await expect.poll(async () => (await detail.boundingBox())!.y).toBeGreaterThan(chartBox.y + 100);
    chartBox = await stage();
    panel = (await detail.boundingBox())!;
    expect(panel.y).toBeGreaterThanOrEqual(chartBox.y + chartBox.height);
    expect(await sideways()).toBe(0);
    await block('Is there a session?').click();
    await expect(detail.getByRole('heading')).toHaveText('Is there a session?');
    expect(await sideways()).toBe(0);
    await block('Is there a session?').click();

    // Back in a wide window. The keyboard reaches every block: one out of sight is brought into view by the focus.
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect.poll(async () => (await detail.boundingBox())!.x).toBeGreaterThan(chartBox.x + chartBox.width);
    chartBox = await stage();
    const start = await place('Is there a session?');
    const inSight = async (text: string) => {
      const box = await place(text);
      return box.x >= chartBox.x && box.x + box.width <= chartBox.x + chartBox.width + 1;
    };
    expect(await inSight('Let them in')).toBe(false);
    await block('Let them in').focus();
    await expect.poll(() => inSight('Let them in')).toBe(true);
    expect((await place('Is there a session?')).x).toBeLessThan(start.x);

    // "Tidy up" puts the chart back where it started.
    await tool('Tidy up').click();
    await expect.poll(async () => Math.round((await place('Is there a session?')).x)).toBe(Math.round(start.x));

    // Dragging the chart moves it; a drag that starts on a block does not choose the block.
    const grip = await place('Is the password right?');
    await page.mouse.move(grip.x + 60, grip.y + 26);
    await page.mouse.down();
    await page.mouse.move(grip.x - 240, grip.y - 94, { steps: 6 });
    await page.mouse.up();
    await expect.poll(async () => (await place('Is there a session?')).x).toBeLessThan(start.x - 200);
    expect((await place('Is there a session?')).y).toBeLessThan(start.y - 50);
    await expect(detail).toContainText('No block is picked');
    expect(await sideways()).toBe(0);
    await tool('Tidy up').click();
    await expect.poll(async () => Math.round((await place('Is there a session?')).x)).toBe(Math.round(start.x));
    expect(Math.round((await place('Is there a session?')).y)).toBe(Math.round(start.y));
  });

  test('PL-07 a change made in one window shows in every other window at once', async ({ app, core, project }) => {
    const shop = await project();
    const taskId = await newTask(app, shop.dir);
    await add(core, taskId, 'Answer 429');
    await app.showView('Plan');
    const here = plan(app);
    await expect(here.block('Answer 429')).toBeVisible();

    const second = await app.page.context().newPage();
    await second.goto(`${core.url}/#/task/${taskId}/plan`);
    const there = planIn(second);
    await expect(there.block('Answer 429')).toBeVisible();

    // Drawn here, seen there.
    await here.block('Answer 429').click();
    await here.tool('Step').click();
    await typeName(app, 'Tell the form how long to wait');
    await expect(there.block('Tell the form how long to wait')).toBeVisible();
    await expect(there.block('Answer 429')).toHaveAccessibleName(
      'Step: Answer 429. Planned. Then Tell the form how long to wait.',
    );
    await expect(there.counts).toHaveText('0 of 2 built · 2 planned');

    // Changed there, seen here: the switch, and a block taken out.
    await there.view.getByRole('checkbox', { name: 'Agents build only what is in the plan' }).uncheck();
    await expect(here.view.getByRole('checkbox', { name: 'Agents build only what is in the plan' })).not.toBeChecked();
    await there.block('Answer 429').click();
    await there.detail.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(here.block('Answer 429')).toHaveCount(0);
    await expect(here.counts).toHaveText('0 of 1 built · 1 planned');
    await second.close();
  });
});

test.describe('Plan: joining by hand, proof, and the conversation', () => {
  test('PL-11 dragging from the dot of a block to another block joins them; Escape lets go', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    const taskId = await newTask(app, shop.dir);
    await add(core, taskId, 'Answer 429');
    await add(core, taskId, 'Log the blocked attempt');
    await app.showView('Plan');
    const { view, chart, block, detail } = plan(app);
    await expect(block('Log the blocked attempt')).toHaveAccessibleName('Step: Log the blocked attempt. Planned.');
    await expect(view).toContainText('Drag from the dot on a block to connect it, double-click to rename.');
    const arrowsNow = async () => (await core.request<Kept>('plan.get', { taskId })).arrows;
    const centre = async (locator: ReturnType<typeof block>) => {
      const box = (await locator.boundingBox())!;
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    };
    const dot = chart.locator('[data-handle="b1"]');
    const from = await centre(dot);
    const to = await centre(block('Log the blocked attempt'));

    // Let go with Escape half way: nothing is joined, and the line is gone.
    await app.page.mouse.move(from.x, from.y);
    await app.page.mouse.down();
    await app.page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
    await expect(view.locator('.plan-join line')).toHaveCount(1);
    await app.page.keyboard.press('Escape');
    await expect(view.locator('.plan-join')).toHaveCount(0);
    await app.page.mouse.up();
    expect(await arrowsNow()).toEqual([]);

    // Dropped on a block, the two are joined; the block the arrow leads to is shown, ready for a label.
    await app.page.mouse.move(from.x, from.y);
    await app.page.mouse.down();
    await app.page.mouse.move(to.x, to.y, { steps: 6 });
    await expect(block('Log the blocked attempt')).toHaveClass(/join-target/);
    await app.page.mouse.up();
    await expect(block('Answer 429')).toHaveAccessibleName('Step: Answer 429. Planned. Then Log the blocked attempt.');
    expect(await arrowsNow()).toEqual([{ from: 'b1', to: 'b2', label: null }]);
    await expect(detail.getByRole('heading')).toHaveText('Log the blocked attempt');
    await expect(detail.getByRole('group', { name: 'What it comes after' })).toContainText('Answer 429');

    // Dropped on nothing, or on the block it started from, nothing changes.
    await app.page.mouse.move(from.x, from.y);
    await app.page.mouse.down();
    await app.page.mouse.move(from.x - 40, from.y, { steps: 3 });
    await app.page.mouse.up();
    expect(await arrowsNow()).toHaveLength(1);
  });

  test('PL-12 PL-13 a built block says its lines and what proves it; the conversation keeps who added and built what', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    const taskId = await newTask(app, shop.dir);
    await app.showView('Plan');
    const { block, detail, tool } = plan(app);

    // A block made here gets its line in the conversation when it gets its name.
    await tool('Step').click();
    await typeName(app, 'Answer 429, with a test');
    const lines = app.conversation.locator('.activity');
    await expect(lines.last()).toHaveText(/^Youadded the blockAnswer 429, with a test/);

    // The message box says what the next message is about, and the message names the block.
    const about = app.conversation.locator('.plan-about');
    await expect(about).toHaveText('Aboutplanblock: Answer 429, with a testLeave it out');
    await app.messageBox.fill('What does the limiter do?');
    await app.sendButton.click();
    await app.turnEnds();
    await expect(app.messages.last()).toContainText('About the block `b1` of the plan, “Answer 429, with a test”:');
    await expect(app.messages.last()).toContainText('What does the limiter do?');
    // Left out, the next message is about nothing in particular; picking the block again brings it back.
    await about.getByRole('button', { name: 'Leave it out' }).click();
    await expect(about).toHaveCount(0);
    await block('Answer 429, with a test').click();
    await block('Answer 429, with a test').click();
    await expect(about).toHaveCount(1);
    // On another view the message is not about the plan.
    await app.showView('Code');
    await expect(about).toHaveCount(0);
    await app.showView('Plan');

    // Built: the very lines, the test the agent named, and a line in the conversation that leads back to the block.
    await tool('Build the next block').click();
    await app.answer('Allow this edit');
    await app.turnEnds();
    await expect(detail).toContainText(`Built in${DEMO_FILE}, line 3`);
    await expect(detail).toContainText('Proved byThe test “answers 429 on the sixth attempt”');
    await expect(lines.last()).toContainText('built the blockAnswer 429, with a test');
    await app.showView('Code');
    await lines.last().getByRole('button', { name: 'Answer 429, with a test' }).click();
    await expect(app.page).toHaveURL(new RegExp(`#/task/${taskId}/plan$`));
    await expect(detail.getByRole('heading')).toHaveText('Answer 429, with a test');

    // A block that was built without a test says so instead of naming one.
    const second = await add(core, taskId, 'Tell the form how long to wait');
    await core.request('plan.build', { taskId, blockId: second });
    await app.answer('Allow this edit');
    await app.turnEnds();
    await block('Tell the form how long to wait').click();
    await expect(detail).toContainText('Proved byNo test was named, and that turn changed no test.');
  });

  test('PL-14 a block an agent proposed is said in the bar of the task on every view', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    const taskId = await newTask(app, shop.dir);
    await add(core, taskId, 'Limit the attempts');
    await app.showView('Plan');
    await plan(app).tool('Build the next block').click();
    await app.answer('Allow this edit');
    await app.turnEnds();
    const waits = app.page.getByRole('link', { name: '1 block waits for your yes' });
    await expect(waits).toBeVisible();
    await app.showView('Code');
    await expect(waits).toBeVisible();
    await waits.click();
    await expect(app.page).toHaveURL(new RegExp(`#/task/${taskId}/plan$`));
    await proposals(app).getByRole('button', { name: 'Not needed' }).click();
    await expect(waits).toHaveCount(0);
  });
});

test.describe('Plan: the quiet chart, picking, giving, matching with the code', () => {
  test('PL-16 a block shows its number, name and mark; pointing at it says the rest; "Show indicators" hides the marks', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    const taskId = await newTask(app, shop.dir);
    const first = await add(core, taskId, 'Answer 429');
    await add(core, taskId, 'Tell the form how long to wait', { after: first });
    await add(core, taskId, 'Never hardcode the limit', { kind: 'note' });
    await app.showView('Plan');
    const { view, chart, block } = plan(app);
    await core.request('plan.build', { taskId, blockId: first });
    await app.answer('Allow this edit');
    await app.turnEnds();

    // The block says its number, its name and how it stands, by its mark; a note has neither.
    await expect(block('Answer 429')).toHaveText('1Answer 429');
    await expect(block('Answer 429').locator('.plan-mark.built')).toHaveCount(1);
    await expect(block('Tell the form how long to wait').locator('.plan-num')).toHaveText('2');
    await expect(block('Tell the form how long to wait').locator('.plan-mark.planned')).toHaveCount(1);
    await expect(block('Never hardcode the limit').locator('.plan-num, .plan-mark')).toHaveCount(0);
    await expect(view.locator('.plan-head-line strong')).toHaveText('1 of 2 built');

    // Pointing at it says who built it, where and how.
    const tip = app.page.getByRole('tooltip');
    await block('Answer 429').hover();
    await expect(tip).toContainText('1Answer 429');
    await expect(tip).toContainText(`Built byPr${AGENT} · just now`);
    await expect(tip).toContainText(`Code${DEMO_FILE}, line 3`);
    await expect(tip).toContainText('HowloginLimiter +1 −1');
    await expect(tip).toContainText('Proved byNo test was named');
    const tipId = await tip.getAttribute('id');
    await expect(block('Answer 429')).toHaveAttribute('aria-describedby', tipId!);
    // The keyboard reaches it too, and Escape puts it away.
    await app.page.mouse.move(0, 0);
    await expect(tip).toHaveCount(0);
    await block('Tell the form how long to wait').focus();
    await expect(tip).toContainText(`Builds itPr${AGENT}, the task’s agent`);
    await app.page.keyboard.press('Escape');
    await expect(tip).toHaveCount(0);

    // Indicators off: every block alike, and the legend says where the rest went. The choice is kept.
    const indicators = view.getByRole('switch', { name: 'Show indicators' });
    await expect(indicators).toHaveAttribute('aria-checked', 'true');
    await indicators.click();
    await expect(chart.locator('.plan-mark')).toHaveCount(0);
    await expect(block('Answer 429')).not.toHaveCSS('border-top-color', GREEN);
    await expect(block('Tell the form how long to wait')).toHaveCSS('border-top-style', 'solid');
    await expect(view.locator('.plan-legend')).toContainText('Indicators are off. Point at a block for how it stands.');
    await app.page.reload();
    await expect(indicators).toHaveAttribute('aria-checked', 'false');
    await expect(block('Answer 429')).toBeVisible();
    await expect(chart.locator('.plan-mark')).toHaveCount(0);
    await block('Answer 429').hover();
    await expect(tip).toContainText('StandsBuilt');
    await indicators.click();
    await expect(block('Answer 429').locator('.plan-mark.built')).toHaveCount(1);
  });

  test('PL-17 blocks are picked with Shift-click, a lasso, or along the arrows; Escape lets go', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    const taskId = await newTask(app, shop.dir);
    const request = await add(core, taskId, 'Request to POST /login');
    const over = await add(core, taskId, 'Over the limit?', { kind: 'ask', after: request });
    const refuse = await add(core, taskId, 'Respond 429', { after: over, label: 'yes' });
    await add(core, taskId, 'Log it', { after: refuse });
    await add(core, taskId, 'Check the password', { after: over, label: 'no' });
    await app.showView('Plan');
    const { view, chart, block, detail, tool } = plan(app);
    const picked = view.getByRole('region', { name: 'The selected blocks' });
    const frame = chart.locator('.plan-selection');

    // Shift-click adds a block, and takes it out again.
    await block('Request to POST /login').click();
    await block('Respond 429').click({ modifiers: ['Shift'] });
    await expect(picked.getByRole('heading')).toHaveText('2 blocks selected');
    await expect(frame).toHaveText('2 blocks selected');
    await expect(block('Respond 429')).toHaveAttribute('aria-pressed', 'true');
    await block('Respond 429').click({ modifiers: ['Shift'] });
    await expect(detail.getByRole('heading')).toHaveText('Request to POST /login');
    await expect(frame).toHaveCount(0);

    // A sequence: the first block, then the last; every block on the way along the arrows.
    await tool('Sequence').click();
    await expect(view).toContainText('Sequence: click the first block, then the last.');
    await block('Request to POST /login').click();
    await expect(view).toContainText('From “Request to POST /login”: now click the last block.');
    await block('Log it').click();
    await expect(picked.getByRole('heading')).toHaveText('4 blocks selected');
    await expect(picked.locator('.plan-picked-list li')).toHaveText([
      '1Request to POST /login',
      '2Over the limit?',
      '3Respond 429',
      '4Log it',
    ]);
    await expect(frame).toHaveText('4 blocks selected · a sequence');
    // Where there is no way along the arrows, it says so.
    await block('Check the password').click();
    await block('Log it').click();
    await expect(view.getByRole('alert')).toContainText(
      'There is no way along the arrows from “Check the password” to “Log it”.',
    );
    // The pointer rests on the last block pressed, and its tip may be up by now: the first Escape
    // would put the tip away (as it should) and leave the pick. Away from the blocks first.
    await app.page.mouse.move(1, 1);
    await app.page.keyboard.press('Escape');
    await expect(detail).toContainText('No block is picked');
    await expect(frame).toHaveCount(0);

    // A lasso: what it is drawn around is picked.
    await tool('Lasso').click();
    const top = (await block('Request to POST /login').boundingBox())!;
    const question = (await block('Over the limit?').boundingBox())!;
    await app.page.mouse.move(top.x - 12, top.y - 12);
    await app.page.mouse.down();
    await app.page.mouse.move(question.x + question.width / 2, question.y + 12, { steps: 6 });
    await expect(view.locator('.plan-lasso')).toHaveCount(1);
    await app.page.mouse.up();
    await expect(picked.getByRole('heading')).toHaveText('2 blocks selected');
    await expect(frame).toHaveText('2 blocks selected · by lasso');
    await expect(picked.locator('.plan-picked-list li')).toHaveText(['1Request to POST /login', '2Over the limit?']);
    // The pointer rests on the last block pressed, and its tip may be up by now: the first Escape
    // would put the tip away (as it should) and leave the pick. Away from the blocks first.
    await app.page.mouse.move(1, 1);
    await app.page.keyboard.press('Escape');
    await expect(detail).toContainText('No block is picked');
  });

  test('PL-18 "Match with the code" proposes places by rules it says, and keeps what the user answers', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    const taskId = await newTask(app, shop.dir);
    const built = await add(core, taskId, 'Answer 429');
    await add(core, taskId, 'Set up the login limiter');
    await add(core, taskId, 'Tell the form how long to wait');
    await app.showView('Plan');
    const { view, block } = plan(app);
    await core.request('plan.build', { taskId, blockId: built });
    await app.answer('Allow this edit');
    await app.turnEnds();

    await block('Answer 429').click();
    await block('Set up the login limiter').click({ modifiers: ['Shift'] });
    await block('Tell the form how long to wait').click({ modifiers: ['Shift'] });
    await view
      .getByRole('region', { name: 'The selected blocks' })
      .getByRole('button', { name: 'Match with the code' })
      .click();
    const panel = view.getByRole('region', { name: 'Match with the code' });
    const card = (text: string) => panel.getByRole('region', { name: `Where “${text}” is in the code` });
    const tag = (text: string) => card(text).locator('.plan-match-tag');
    await expect(panel.locator('.plan-match-count')).toHaveText('3 blocks · 1, 2 and 3');

    // Built by the agent: in the code, in the lines it was built in.
    await expect(tag('Answer 429')).toHaveText('In the code');
    await expect(card('Answer 429')).toContainText(`${DEMO_FILE}, line 3 · loginLimiter`);
    await expect(card('Answer 429')).toContainText(`${AGENT} built the block in these lines.`);
    await expect(card('Answer 429').getByLabel(`The code at ${DEMO_FILE}, line 3`)).toHaveText(
      '3  limit: limits.login,',
    );
    // A name of the code made of the block's words: proposed, with the rule that found it.
    await expect(tag('Set up the login limiter')).toHaveText('The name matches');
    await expect(card('Set up the login limiter')).toContainText(`${DEMO_FILE}, lines 1 to 4 · loginLimiter`);
    await expect(card('Set up the login limiter')).toContainText('This task changed these lines.');
    // Nothing answers to the words: nothing is made up.
    await expect(tag('Tell the form how long to wait')).toHaveText('Nothing found');
    // The marks at the corners of the blocks.
    await expect(block('Answer 429').locator('.plan-code-mark.in')).toHaveCount(1);
    await expect(block('Set up the login limiter').locator('.plan-code-mark.proposed')).toHaveCount(1);
    await expect(block('Tell the form how long to wait').locator('.plan-code-mark.none')).toHaveCount(1);
    await expect(view.locator('.plan-legend > span:not(.fine)')).toHaveText([
      'In the code',
      'A place is proposed',
      'Not in the code yet',
    ]);

    // "Yes, this is it": the place is the block's.
    await card('Set up the login limiter').getByRole('button', { name: 'Yes, this is it' }).click();
    await expect(tag('Set up the login limiter')).toHaveText('In the code');
    await expect(block('Set up the login limiter').locator('.plan-code-mark.in')).toHaveCount(1);
    // "Pick another place": a file and its lines.
    await card('Tell the form how long to wait').getByRole('button', { name: 'Pick another place' }).click();
    const other = card('Tell the form how long to wait').getByRole('group', { name: 'Another place' });
    await other.getByLabel('File').fill(DEMO_FILE);
    await other.getByLabel('First line').fill('2');
    await other.getByLabel('Last line').fill('3');
    await other.getByRole('button', { name: 'Save the place' }).click();
    await expect(card('Tell the form how long to wait')).toContainText('You picked these lines.');
    await expect(card('Tell the form how long to wait')).toContainText(`${DEMO_FILE}, lines 2 to 3`);
    // "Not in the code yet", and taking that back.
    await card('Answer 429').getByRole('button', { name: 'Not in the code yet' }).click();
    await expect(tag('Answer 429')).toHaveText('Not in the code yet');
    await expect(block('Answer 429').locator('.plan-code-mark.none')).toHaveCount(1);
    await card('Answer 429').getByRole('button', { name: 'Forget what I said' }).click();
    await expect(tag('Answer 429')).toHaveText('In the code');

    // The core keeps what was said, and the tip of a block says it.
    const kept = await core.request<Kept>('plan.get', { taskId });
    expect(kept.blocks.map((one) => one.code ?? null)).toEqual([
      null,
      { place: { path: DEMO_FILE, line: 1, to: 4 }, why: 'name', name: 'loginLimiter' },
      { place: { path: DEMO_FILE, line: 2, to: 3 }, why: 'picked' },
    ]);
    await panel.getByRole('button', { name: 'Done matching' }).click();
    await expect(view.locator('.plan-code-mark')).toHaveCount(0);
    await block('Set up the login limiter').hover();
    await expect(app.page.getByRole('tooltip')).toContainText(`In the code${DEMO_FILE}, lines 1 to 4`);
  });
});

test.describe('Plan: blocks given to agents, done by the user, raced', () => {
  test.use({ twoAgents: true });

  test('PL-19 a block given to another agent is built by it; "Done by me" counts as done', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    const taskId = await newTask(app, shop.dir);
    const first = await add(core, taskId, 'Answer 429');
    const second = await add(core, taskId, 'Tell the form how long to wait', { after: first });
    await add(core, taskId, 'Log the blocked attempt', { after: second });
    await app.showView('Plan');
    const { view, block, detail, tool } = plan(app);

    // One block given to the second agent. Now that the chart has two agents, each block carries its mark.
    await expect(block('Answer 429').locator('.plan-agent-mark')).toHaveCount(0);
    await block('Answer 429').click();
    await detail.getByRole('button', { name: 'Give it to…' }).click();
    const menu = app.page.getByRole('menu', { name: 'Give the 1 block to' });
    await expect(menu.getByRole('menuitem')).toHaveText([
      `${AGENT}, the task’s agent · builds 3`,
      `${SECOND} · free now`,
    ]);
    await menu.getByRole('menuitem', { name: new RegExp(`^${SECOND}`) }).click();
    await expect(block('Answer 429').locator('.plan-agent-mark')).toHaveText('P2');
    await expect(block('Tell the form how long to wait').locator('.plan-agent-mark')).toHaveText('Pr');
    await expect(detail.locator('.plan-given')).toHaveText(
      `Built by P2 ${SECOND}: the task is handed to it for this block`,
    );
    await expect(tool('Build the next block')).toHaveAttribute('title', `Builds “Answer 429”, with ${SECOND}`);

    // Built: the task is handed to the second agent first, and it builds the block.
    await tool('Build the next block').click();
    const pane = app.page.getByRole('complementary', { name: `Conversation with ${SECOND}` });
    await expect(pane).toBeVisible();
    await pane.getByRole('button', { name: 'Allow this edit' }).click();
    await expect(pane.getByText(`${SECOND} finished this turn.`)).toBeVisible();
    await expect(block('Answer 429')).toHaveAccessibleName(/^Step: Answer 429\. Built\./);
    await block('Answer 429').hover();
    await expect(app.page.getByRole('tooltip')).toContainText(`Built byP2${SECOND}`);
    await app.page.mouse.move(0, 0);

    // "Done by me" on a sequence of two: done, counted as done, and nothing is left to build.
    await tool('Sequence').click();
    await block('Tell the form how long to wait').click();
    await block('Log the blocked attempt').click();
    const picked = view.getByRole('region', { name: 'The selected blocks' });
    await picked.getByRole('button', { name: 'Done by me' }).click();
    await expect(block('Log the blocked attempt').locator('.plan-mark.done')).toHaveCount(1);
    await expect(block('Log the blocked attempt').locator('.plan-agent-mark')).toHaveText('You');
    await expect(block('Log the blocked attempt')).toHaveAccessibleName(/Done by you\./);
    await expect(view.locator('.plan-head-line strong')).toHaveText('3 of 3 done, 2 of them by you');
    await expect(plan(app).counts).toHaveText('1 of 3 built · 2 done by you');
    await expect(planLink(app)).toHaveText(/^Plan\s*3 of 3$/);
    await expect(tool('Build the next block')).toBeDisabled();
    await picked.getByRole('button', { name: 'Not done by me' }).click();
    await expect(view.locator('.plan-head-line strong')).toHaveText('1 of 3 built');

    // The whole chart to one agent: every block that is left to build, and the built one for next time.
    await view.getByRole('button', { name: /^Give the whole chart to/ }).click();
    await app.page
      .getByRole('menu', { name: 'Give the whole chart to' })
      .getByRole('menuitem', { name: new RegExp(`^${AGENT}`) })
      .click();
    await expect
      .poll(async () => (await core.request<Kept>('plan.get', { taskId })).blocks.map((one) => one.agent))
      .toEqual(['mock', 'mock', 'mock']);
    await expect(view.getByRole('button', { name: /^Give the whole chart to/ })).toHaveText(
      `Give the whole chart toPr${AGENT}▾`,
    );
  });

  test('PL-20 "Race agents on the chart" starts the app’s race with the plan as the task', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    const taskId = await newTask(app, shop.dir);
    const first = await add(core, taskId, 'Answer 429');
    const second = await add(core, taskId, 'Tell the form how long to wait', { after: first });
    await add(core, taskId, 'Log the blocked attempt', { after: second });
    await app.showView('Plan');
    const { view, block, tool } = plan(app);

    // A part of the chart that needs work of this task cannot be raced: each agent starts from the project's code.
    await block('Tell the form how long to wait').click();
    await block('Log the blocked attempt').click({ modifiers: ['Shift'] });
    await view
      .getByRole('region', { name: 'The selected blocks' })
      .getByRole('button', { name: 'Race agents on it' })
      .click();
    const part = view.getByRole('region', { name: 'Race agents on the 2 blocks picked' });
    await part.getByRole('group', { name: 'Agents in the race' }).getByRole('checkbox', { name: SECOND }).check();
    await part.getByRole('button', { name: 'Start the race' }).click();
    await expect(part.getByRole('alert')).toContainText(
      '“Tell the form how long to wait” comes after “Answer 429”, which is not in that code: pick it too, or race the whole chart.',
    );
    await part.getByRole('button', { name: 'Cancel' }).click();

    // The whole chart: two agents at least, then the race begins and its comparison is shown.
    await tool('Race agents on the chart').click();
    const race = view.getByRole('region', { name: 'Race agents on the chart' });
    const ticks = race.getByRole('group', { name: 'Agents in the race' });
    await expect(ticks.getByRole('checkbox', { name: AGENT, exact: true })).toBeChecked();
    await race.getByRole('button', { name: 'Start the race' }).click();
    await expect(race.getByRole('alert')).toHaveText('Tick at least two agents for a race.');
    await ticks.getByRole('checkbox', { name: SECOND }).check();
    await race.getByRole('button', { name: 'Start the race' }).click();
    await expect(app.page).toHaveURL(/#\/task\/[^/]+\/compare$/);
    const tasks = await core.request<{ id: string; race: unknown; title: string }[]>('tasks.list');
    const entrants = tasks.filter((task) => task.race && task.id !== taskId);
    expect(entrants).toHaveLength(2);
    expect(entrants[0].title).toMatch(/^Build the plan of “Describe the limiter/);
  });
});

test.describe('Plan: Engineering mode', () => {
  test('PL-21 Engineering mode draws classes, interfaces, loops and links beside the flow; Simple stays as it was', async ({
    app,
    core,
    project,
  }) => {
    const shop = await project();
    const taskId = await newTask(app, shop.dir);
    const first = await add(core, taskId, 'Answer 429');
    await add(core, taskId, 'Tell the form how long to wait', { after: first });
    await app.showView('Plan');
    const { view, block, detail, tool } = plan(app);
    /** Where the second block stands from the first, and how large it is. */
    const shape = async () => {
      const one = (await block('Answer 429').boundingBox())!;
      const two = (await block('Tell the form how long to wait').boundingBox())!;
      return [two.x - one.x, two.y - one.y, two.width, two.height];
    };
    const before = await shape();

    await tool('Engineering').click();
    await expect(tool('Engineering')).toHaveAttribute('aria-pressed', 'true');
    const eng = view.getByRole('group', { name: 'The plan in Engineering mode' });
    const palette = view.getByRole('complementary', { name: 'Palette' });
    await expect(palette.getByRole('group', { name: 'Add to the structure' }).getByRole('button')).toHaveText([
      'Interface«interface»',
      'Class',
      'Abstract class«abstract»',
      'Component',
      'Outside system',
    ]);
    await expect(palette.getByRole('group', { name: 'Kinds of link' }).getByRole('button')).toHaveText([
      'Inheritanceextends',
      'Realisationimplements',
      'Compositionowns',
      'Aggregationhas',
      'Dependencyuses',
      'Callcalls',
      'Data flowpasses',
      'Async messagesends',
    ]);
    const blockIn = (text: string) => eng.getByRole('button', { name: new RegExp(`^Step: ${text}`) });
    await expect(blockIn('Answer 429')).toBeVisible();

    // A class from the palette, with its fields and methods.
    await palette.getByRole('button', { name: 'Class', exact: true }).click();
    await typeName(app, 'PasswordPolicyModal');
    const members = detail.getByLabel('Fields and methods, one to a line');
    await members.fill('save()\napplyFieldErrors(e)');
    await members.press('Tab');
    const modal = eng.getByRole('button', { name: 'Class: PasswordPolicyModal.' });
    await expect(modal.locator('.plan-el-members > span')).toHaveText(['save()', 'applyFieldErrors(e)']);

    // An interface, linked to from the class's panel.
    await palette.getByRole('button', { name: 'Interface', exact: true }).click();
    await typeName(app, 'CompanyApi');
    await modal.click();
    await detail.getByLabel('Kind of link').selectOption('call');
    await detail.getByLabel('Link it to').selectOption({ label: 'CompanyApi' });
    await detail.getByRole('button', { name: 'Link', exact: true }).click();
    await expect(detail.getByRole('group', { name: 'Its links' })).toContainText(
      'PasswordPolicyModal calls CompanyApi',
    );
    await expect(eng.locator('.plan-link.call')).toHaveCount(1);

    // Dragging from the dot of an element draws the link the palette has picked.
    await palette.getByRole('button', { name: 'Dependency', exact: true }).click();
    await expect(palette.getByRole('button', { name: 'Dependency', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    const ids = Object.fromEntries(
      (await core.request<Kept>('plan.get', { taskId })).blocks.map((one) => [one.text, one.id]),
    );
    const centre = async (locator: ReturnType<typeof eng.locator>) => {
      const box = (await locator.boundingBox())!;
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    };
    // The places are measured right before each drag: on a busy machine the chart may still be settling,
    // and a drop that missed is tried again rather than taken as an answer. The chart may have scrolled to
    // the elements just added, with the flow out of sight above them: the step is brought into sight first.
    await expect(async () => {
      const now = (await core.request<Kept>('plan.get', { taskId })).links;
      if ((now ?? []).length < 2) {
        await blockIn('Answer 429').scrollIntoViewIfNeeded();
        const from = await centre(eng.locator(`[data-handle="${ids.PasswordPolicyModal}"]`));
        const to = await centre(blockIn('Answer 429'));
        await app.page.mouse.move(from.x, from.y);
        await app.page.mouse.down();
        await app.page.mouse.move(to.x, to.y, { steps: 6 });
        await app.page.mouse.up();
      }
      expect((await core.request<Kept>('plan.get', { taskId })).links).toEqual([
        { from: ids.PasswordPolicyModal, to: ids.CompanyApi, kind: 'call', label: null },
        { from: ids.PasswordPolicyModal, to: first, kind: 'dependency', label: null },
      ]);
    }).toPass({ timeout: 20_000 });
    await expect(eng.locator('.plan-link.dependency')).toHaveCount(1);

    // A loop holds the step it repeats, and is drawn around it.
    await palette.getByRole('button', { name: 'Loop', exact: true }).click();
    await typeName(app, 'for each field');
    await blockIn('Tell the form how long to wait').click();
    await detail.getByLabel('Stands inside').selectOption({ label: 'Loop for each field' });
    const loop = eng.getByRole('button', { name: 'Loop: for each field.' });
    const holdsIt = async () => {
      const around = (await loop.boundingBox())!;
      const inner = (await blockIn('Tell the form how long to wait').boundingBox())!;
      return (
        inner.x > around.x &&
        inner.y > around.y &&
        inner.x + inner.width < around.x + around.width &&
        inner.y + inner.height < around.y + around.height
      );
    };
    await expect.poll(holdsIt).toBe(true);

    // The panel of an element says where it is in the code.
    await modal.click();
    await expect(detail.getByRole('region', { name: 'Where “PasswordPolicyModal” is in the code' })).toContainText(
      'Nothing found',
    );

    // An element is moved by dragging it, and stays where it was put.
    const at = (await modal.boundingBox())!;
    await app.page.mouse.move(at.x + 30, at.y + 12);
    await app.page.mouse.down();
    await app.page.mouse.move(at.x + 130, at.y + 92, { steps: 6 });
    await app.page.mouse.up();
    await expect
      .poll(
        async () =>
          (await core.request<Kept>('plan.get', { taskId })).blocks.find((one) => one.id === ids.PasswordPolicyModal)
            ?.pos,
      )
      .toBeTruthy();
    const moved = (await modal.boundingBox())!;
    expect(moved.x).toBeGreaterThan(at.x + 40);

    // Simple: the flow alone, laid out as before; it says what Engineering adds.
    await tool('Simple').click();
    await expect(
      view.getByRole('group', { name: 'The plan as a flow chart' }).getByRole('button', { name: /^Class/ }),
    ).toHaveCount(0);
    await expect(view).toContainText('Engineering mode adds 3 elements and 2 links beside the flow.');
    expect(await shape()).toEqual(before);

    // The mode is kept, and so is everything drawn in it.
    await view.getByRole('button', { name: 'Show them' }).click();
    await app.page.reload();
    await expect(tool('Engineering')).toHaveAttribute('aria-pressed', 'true');
    await expect(modal).toBeVisible();
    expect(Math.round((await modal.boundingBox())!.x)).toBe(Math.round(moved.x));
    await tool('Simple').click();
  });
});
