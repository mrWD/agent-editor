import { describe, expect, it } from 'vitest';
// The script the core adds to every page, as the text it is.
import script from '../../../crates/core/src/preview_page.js?raw';
import {
  actionWords,
  APP_NEEDS_IDB,
  mirrorWay,
  nativeWords,
  readAction,
  readNativeTarget,
  standingLine,
  stepLine,
  type MirrorStep,
} from './mirror';

/**
 * The part of the page's script that describes an element in one frame and finds it in another.
 * It is read from the script the core adds to every page, and run here on elements of our own.
 */
type Kit = {
  describe: (el: Fake, list: Fake[]) => Record<string, unknown> | null;
  find: (desc: unknown, list: Fake[], byId?: (id: string) => Fake | null) => { el: Fake | null; why?: string };
};
const kitText = script.slice(script.indexOf('// mirror-kit:start'), script.indexOf('// mirror-kit:end'));
const kit = new Function(`${kitText}\nreturn aeMirrorKit();`)() as Kit;

/** An element as the kit reads one: a tag, attributes, text, a parent, and the labels of a field. */
type Fake = {
  tagName: string;
  attrs: Record<string, string>;
  kids: (Fake | string)[];
  parentElement: Fake | null;
  labels?: { textContent: string }[];
  readonly textContent: string;
  getAttribute(name: string): string | null;
  querySelector(selector: string): Fake | null;
};

function el(tag: string, attrs: Record<string, string> = {}, kids: (Fake | string)[] = []): Fake {
  const made: Fake = {
    tagName: tag.toUpperCase(),
    attrs,
    kids,
    parentElement: null,
    get textContent(): string {
      return kids.map((kid) => (typeof kid === 'string' ? kid : kid.textContent)).join(' ');
    },
    getAttribute: (name) => (name in attrs ? attrs[name]! : null),
    // Only what the kit asks: the first heading or legend inside.
    querySelector(): Fake | null {
      for (const kid of kids) {
        if (typeof kid === 'string') continue;
        if (/^(LEGEND|H[1-6])$/.test(kid.tagName) || kid.attrs.role === 'heading') return kid;
        const deeper = kid.querySelector('');
        if (deeper) return deeper;
      }
      return null;
    },
  };
  for (const kid of kids) if (typeof kid !== 'string') kid.parentElement = made;
  return made;
}

/** Every element under one, itself first: what a page would list as could be acted on. */
function all(root: Fake): Fake[] {
  return [root, ...root.kids.flatMap((kid) => (typeof kid === 'string' ? [] : all(kid)))];
}

/** A row of the settings page: a title, and an Edit button, as many pages have three of. */
const row = (title: string, extra: Record<string, string> = {}) =>
  el('section', {}, [el('h3', {}, [title]), el('button', { type: 'button', ...extra }, ['Edit'])]);

