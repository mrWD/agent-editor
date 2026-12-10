import { describe, expect, it } from 'vitest';
import { generalItems, leavesApp, type Clicked } from './general';

const nothing: Clicked = { selected: '', link: null, code: null };

describe('what a right click offers anywhere', () => {
  it('is nothing where nothing is selected and nothing is linked', () => {
    expect(generalItems(nothing)).toEqual([]);
  });

  it('copies the selected text, so copying stays possible without the menu of the system', () => {
    const copied: string[] = [];
    const items = generalItems({ ...nothing, selected: 'five attempts a minute' }, (text) => copied.push(text));
    expect(items.map((item) => [item.group, item.label, item.keys])).toEqual([['clipboard', 'Copy', 'Mod+C']]);
    items[0]!.run();
    expect(copied).toEqual(['five attempts a minute']);
  });

  it('opens a link out of the app and copies it', () => {
    const done: string[] = [];
    const items = generalItems(
      { ...nothing, link: { href: 'https://example.com/pull/7', open: () => done.push('opened') } },
      (text) => done.push(`copied ${text}`),
    );
    expect(items.map((item) => item.label)).toEqual(['Open the link in the browser', 'Copy the link']);
    for (const item of items) item.run();
    expect(done).toEqual(['opened', 'copied https://example.com/pull/7']);
  });

  it('copies a block of code whole, next to the selection inside it', () => {
    const copied: string[] = [];
    const items = generalItems({ selected: 'limit', link: null, code: 'limit: 5,\nwindowMs: 60000,' }, (text) =>
      copied.push(text),
    );
    expect(items.map((item) => item.label)).toEqual(['Copy', 'Copy the code block']);
    items[1]!.run();
    expect(copied).toEqual(['limit: 5,\nwindowMs: 60000,']);
  });

  it('counts a web page or a mail address as leaving the app, and nothing else', () => {
    expect(leavesApp('https://example.com')).toBe(true);
    expect(leavesApp('http://localhost:5173/')).toBe(true);
    expect(leavesApp('mailto:someone@example.com')).toBe(true);
    expect(leavesApp('#/task/7/code')).toBe(false);
    expect(leavesApp('javascript:alert(1)')).toBe(false);
    expect(leavesApp('file:///etc/passwd')).toBe(false);
  });
});
