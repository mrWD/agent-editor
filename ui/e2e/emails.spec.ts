import AxeBuilder from '@axe-core/playwright';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, unique, writeIn, type App, type Project } from './support/fixtures';

const WELCOME = [
  '<!doctype html>',
  '<html>',
  '<head>',
  '<meta name="color-scheme" content="light dark">',
  '<title>Welcome</title>',
  '<style>',
  '  body { margin: 0; padding: 16px; font: 15px/1.4 sans-serif; background: rgb(255, 255, 255); color: rgb(20, 20, 20); }',
  '  @media (prefers-color-scheme: dark) { body { background: rgb(17, 17, 17); color: rgb(240, 240, 240); } }',
  '</style>',
  '</head>',
  '<body>',
  '<img id="logo" src="logo.png" alt="Shop" width="40" height="40">',
  '<h1>Welcome, {{ user.name }}</h1>',
  '<p>Your code is {{ code }}.</p>',
  '<a href="https://shop.example.com/start">Start</a>',
  '</body>',
  '</html>',
  '',
].join('\n');

const NEWS =
  '<mjml><mj-body><mj-section><mj-column><mj-text>The news of May</mj-text></mj-column></mj-section></mj-body></mjml>\n';

/** A real picture, one pixel of it: the frame has to draw it for the test to see that it came. */
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/** What stands where the project's own `mjml` would: it "makes" a page of the text of a file. */
const MJML = `#!/bin/sh
printf '<html><head><meta name="color-scheme" content="light dark"></head><body><table><tr><td>'
grep -o '<mj-text>[^<]*' "$1" | sed 's/<mj-text>//' | tr -d '\\n'
printf '</td></tr></table></body></html>\\n'
`;

/** A shop that keeps its emails next to its code: one in HTML with a picture, one as a view, one in MJML. */
function withEmails(shop: Project) {
  shop.write('emails/welcome.html', WELCOME);
  writeFileSync(path.join(shop.dir, 'emails/logo.png'), PIXEL);
  shop.write(
    'app/views/user_mailer/reset.html.erb',
    "<h1>Reset your password</h1>\n<p><%= link_to 'Choose a new one', @url %></p>\n",
  );
  shop.write('emails/news.mjml', NEWS);
  shop.git(['add', '.']);
  shop.git(['commit', '-q', '-m', 'Emails']);
}

const kinds = (app: App) =>
  app.page.getByRole('region', { name: 'Preview', exact: true }).getByRole('group', { name: 'What to preview on' });

/** A task with the Emails of the Preview on show. `change` is what the task did to its files before that. */
async function openEmails(app: App, shop: Project, change: (folder: string) => void = () => {}) {
  await app.openHome();
  const taskId = await app.createTask({ text: unique('Describe the limiter'), folder: shop.dir });
  const folder = await app.folderOf(taskId);
  change(folder);
  await app.showView('Preview');
  await kinds(app).getByRole('button', { name: 'Emails', exact: true }).click();
  return { view: app.page.getByRole('region', { name: 'Preview', exact: true }), folder };
}