describe('finding the element of one frame in another', () => {
  it('finds an Edit button by the part of the page it stands in, whatever the order there', () => {
    const lead = el('main', {}, [row('Password policy'), row('Two-factor sign-in'), row('Session length')]);
    // The other frame, at another width, puts the parts in another order.
    const follow = el('main', {}, [row('Session length'), row('Password policy'), row('Two-factor sign-in')]);
    const pressed = all(lead).filter((one) => one.tagName === 'BUTTON')[0]!;
    const desc = kit.describe(pressed, all(lead));
    expect(desc).toMatchObject({ role: 'button', name: 'Edit', context: 'Password policy', by: 'role' });
    const found = kit.find(desc, all(follow)).el!;
    expect(found.parentElement!.textContent).toContain('Password policy');
  });

  it('takes a test id first, and a label with its role', () => {
    const lead = el('div', {}, [
      el('button', { 'data-testid': 'save' }, ['Save']),
      el('button', { 'aria-label': 'Close the dialog' }, ['×']),
    ]);
    const follow = el('div', {}, [
      el('button', { 'aria-label': 'Close the dialog' }, ['×']),
      el('button', { 'data-testid': 'save' }, ['Save changes']),
    ]);
    const [save, close] = all(lead).slice(1);
    expect(kit.find(kit.describe(save!, all(lead)), all(follow)).el!.attrs['data-testid']).toBe('save');
    expect(kit.find(kit.describe(close!, all(lead)), all(follow)).el!.attrs['aria-label']).toBe('Close the dialog');
  });

  it('finds a field by its label, and by its name when it has no label', () => {
    const labelled = (text: string) => {
      const field = el('input', { type: 'number' });
      field.labels = [{ textContent: text }];
      return field;
    };
    const lead = el('form', {}, [labelled('Minimum length'), el('input', { name: 'email', type: 'email' })]);
    const follow = el('form', {}, [el('input', { name: 'email', type: 'email' }), labelled('Minimum length')]);
    const [length, email] = all(lead).slice(1);
    expect(kit.find(kit.describe(length!, all(lead)), all(follow)).el!.labels![0]!.textContent).toBe('Minimum length');
    expect(kit.find(kit.describe(email!, all(lead)), all(follow)).el!.attrs.name).toBe('email');
  });

  it('uses an id that lasts, and not one a framework numbered', () => {
    const lead = el('div', {}, [el('button', { id: 'submit' }, ['Go']), el('button', { id: ':r3:' }, ['Stop'])]);
    const other = el('button', { id: 'submit' }, ['Go on']);
    const byId = (id: string) => (id === 'submit' ? other : null);
    const [go, stop] = all(lead).slice(1);
    expect(kit.find(kit.describe(go!, all(lead)), [], byId).el).toBe(other);
    expect(kit.describe(stop!, all(lead))).toMatchObject({ id: '', role: 'button', name: 'Stop' });
  });

  it('says in a few words what is not there, and never guesses by place', () => {
    const lead = el('div', {}, [el('button', {}, ['Delete account'])]);
    const follow = el('div', {}, [el('button', {}, ['Keep account'])]);
    const desc = kit.describe(all(lead)[1]!, all(lead));
    expect(kit.find(desc, all(follow))).toEqual({ el: null, why: 'no such button' });
    expect(kit.find(null, all(follow))).toEqual({ el: null, why: 'nothing to find it by' });
    // An element with nothing to be found by is not told at all.
    expect(kit.describe(all(el('div', {}, [el('span', {}, ['text'])]))[1]!, [])).toBeNull();
  });

  it('of two the same in one part, takes the one at the same place among them', () => {
    const list = () => el('ul', {}, [el('a', { href: '/a' }, ['More']), el('a', { href: '/b' }, ['More'])]);
    const lead = list();
    const desc = kit.describe(all(lead)[2]!, all(lead));
    expect(desc).toMatchObject({ role: 'link', index: 1 });
    expect(kit.find(desc, all(list())).el!.attrs.href).toBe('/b');
  });
});

describe('what the frame that leads tells', () => {
  const target = { role: 'button', name: 'Edit', context: 'Password policy', tag: 'button' };

  it('is read only when it is an action on something that can be found', () => {
    expect(readAction({ kind: 'click', target })).toMatchObject({ kind: 'click', target: { name: 'Edit', index: 0 } });
    expect(readAction({ kind: 'check', target, checked: true })).toMatchObject({ checked: true });
    expect(readAction({ kind: 'route', path: '/settings/security' })).toEqual({
      kind: 'route',
      path: '/settings/security',
    });
    expect(readAction({ kind: 'route', path: 'https://elsewhere.example' })).toBeNull();
    expect(readAction({ kind: 'click', target: { tag: 'div' } })).toBeNull();
    expect(readAction({ kind: 'hover', target })).toBeNull();
    expect(readAction(null)).toBeNull();
  });

  it('is put into words without what was typed', () => {
    const read = (raw: unknown) => actionWords(readAction(raw)!);
    expect(read({ kind: 'click', target })).toBe('Clicked Edit on Password policy');
    expect(read({ kind: 'input', target: { role: 'textbox', name: 'Password', tag: 'input' }, value: 'secret' })).toBe(
      'Typed in Password',
    );
    expect(read({ kind: 'check', target: { role: 'checkbox', name: 'A digit', tag: 'input' }, checked: false })).toBe(
      'Unticked A digit',
    );
    expect(read({ kind: 'submit', target: { field: 'policy', tag: 'form' } })).toBe('Sent policy');
    expect(read({ kind: 'route', path: '/members' })).toBe('Went to /members');
  });
});

