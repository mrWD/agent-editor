import { describe, expect, it } from 'vitest';
import { canPaste, copyText, readClipboard } from './clipboard';

/** A core that answers a request for the clipboard and notes what it was asked. */
function coreThatHolds(text: string | null) {
  const asked: { method: string; params: Record<string, unknown> }[] = [];
  const request = <T>(method: string, params: Record<string, unknown>) => {
    asked.push({ method, params });
    return Promise.resolve({ text } as T);
  };
  return { asked, request };
}

describe('"Paste" in a menu', () => {
  it('is offered in the desktop app whatever its web view allows', () => {
    expect(canPaste({ key: 'abc' }, undefined)).toBe(true);
    expect(canPaste({ key: 'abc' }, {})).toBe(true);
  });

  it('is offered in a browser that lets a page ask for the clipboard, and left out in one that does not', () => {
    expect(canPaste(null, { readText: () => Promise.resolve('') })).toBe(true);
    expect(canPaste(null, {})).toBe(false);
    expect(canPaste(null, undefined)).toBe(false);
  });
});

describe('reading the clipboard', () => {
  it('asks the app, not the web view, inside the desktop app: nothing is put to the user', async () => {
    const core = coreThatHolds('limit: 5,');
    const web = {
      readText: () => {
        throw new Error('the web view must not be asked');
      },
    };
    expect(await readClipboard({ key: 'abc' }, core.request, web)).toBe('limit: 5,');
    expect(core.asked).toEqual([{ method: 'clipboard.read', params: { key: 'abc' } }]);
  });

  it('gives an empty text when the clipboard holds none', async () => {
    expect(await readClipboard({ key: 'abc' }, coreThatHolds(null).request)).toBe('');
  });

  it('passes on what the core says when the app could not read it', async () => {
    const refuses = () => Promise.reject(new Error('Only the desktop app can read the clipboard.'));
    await expect(readClipboard({ key: 'abc' }, refuses)).rejects.toThrow('Only the desktop app');
  });

  it("uses the browser's own way in a browser, and asks no core", async () => {
    const core = coreThatHolds('from the core');
    expect(await readClipboard(null, core.request, { readText: () => Promise.resolve('from the browser') })).toBe(
      'from the browser',
    );
    expect(core.asked).toEqual([]);
  });

  it('tells the user to use the keyboard when the browser says no', async () => {
    const refused = { readText: () => Promise.reject(new DOMException('denied', 'NotAllowedError')) };
    await expect(readClipboard(null, coreThatHolds('x').request, refused)).rejects.toThrow(
      'The browser did not let the clipboard be read. Paste with the keyboard.',
    );
    await expect(readClipboard(null, coreThatHolds('x').request, {})).rejects.toThrow('Paste with the keyboard.');
  });
});

describe('copying', () => {
  it("writes through the browser's clipboard", async () => {
    const written: string[] = [];
    const through: string[] = [];
    await copyText(
      'src/app.ts',
      {
        writeText: (text) => {
          written.push(text);
          return Promise.resolve();
        },
      },
      (text) => {
        through.push(text);
        return true;
      },
    );
    expect(written).toEqual(['src/app.ts']);
    expect(through).toEqual([]);
  });

  it('goes the other way when the clipboard refuses or is not there', async () => {
    const through: string[] = [];
    const other = (text: string) => {
      through.push(text);
      return true;
    };
    await copyText('one', { writeText: () => Promise.reject(new Error('no')) }, other);
    await copyText('two', undefined, other);
    expect(through).toEqual(['one', 'two']);
  });

  it('says so when nothing worked, so "Copy" never fails without a word', async () => {
    await expect(copyText('x', undefined, () => false)).rejects.toThrow('Could not copy.');
  });
});