test.describe('The emails of a project', () => {
  test('EM-01 EM-02 a template is shown at the widths mail is read at, in light and in dark, with its pictures or without them', async ({
    app,
    project,
  }) => {
    const shop = await project();
    withEmails(shop);
    const { view } = await openEmails(app, shop, (folder) => {
      // The task rewords one template and writes another.
      writeIn(folder, 'emails/welcome.html', WELCOME.replace('Your code is', 'Here is your code:'));
      writeIn(folder, 'emails/receipt.html', '<html><body><p>Thank you</p></body></html>\n');
    });

    // The templates the task touched come first, each with what happened to it.
    const list = view.getByRole('navigation', { name: 'The emails of the project' });
    await expect(list.getByRole('listitem')).toHaveText([
      /^receipt\.htmlemailsnew$/,
      /^welcome\.htmlemailschanged$/,
      /^reset\.html\.erbapp\/views\/user_mailer$/,
      /^news\.mjmlemails$/,
    ]);
    await list.getByRole('button', { name: /^welcome\.html/ }).click();
    const email = view.getByRole('region', { name: 'Email' });
    await expect(email.getByRole('heading', { level: 2 })).toContainText('emails/welcome.html');
    await expect(email.getByRole('heading', { level: 2 })).toContainText('shown as it is written · 1 KB');

    // A phone and the column mail is written for, side by side, each as wide as it says.
    const frames = email.locator('iframe');
    await expect(frames).toHaveCount(2);
    const phone = email.frameLocator('iframe[title="welcome.html at 320, light"]');
    await expect(phone.getByRole('heading', { name: 'Welcome, {{ user.name }}' })).toBeVisible();
    await expect(phone.getByText('Here is your code: {{ code }}.')).toBeVisible();
    expect(await frames.evaluateAll((all) => all.map((frame) => (frame as HTMLIFrameElement).clientWidth))).toEqual([
      320, 600,
    ]);
    const widths = email.getByRole('group', { name: 'Widths of the email' });
    await widths.getByRole('button', { name: /^Wide window/ }).click();
    await widths.getByRole('button', { name: /^Phone/ }).click();
    await expect(frames).toHaveCount(2);
    await expect(email.locator('iframe[title="welcome.html at 800, light"]')).toBeVisible();
    // The last width stays on: there is always a frame to look at.
    await widths.getByRole('button', { name: /^Mail column/ }).click();
    await widths.getByRole('button', { name: /^Wide window/ }).click();
    await expect(frames).toHaveCount(1);

    // The picture that lies beside the template in the project is drawn.
    const wide = email.frameLocator('iframe[title="welcome.html at 800, light"]');
    const drawn = (frame: typeof wide) =>
      frame.locator('#logo').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0);
    await expect.poll(() => drawn(wide)).toBe(true);
    const ground = (frame: typeof wide) =>
      frame.locator('body').evaluate((body) => getComputedStyle(body).backgroundColor);
    expect(await ground(wide)).toBe('rgb(255, 255, 255)');

    // Dark is the message's own dark: what its styles say for a reader whose system is dark.
    await email.getByRole('group', { name: 'Theme of the email' }).getByRole('button', { name: 'Dark' }).click();
    const dark = email.frameLocator('iframe[title="welcome.html at 800, dark"]');
    await expect.poll(() => ground(dark)).toBe('rgb(17, 17, 17)');

    // Held back, no picture is drawn, as in a mail client that waits for the reader to allow them.
    await email
      .getByRole('group', { name: 'Pictures of the email' })
      .getByRole('button', { name: 'Held back' })
      .click();
    await expect.poll(() => drawn(dark)).toBe(false);
    await expect(dark.getByRole('heading', { name: 'Welcome, {{ user.name }}' })).toBeVisible();

    // The frame runs nothing and leads nowhere: a press on a link leaves the page as it is.
    await dark.getByRole('link', { name: 'Start' }).click();
    await expect(dark.getByRole('heading', { name: 'Welcome, {{ user.name }}' })).toBeVisible();
    expect(app.page.context().pages()).toHaveLength(1);
  });

  test('EM-03 EM-04 what mail clients do to a message is said beside it, what is filled in later is listed, and both go to the agent', async ({
    app,
    project,
    browserName,
  }) => {
    const shop = await project();
    withEmails(shop);
    const poor = [
      '<html><head><link rel="stylesheet" href="mail.css"><script src="track.js"></script></head>',
      '<body><img src="https://cdn.example.com/hero.png"><p>Hello {{ name }}</p></body></html>',
      '',
    ].join('\n');
    const { view } = await openEmails(app, shop, (folder) => writeIn(folder, 'emails/poor.html', poor));
    const list = view.getByRole('navigation', { name: 'The emails of the project' });
    // The one the task wrote is first, and is the one on show.
    await expect(list.getByRole('button', { name: /^poor\.html/ })).toHaveAttribute('aria-current', 'true');
    const email = view.getByRole('region', { name: 'Email' });

    const notes = email.getByRole('region', { name: 'What mail clients do to it' });
    await expect(notes.getByRole('listitem')).toHaveText([
      'It has a script. Mail clients take scripts out, so nothing in it runs.',
      'Its styles are in a file of their own (mail.css). Most mail clients do not fetch one: the styles belong in the message itself.',
      'Its picture has no alt. Where pictures are held back, nothing stands in their place.',
      /^It says nothing of dark: no color-scheme, and no styles for it\./,
    ]);
    await expect(notes).toContainText('2 of these break the message for a reader.');
    await expect(email.getByRole('region', { name: 'Filled in when it is sent' }).getByRole('listitem')).toHaveText([
      '{{ name }}',
    ]);

    // The view passes the rules people who use a screen reader depend on. (The markup is the same in every engine.)
    if (browserName === 'chromium') {
      const found = await new AxeBuilder({ page: app.page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
        .exclude('.xterm')
        .exclude('.cm-editor')
        // What stands inside a frame is the project's own template, not the editor's page.
        .exclude('.emails-frame iframe')
        .analyze();
      expect(
        found.violations.flatMap((rule) =>
          rule.nodes.map((node) => `${rule.id}: ${rule.help} — ${node.target.join(' ')}`),
        ),
      ).toEqual([]);
    }

    await email.getByRole('button', { name: 'Show it to the agent' }).click();
    await expect(email).toContainText('It goes along with your next message.');
    const card = app.conversation.getByRole('region', { name: 'From the preview: the email emails/poor.html' });
    await expect(card).toContainText('It is shown as it is written and weighs 1 KB.');
    await expect(card).toContainText(
      '- Look twice: It has a script. Mail clients take scripts out, so nothing in it runs.',
    );
    await expect(card).toContainText('Filled in when it is sent, and shown as written: {{ name }}');

    // A view of a mailer is a part of a message: said so, and not asked about the dark.
    await list.getByRole('button', { name: /^reset\.html\.erb/ }).click();
    await expect(email).toContainText(
      'This is a part of a message: the layout that is put around it when it is sent is not shown.',
    );
    await expect(email.getByRole('region', { name: 'Filled in when it is sent' })).toContainText(
      "<%= link_to 'Choose a new one', @url %>",
    );
    await expect(notes).toContainText('Nothing was found that mail clients are known to break.');
  });

  test('EM-05 EM-06 MJML is shown through the project’s own mjml and says what it needs without it; a project without emails is not offered them', async ({
    app,
    project,
  }) => {
    // A project that has no emails has no Emails among the things to look at.
    const plain = await project();
    await app.openHome();
    await app.createTask({ text: unique('Describe the limiter'), folder: plain.dir });
    await app.showView('Preview');
    await expect(kinds(app).getByRole('button', { name: 'Infra', exact: true })).toBeVisible();
    await expect(kinds(app).getByRole('button', { name: 'Emails', exact: true })).toHaveCount(0);

    const shop = await project();
    withEmails(shop);
    const { view, folder } = await openEmails(app, shop);
    await view
      .getByRole('navigation', { name: 'The emails of the project' })
      .getByRole('button', { name: /^news\.mjml/ })
      .click();
    const email = view.getByRole('region', { name: 'Email' });
    await expect(email.getByRole('status')).toHaveText(
      "This is MJML, which is not HTML yet. It is made into HTML by the project's own mjml, and the project has none installed: install the packages of the project (mjml among them), then look again.",
    );
    await expect(email.locator('iframe')).toHaveCount(0);

    // The packages are installed: the next look shows the page mjml made.
    const bin = path.join(folder, 'node_modules', '.bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, 'mjml'), MJML);
    chmodSync(path.join(bin, 'mjml'), 0o755);
    await kinds(app).getByRole('button', { name: 'Infra', exact: true }).click();
    await kinds(app).getByRole('button', { name: 'Emails', exact: true }).click();
    await expect(email.getByRole('heading', { level: 2 })).toContainText("shown by the project's mjml");
    await expect(
      email.frameLocator('iframe[title="news.mjml at 600, light"]').getByText('The news of May'),
    ).toBeVisible();
  });
});
