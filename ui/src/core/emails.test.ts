import { describe, expect, it } from 'vitest';
import {
  askHolds,
  askTimes,
  emailDangers,
  emailFolder,
  emailForAgent,
  emailInTheme,
  emailName,
  emailOnShow,
  emailPage,
  emailShown,
  frameHeightFor,
  framesScale,
  givenWords,
  noteOnShow,
  readEmail,
  readEmailList,
  SMALLEST_SCALE,
  weightWords,
  type Email,
} from './emails';

describe('the emails of a project', () => {
  it('draws the frames down to one scale, so all of them stand side by side', () => {
    expect(framesScale([320, 600, 800], 900, 14)).toBe(0.5);
    expect(framesScale([320, 600], 2000, 14)).toBe(1);
    // Smaller than a third, a message cannot be read: the row scrolls instead.
    expect(framesScale([320, 600, 800], 300, 14)).toBe(SMALLEST_SCALE);
    expect(framesScale([], 900, 14)).toBe(1);
    expect(framesScale([600], 0, 14)).toBe(1);
  });

  it('reads the list the core gives, and nothing it did not say', () => {
    const list = readEmailList({
      templates: [
        { path: 'emails/welcome.html', kind: 'html', change: 'modified' },
        { path: 'emails/news.mjml', kind: 'mjml', change: null },
        { path: 'emails/odd.hbs', kind: 'of its own', change: 'deleted' },
        { kind: 'html' },
        null,
      ],
      more: 2,
      note: null,
    });
    expect(list).toEqual({
      templates: [
        { path: 'emails/welcome.html', kind: 'html', change: 'modified' },
        { path: 'emails/news.mjml', kind: 'mjml', change: null },
        { path: 'emails/odd.hbs', kind: 'html', change: null },
      ],
      more: 2,
      note: null,
    });
    expect(readEmailList(null)).toEqual({ templates: [], more: 0, note: null });
    expect(readEmailList({ note: 'No base branch.', more: -3 })).toEqual({
      templates: [],
      more: 0,
      note: 'No base branch.',
    });
  });

  it('shows the template that was picked while it is listed, and the first one otherwise', () => {
    const list = readEmailList({ templates: [{ path: 'a.mjml' }, { path: 'emails/b.html' }] });
    expect(emailOnShow(list, 'emails/b.html')).toBe('emails/b.html');
    expect(emailOnShow(list, 'emails/gone.html')).toBe('a.mjml');
    expect(emailOnShow(list, null)).toBe('a.mjml');
    expect(emailOnShow(readEmailList(null), 'a.mjml')).toBeNull();
    expect(emailOnShow(null, null)).toBeNull();
    expect([emailName('emails/orders/shipped.html'), emailFolder('emails/orders/shipped.html')]).toEqual([
      'shipped.html',
      'emails/orders',
    ]);
    expect([emailName('news.mjml'), emailFolder('news.mjml')]).toEqual(['news.mjml', '']);
  });

  it('reads one template, and never leaves an empty place where the page would be', () => {
    const email = readEmail({
      path: 'emails/welcome.html',
      kind: 'html',
      html: '<p>Hi</p>',
      needs: null,
      made: 'as it is written',
      bytes: 2100,
      notes: [
        {
          kind: 'script',
          text: 'It has a script.',
          danger: true,
          spots: [{ line: 3, text: '<script src="t.js">' }, { line: null, text: '<script>' }, { line: 0 }, 'x'],
        },
        { kind: 'alt' },
        null,
      ],
      places: ['{{ name }}', 7],
      part: true,
    });
    expect(email).toEqual({
      path: 'emails/welcome.html',
      kind: 'html',
      html: '<p>Hi</p>',
      needs: null,
      made: 'as it is written',
      bytes: 2100,
      notes: [
        {
          kind: 'script',
          text: 'It has a script.',
          danger: true,
          spots: [
            { line: 3, text: '<script src="t.js">' },
            { line: null, text: '<script>' },
          ],
        },
      ],
      places: ['{{ name }}'],
      part: true,
      filled: null,
    });
    expect(emailDangers(email)).toBe(1);
    expect(readEmail({ path: 'a.mjml', kind: 'mjml', html: null, needs: 'It needs mjml.' }).needs).toBe(
      'It needs mjml.',
    );
    expect(readEmail({ path: 'a.mjml', html: null }).needs).toBe('This template could not be shown.');
    expect(weightWords(2100)).toBe('3 KB');
    expect(weightWords(0)).toBe('1 KB');
    expect(weightWords(102 * 1024)).toBe('102 KB');
  });

  it('reads the message with its values put in, and shows it unless the template is asked for', () => {
    const email = readEmail({
      path: 'emails/order.html',
      html: '{% extends "base.html" %}{{ title }}',
      part: true,
      filled: {
        html: '<html><body>Your order</body></html>',
        asks: [
          { key: 'title', kind: 'text', written: '{{ title }}', value: 'Your order' },
          { key: 'paid', kind: 'yes', written: '{% if paid %}', value: null },
          { key: 'items', kind: 'times', written: '{% for item in items %}', value: '3' },
          { key: 'block content', kind: 'of its own', value: 7 },
          { kind: 'text' },
          null,
        ],
        layout: 'templates/base.html',
        left: ['{% now "Y" %}', 7],
        part: false,
      },
    });
    expect(email.filled).toEqual({
      html: '<html><body>Your order</body></html>',
      asks: [
        { key: 'title', kind: 'text', written: '{{ title }}', value: 'Your order' },
        { key: 'paid', kind: 'yes', written: '{% if paid %}', value: null },
        { key: 'items', kind: 'times', written: '{% for item in items %}', value: '3' },
        { key: 'block content', kind: 'text', written: 'block content', value: null },
      ],
      layout: 'templates/base.html',
      left: ['{% now "Y" %}'],
      part: false,
    });
    expect(emailShown(email, 'filled')).toEqual({
      html: '<html><body>Your order</body></html>',
      part: false,
      filled: true,
    });
    expect(emailShown(email, 'written')).toEqual({
      html: '{% extends "base.html" %}{{ title }}',
      part: true,
      filled: false,
    });
    // A template that fills nothing in is the same either way, and one with no page has nothing put in.
    const plain = readEmail({ path: 'a.html', html: '<p>Hi</p>' });
    expect(emailShown(plain, 'filled')).toEqual({ html: '<p>Hi</p>', part: false, filled: false });
    expect(readEmail({ path: 'a.mjml', html: null, filled: { html: '<p>x</p>' } }).filled).toBeNull();
    expect(readEmail({ path: 'a.html', html: '<p>Hi</p>', filled: { asks: [] } }).filled).toBeNull();
  });

  it('takes a condition to hold until the user says it does not, and a repeated part to be shown once', () => {
    const ask = (value: string | null) => ({ key: 'x', kind: 'yes' as const, written: '{% if x %}', value });
    expect(askHolds(ask(null))).toBe(true);
    expect(askHolds(ask('yes'))).toBe(true);
    expect(askHolds(ask('Ann'))).toBe(true);
    for (const no of ['no', 'No', ' false ', '0', 'off', 'none', '']) expect(askHolds(ask(no)), no).toBe(false);
    expect(givenWords([ask(null)])).toBe('1 place, none with a value');
    expect(givenWords([ask('no'), ask(null), ask('x')])).toBe('3 places, 2 with a value');
    expect(askTimes(ask(null))).toBe(1);
    expect(askTimes(ask('3'))).toBe(3);
    expect(askTimes(ask('0'))).toBe(0);
    expect(askTimes(ask('900'))).toBe(20);
    expect(askTimes(ask('-2'))).toBe(1);
    expect(askTimes(ask('many'))).toBe(1);
  });

  it('puts what the frame needs into the page after the doctype, never before it', () => {
    const base = '<base target="_blank">';
    const held = `${base}<meta http-equiv="Content-Security-Policy" content="img-src 'none'">`;
    expect(emailPage('<!doctype html><html><head><title>x</title></head><body></body></html>', true)).toBe(
      `<!doctype html><html><head>${base}<title>x</title></head><body></body></html>`,
    );
    expect(emailPage('<!DOCTYPE html>\n<HTML lang="en">\n<HEAD data-x="1">\n</HEAD></HTML>', false)).toBe(
      `<!DOCTYPE html>\n<HTML lang="en">\n<HEAD data-x="1">${held}\n</HEAD></HTML>`,
    );
    // No head: after the html tag; no html tag: after the doctype; a part of a message: in front.
    expect(emailPage('<!doctype html><html><body></body></html>', true)).toBe(
      `<!doctype html><html>${base}<body></body></html>`,
    );
    expect(emailPage('<!doctype html><p>Hi</p>', true)).toBe(`<!doctype html>${base}<p>Hi</p>`);
    expect(emailPage('<h1>Hi</h1>', false)).toBe(`${held}<h1>Hi</h1>`);
    // "<header>" is not the head of a page.
    expect(emailPage('<header>Shop</header>', true)).toBe(`${base}<header>Shop</header>`);
  });

  it('answers what a page asks about the theme of the system, for the theme on show', () => {
    const page = [
      '<meta name="color-scheme" content="light dark">',
      "<META content='dark light' NAME='supported-color-schemes'>",
      '<meta name="viewport" content="width=device-width">',
      '<style>:root { color-scheme: light dark; } @media (prefers-color-scheme: dark) { p { color: white } }',
      '@media ( prefers-color-scheme : LIGHT ) and (min-width: 400px) { p { color: black } }</style>',
      '<p style="color-scheme: light dark">Hi</p>',
    ].join('\n');
    expect(emailInTheme(page, 'dark')).toBe(
      [
        '<meta name="color-scheme" content="dark">',
        "<META content='dark' NAME='supported-color-schemes'>",
        '<meta name="viewport" content="width=device-width">',
        '<style>:root { color-scheme: dark; } @media (min-width: 0px) { p { color: white } }',
        '@media (max-width: 0px) and (min-width: 400px) { p { color: black } }</style>',
        '<p style="color-scheme: dark">Hi</p>',
      ].join('\n'),
    );
    expect(emailInTheme(page, 'light')).toContain('@media (max-width: 0px) { p { color: white } }');
    expect(emailInTheme(page, 'light')).toContain('<meta name="color-scheme" content="light">');
    // A message that chose one, or says nothing of it, is left as it is.
    const only = '<meta name="color-scheme" content="light"><style>:root { color-scheme: dark }</style><p>Hi</p>';
    expect(emailInTheme(only, 'dark')).toBe(only);
    expect(emailInTheme('<p>Hi</p>', 'dark')).toBe('<p>Hi</p>');
    // The page of a frame is the page in its theme.
    expect(emailPage('<style>@media (prefers-color-scheme: dark) { p {} }</style>', true, 'dark')).toBe(
      '<base target="_blank"><style>@media (min-width: 0px) { p {} }</style>',
    );
  });

  it('gives a frame the height of its page, within reason', () => {
    expect(frameHeightFor(612.4)).toBe(613);
    expect(frameHeightFor(20)).toBe(160);
    expect(frameHeightFor(90_000)).toBe(4000);
    expect(frameHeightFor(0)).toBe(480);
    expect(frameHeightFor(Number.NaN)).toBe(480);
  });

  it('says a message to the agent in words, with what deserves a second look said so', () => {
    const email: Email = {
      path: 'emails/welcome.html',
      kind: 'html',
      html: '<p>Hi</p>',
      needs: null,
      made: 'as it is written',
      bytes: 2100,
      notes: [
        {
          kind: 'script',
          text: 'It has a script. Mail clients take scripts out.',
          danger: true,
          spots: [{ line: 4, text: '<script src="t.js">' }],
        },
        {
          kind: 'paths',
          text: '1 picture is named by a path (`logo.png`).',
          danger: false,
          spots: [
            { line: 9, text: '<img src="logo.png">' },
            { line: null, text: '<img src="logo.png">' },
            { line: 12, text: '<img src="logo.png">' },
          ],
        },
        { kind: 'dark', text: 'It says nothing of dark.', danger: false, spots: [] },
      ],
      places: ['{{ user.name }}', '{{ code }}'],
      part: false,
      filled: null,
    };
    expect(emailForAgent(email)).toEqual({
      title: 'the email emails/welcome.html',
      text: [
        'About the email template emails/welcome.html, read from the file. Nothing was sent, and no mail client was asked.',
        '',
        'It is shown as it is written and weighs 3 KB.',
        '',
        'What mail clients are known to do to it:',
        '- Look twice: It has a script. Mail clients take scripts out. (in the template at line 4)',
        '- 1 picture is named by a path (logo.png). (in the template at lines 9, 12)',
        '- It says nothing of dark.',
        '',
        'Filled in when it is sent, and shown as written: {{ user.name }}, {{ code }}',
      ].join('\n'),
    });
    // The places of a note in the template: the one picked, else the first that has any.
    expect(noteOnShow(email, null)?.kind).toBe('script');
    expect(noteOnShow(email, 'paths')?.kind).toBe('paths');
    expect(noteOnShow(email, 'dark')?.kind).toBe('script');
    expect(noteOnShow({ ...email, notes: [email.notes[2]!] }, null)).toBeNull();
    const clean = emailForAgent({ ...email, notes: [], places: [], part: true }).text;
    expect(clean).toContain('It is a part of a message: the layout that is put around it was not looked at.');
    expect(clean).toContain('By rule, nothing was found that mail clients are known to break.');
    const none = emailForAgent({ ...email, html: null, needs: 'It needs mjml.', notes: [], places: [] }).text;
    expect(none).toContain('It could not be shown: It needs mjml.');
    expect(none).not.toContain('By rule');
  });
});