describe('how the frames that follow did', () => {
  const step = (answers: MirrorStep['answers'], late: string[] = []): MirrorStep => ({
    seq: 1,
    at: 0,
    words: 'Clicked Edit',
    asked: ['w:320', 'w:768', 'w:1600'],
    answers,
    late,
  });
  const names: Record<string, string> = { 'w:320': 'Phone 320', 'w:768': 'Tablet 768', 'w:1600': 'Wide 1600' };
  const nameOf = (key: string) => names[key] ?? key;

  it('counts the frames that repeated it and names those that could not', () => {
    const now = step({ 'w:320': { ok: true }, 'w:768': { ok: false, why: 'no such button' } });
    expect(stepLine(now, nameOf)).toEqual({ repeated: 'repeated on 1 of 3', problems: ['Tablet 768: no such button'] });
    // A frame that has not answered is waited for, and then said not to have.
    expect(stepLine({ ...now, late: ['w:320', 'w:768', 'w:1600'] }, nameOf).problems).toEqual([
      'Tablet 768: no such button',
      'Wide 1600: did not answer',
    ]);
    // A device has longer: while its time is not over, it is not said to be late.
    const device = step({ 'w:320': { ok: true } });
    expect(stepLine({ ...device, asked: ['w:320', 'ios:AAAA'], late: ['w:320'] }, nameOf).problems).toEqual([]);
    expect(stepLine({ ...device, asked: ['w:320', 'ios:AAAA'], late: ['w:320', 'ios:AAAA'] }, nameOf).problems).toEqual(
      ['ios:AAAA: did not answer'],
    );
    expect(stepLine({ ...now, asked: [] }, nameOf).repeated).toBe('no frame follows');
  });

  it('says who leads and who follows', () => {
    expect(standingLine('Phone 320', ['Tablet 768', 'Laptop 1024'], ['Wide 1600'])).toBe(
      'Phone 320 leads · 2 follow · Wide 1600 does not',
    );
    expect(standingLine('Phone 320', ['Tablet 768'], [])).toBe('Phone 320 leads · 1 follows');
    expect(standingLine(null, [], [])).toBe('Pick a frame to lead');
  });
});

describe('a device in the Mirror', () => {
  const device = {
    family: 'iPhone',
    browser: true,
    kind: 'ios' as const,
    shows: 'address' as const,
    app: false,
    touch: false,
  };

  it('takes part through the page on it, through an app of its own, or says why not', () => {
    expect(mirrorWay(device)).toEqual({ by: 'page' });
    // A page needs no idb: the script on it does the work.
    expect(mirrorWay({ ...device, kind: 'android', family: 'Android' })).toEqual({ by: 'page' });
    expect(mirrorWay({ ...device, shows: 'build', app: true, touch: true })).toEqual({ by: 'app' });
    expect(mirrorWay({ ...device, shows: 'build', app: true, touch: false })).toEqual({
      by: 'none',
      why: APP_NEEDS_IDB,
    });
    expect(mirrorWay({ ...device, kind: 'android', shows: 'build', app: true, touch: true })).toEqual({ by: 'app' });
    expect(mirrorWay({ ...device, shows: 'build', app: false, touch: true }).by).toBe('none');
    // A watch is left out, with its reason.
    const watch = mirrorWay({ ...device, family: 'Apple Watch', browser: false, shows: 'build', app: true });
    expect(watch.by === 'none' && watch.why).toContain('A watch has no Safari');
    expect(mirrorWay({ ...device, family: 'Apple TV', browser: false }).by).toBe('none');
  });

  it('reads what was under a tap and puts the action into words, without what was typed', () => {
    expect(readNativeTarget({ id: 'pay', label: 'Pay now', kind: 'button' })).toEqual({
      id: 'pay',
      label: 'Pay now',
      kind: 'button',
    });
    expect(readNativeTarget({ id: 'x', kind: 'nonsense' })?.kind).toBe('element');
    expect(readNativeTarget({ id: '', label: '' })).toBeNull();
    expect(readNativeTarget(null)).toBeNull();
    const pay = { id: 'pay', label: 'Pay now', kind: 'button' } as const;
    expect(nativeWords({ kind: 'tap', target: pay })).toBe('Tapped Pay now');
    expect(nativeWords({ kind: 'tap', target: { ...pay, label: '' } })).toBe('Tapped pay');
    expect(nativeWords({ kind: 'tap', target: null })).toBe('Tapped a place with nothing to find it by');
    expect(nativeWords({ kind: 'text', target: { id: 'email', label: 'Email', kind: 'field' }, text: 'secret' })).toBe(
      'Set text in Email',
    );
    expect(nativeWords({ kind: 'text', target: null, text: 'secret' })).toBe('Typed text');
  });
});
