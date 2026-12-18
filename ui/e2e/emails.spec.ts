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

/** What stands where the project's own `mjml` would, for pictures: each `<mj-image>` becomes an `<img>` of the page. */
const IMAGES_MJML = `#!/bin/sh
printf '<html><head><meta name="color-scheme" content="light dark"></head><body>'
grep -o '<mj-image src="[^"]*"' "$1" | sed 's/^<mj-image /<img /; s/$/>/' | tr -d '\\n'
printf '</body></html>\\n'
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
    await expect(email.getByRole('heading', { level: 2 })).toContainText('changed by the task');
    await expect(email).toContainText('shown with its values put in · 1 KB');

    // A phone, the column mail is written for and a wide window, side by side at one scale, each as wide as it says.
    const frames = email.locator('iframe');
    await expect(frames).toHaveCount(3);
    const phone = email.frameLocator('iframe[title="welcome.html at 320, light"]');
    await expect(phone.getByRole('heading', { name: 'Welcome, {{ user.name }}' })).toBeVisible();
    await expect(phone.getByText('Here is your code: {{ code }}.')).toBeVisible();
    expect(await frames.evaluateAll((all) => all.map((frame) => (frame as HTMLIFrameElement).clientWidth))).toEqual([
      320, 600, 800,
    ]);
    await expect(email).toContainText(/all at \d+%/);
    const widths = email.getByRole('group', { name: 'Widths of the email' });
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
    await email.getByRole('switch', { name: 'Dark' }).check();
    const dark = email.frameLocator('iframe[title="welcome.html at 800, dark"]');
    await expect.poll(() => ground(dark)).toBe('rgb(17, 17, 17)');

    // Held back, no picture is drawn, as in a mail client that waits for the reader to allow them.
    await email.getByRole('switch', { name: 'Pictures' }).uncheck();
    await expect.poll(() => drawn(dark)).toBe(false);
    await expect(dark.getByRole('heading', { name: 'Welcome, {{ user.name }}' })).toBeVisible();

    // The frame runs nothing and leads nowhere: a press on a link leaves the page as it is.
    await dark.getByRole('link', { name: 'Start' }).click();
    await expect(dark.getByRole('heading', { name: 'Welcome, {{ user.name }}' })).toBeVisible();
    expect(app.page.context().pages()).toHaveLength(1);
  });

  test('EM-03 EM-04 EM-10 what mail clients do to a message is said beside it, what is filled in later is listed, and both go to the agent with the template', async ({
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
    await expect(notes.getByRole('list', { name: 'The notes' }).getByRole('listitem')).toHaveText([
      'It has a script. Mail clients take scripts out, so nothing in it runs.',
      'Its styles are in a file of their own (mail.css). Most mail clients do not fetch one: the styles belong in the message itself.',
      'Its picture has no alt. Where pictures are held back, nothing stands in their place.',
      /^It says nothing of dark: no color-scheme, and no styles for it\./,
    ]);
    await expect(notes).toContainText('2 of these break the message for a reader.');
    // What is filled in when it is sent is listed, each with a place for a value.
    const values = email.getByRole('region', { name: 'Values of the message' });
    await expect(values.getByRole('listitem')).toHaveText(['{{ name }}']);
    await expect(values.getByRole('textbox', { name: 'Value of name' })).toHaveValue('');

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

    // The file it is made from is one press away, and so is the agent, with the template and what is said of it.
    await email.getByRole('button', { name: 'Ask agent to change it' }).click();
    await expect(email.getByRole('status').filter({ hasText: 'go along with your next message' })).toBeVisible();
    await expect(app.messageBox).toBeFocused();
    await expect(app.conversation.getByRole('list', { name: 'Goes with your message' })).toContainText(
      'emails/poor.html',
    );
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
    await expect(values.getByRole('listitem')).toHaveText(["<%= link_to 'Choose a new one', @url %>"]);
    await expect(notes).toContainText('Nothing was found that mail clients are known to break.');

    await email.getByRole('button', { name: 'Open the template' }).click();
    await expect(app.tab('reset.html.erb')).toHaveAttribute('aria-selected', 'true');
  });

  test('EM-07 EM-08 EM-09 values are given for what a template fills in, and the message is shown with them inside its layout', async ({
    app,
    project,
  }) => {
    const shop = await project();
    withEmails(shop);
    const layout = [
      '<!doctype html>',
      '<html><head><meta name="color-scheme" content="light dark"><title>{{ title }}</title></head>',
      '<body>',
      '<h1>{{ title }}</h1>',
      '{% block content %}{% endblock %}',
      '{% if show_help %}<p id="help">{% trans %}Any questions?{% endtrans %}</p>{% endif %}',
      '<p>{% trans %}Sent by{% endtrans %} the shop</p>',
      '</body></html>',
      '',
    ].join('\n');
    const order = [
      '{% extends "layouts/base.html" %}',
      '{% block content %}',
      '<p>Order {{ code }}</p>',
      '<ul>{% for item in order.items %}<li>{{ item.name }}</li>{% endfor %}</ul>',
      '{% endblock %}',
      '',
    ].join('\n');
    const { view } = await openEmails(app, shop, (folder) => {
      // The layout is no email by its place: it is not listed, and is found from the template that names it.
      mkdirSync(path.join(folder, 'templates/layouts'), { recursive: true });
      mkdirSync(path.join(folder, 'templates/emails'), { recursive: true });
      writeIn(folder, 'templates/layouts/base.html', layout);
      writeIn(folder, 'templates/emails/order.html', order);
    });
    const list = view.getByRole('navigation', { name: 'The emails of the project' });
    await expect(list.getByRole('button', { name: /^order\.html/ })).toHaveAttribute('aria-current', 'true');
    await expect(list.getByRole('button', { name: /^base\.html/ })).toHaveCount(0);
    const email = view.getByRole('region', { name: 'Email' });
    await expect(email).toContainText('shown with its values put in');

    // Before any value is given: the template stands inside its layout, the marks of a translation
    // and of a condition are gone, and a place with no value stays as it is written.
    const column = email.frameLocator('iframe[title="order.html at 600, light"]');
    await expect(column.getByRole('heading', { name: '{{ title }}' })).toBeVisible();
    await expect(column.getByText('Order {{ code }}')).toBeVisible();
    await expect(column.locator('#help')).toHaveText('Any questions?');
    await expect(column.getByText('Sent by the shop')).toBeVisible();
    await expect(column.getByRole('listitem')).toHaveText(['{{ item.name }}']);
    await expect(email).toContainText('Shown inside its layout, templates/layouts/base.html.');
    const values = email.getByRole('region', { name: 'Values of the message' });
    await expect(values.getByRole('listitem')).toHaveText([
      '{{ title }}',
      /^\{% if show_help %\}/,
      '{{ code }}',
      '{% for item in order.items %}',
      '{{ item.name }}',
    ]);

    // A value is given: it stands in the message, wherever the template names it.
    const title = values.getByRole('textbox', { name: 'Value of title' });
    await title.fill('Your order <42>');
    await title.blur();
    await expect(column.getByRole('heading', { name: 'Your order <42>' })).toBeVisible();
    const code = values.getByRole('textbox', { name: 'Value of code' });
    await code.fill('4711');
    await code.blur();
    await expect(column.getByText('Order 4711')).toBeVisible();

    // The user says which way a condition goes, and how many times a part is gone through.
    const help = values.getByRole('group', { name: 'Whether show_help holds' });
    await expect(help.getByRole('button', { name: 'Yes' })).toHaveAttribute('aria-pressed', 'true');
    await help.getByRole('button', { name: 'No' }).click();
    await expect(column.locator('#help')).toHaveCount(0);
    await expect(help.getByRole('button', { name: 'No' })).toHaveAttribute('aria-pressed', 'true');
    const item = values.getByRole('textbox', { name: 'Value of item.name' });
    await item.fill('Tea');
    await item.blur();
    const times = values.getByRole('spinbutton', { name: 'How many times order.items is gone through' });
    await times.fill('3');
    await times.blur();
    await expect(column.getByRole('listitem')).toHaveText(['Tea', 'Tea', 'Tea']);

    // The template as its file has it stays one press away.
    const how = email.getByRole('group', { name: 'What the email is shown with' });
    await how.getByRole('button', { name: 'As it is written' }).click();
    await expect(email).toContainText('shown as it is written');
    await expect(column.getByText('Order {{ code }}')).toBeVisible();
    await expect(column.getByRole('heading')).toHaveCount(0);
    await expect(email).toContainText(
      'This is a part of a message: the layout that is put around it when it is sent is not shown.',
    );
    await how.getByRole('button', { name: 'Values put in' }).click();
    await expect(column.getByText('Order 4711')).toBeVisible();

    // The values are the project's: another template that names the same place has it too, and they
    // are there again when the view is left and come back to.
    await list.getByRole('button', { name: /^welcome\.html/ }).click();
    const welcome = email.frameLocator('iframe[title="welcome.html at 600, light"]');
    await expect(welcome.getByText('Your code is 4711.')).toBeVisible();
    await kinds(app).getByRole('button', { name: 'Infra', exact: true }).click();
    await kinds(app).getByRole('button', { name: 'Emails', exact: true }).click();
    await expect(welcome.getByText('Your code is 4711.')).toBeVisible();
    await expect(values.getByRole('textbox', { name: 'Value of code' })).toHaveValue('4711');

    // All of them are taken away: the places stand as they are written again.
    await values.getByRole('button', { name: 'Take all values away' }).click();
    await expect(welcome.getByText('Your code is {{ code }}.')).toBeVisible();
    await expect(values.getByRole('textbox', { name: 'Value of code' })).toHaveValue('');
    await expect(values.getByRole('button', { name: 'Take all values away' })).toHaveCount(0);
  });

  test('EM-11 what is said of a message names the line of the template each element is written on, and opens it there', async ({
    app,
    project,
  }) => {
    const shop = await project();
    withEmails(shop);
    const poor = [
      '<!doctype html>',
      '<html>',
      '<head><meta name="color-scheme" content="light dark"><link rel="stylesheet" href="mail.css"></head>',
      '<body>',
      '<h1>Your order</h1>',
      '<img src="https://cdn.example.com/hero.png" width="600">',
      '<p>Thank you</p>',
      '<img',
      '  src="https://cdn.example.com/button.png">',
      '</body>',
      '</html>',
      '',
    ].join('\n');
    const promo = [
      '<mjml>',
      '<mj-body>',
      '  <mj-text>Sale</mj-text>',
      '  <mj-image src="img/sale.png" />',
      '  <mj-image src="img/rule.png" />',
      '  <mj-image src="img/rule.png" />',
      '</mj-body>',
      '</mjml>',
      '',
    ].join('\n');
    const { view } = await openEmails(app, shop, (folder) => {
      writeIn(folder, 'emails/poor.html', poor);
      writeIn(folder, 'emails/promo.mjml', promo);
      const bin = path.join(folder, 'node_modules', '.bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(path.join(bin, 'mjml'), IMAGES_MJML);
      chmodSync(path.join(bin, 'mjml'), 0o755);
    });
    const list = view.getByRole('navigation', { name: 'The emails of the project' });
    await expect(list.getByRole('button', { name: /^poor\.html/ })).toHaveAttribute('aria-current', 'true');
    const email = view.getByRole('region', { name: 'Email' });
    const notes = email.getByRole('region', { name: 'What mail clients do to it' });
    const chips = notes.getByRole('list', { name: 'The notes' });
    await expect(chips.getByRole('listitem')).toHaveText([
      /^Its styles are in a file of their own/,
      'None of its 2 pictures has an alt. Where pictures are held back, nothing stands in their place.',
    ]);

    // The first note is on show with where the template has it: the line the element is written on.
    await expect(chips.getByRole('button', { name: /^Its styles/ })).toHaveAttribute('aria-pressed', 'true');
    await expect(notes.getByRole('list', { name: 'Where it is in the template: note 1' })).toHaveText(
      '1In the template at line 3:<head><meta name="color-scheme" content="light dark"><link rel="stylesheet" href="mail.css"></head>Open at line 3',
    );
    // Another note is picked: each picture it is about, each on its own line, a tag that runs on included.
    await chips.getByRole('button', { name: /^None of its 2 pictures/ }).click();
    const pictures = notes.getByRole('list', { name: 'Where it is in the template: note 2' }).getByRole('listitem');
    await expect(pictures).toHaveText([
      '2In the template at line 6:<img src="https://cdn.example.com/hero.png" width="600">Open at line 6',
      '2In the template at line 8:<imgOpen at line 8',
    ]);
    await pictures.nth(1).getByRole('button', { name: 'Open at line 8' }).click();
    await expect(app.tab('poor.html')).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByText('Line 8, column 1')).toBeVisible();

    // A template mjml makes into the page: an element is found in it by its address, and only when the
    // template writes that address once. Where that cannot be told, no line is made up.
    await app.showView('Preview');
    await list.getByRole('button', { name: /^promo\.mjml/ }).click();
    await expect(email).toContainText("shown by the project's mjml");
    const placed = notes.getByRole('list', { name: 'Where it is in the template: note 1' }).getByRole('listitem');
    await expect(placed).toHaveText([
      '1In the template at line 4:<mj-image src="img/sale.png" />Open at line 4',
      '1In the message (its line in the template cannot be told):<img src="img/rule.png">Open the template',
      '1In the message (its line in the template cannot be told):<img src="img/rule.png">Open the template',
    ]);
    await placed.nth(1).getByRole('button', { name: 'Open the template' }).click();
    await expect(app.tab('promo.mjml')).toHaveAttribute('aria-selected', 'true');
    await expect(app.page.getByText('Line 1, column 1')).toBeVisible();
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
    await expect(email).toContainText("shown by the project's mjml");
    await expect(
      email.frameLocator('iframe[title="news.mjml at 600, light"]').getByText('The news of May'),
    ).toBeVisible();
  });
});
