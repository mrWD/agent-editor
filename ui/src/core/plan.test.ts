import { describe, expect, it } from 'vitest';
import { layoutFlow } from './flow';
import {
  codeStatus,
  countsLine,
  describeBlock,
  doneLine,
  elementSize,
  filesOf,
  isTestFile,
  layoutEngineering,
  layoutPlan,
  linesOf,
  movedBy,
  numbersOf,
  proofOf,
  stateWord,
  whyWords,
  type Block,
  type Found,
  type PlanArrow,
} from './plan';

const block = (id: string, text: string, more: Partial<Block> = {}): Block => ({
  id,
  kind: 'step',
  text,
  details: '',
  state: 'planned',
  by: null,
  byName: null,
  at: null,
  files: [],
  from: null,
  ...more,
});
const arrow = (from: string, to: string, label: string | null = null): PlanArrow => ({ from, to, label });

/** The plan of the design: a request, a question, and what follows each answer. */
const blocks = [
  block('b1', 'Request to POST /login', { state: 'before' }),
  block('b2', 'Over the limit?', { kind: 'ask', state: 'built' }),
  block('b3', 'Respond 429', { state: 'built' }),
  block('b4', 'Check the password', { state: 'before' }),
];
const arrows = [arrow('b1', 'b2'), arrow('b2', 'b3', 'yes'), arrow('b2', 'b4', 'no')];

describe('the words of a plan', () => {
  it('counts what is built, and leaves out what there is none of', () => {
    expect(countsLine({ built: 2, total: 5, building: 1, planned: 1, proposed: 1 })).toBe(
      '2 of 5 built · 1 being built · 1 planned · 1 proposed',
    );
    expect(countsLine({ built: 3, total: 3, building: 0, planned: 0, proposed: 0 })).toBe('3 of 3 built');
    expect(countsLine({ built: 0, total: 2, building: 0, planned: 2, proposed: 0 })).toBe('0 of 2 built · 2 planned');
    expect(countsLine({ built: 0, total: 0, building: 0, planned: 0, proposed: 0 })).toBe('Nothing to build yet');
  });

  it('names a block for someone who cannot see the chart: what it is, how it stands, where it leads', () => {
    const plan = { blocks, arrows };
    expect(describeBlock(blocks[1], plan)).toBe(
      'Question: Over the limit? Built. Then yes: Respond 429; no: Check the password.',
    );
    expect(describeBlock(blocks[0], plan)).toBe(
      'Step: Request to POST /login. Was in the code before. Then Over the limit?.',
    );
    expect(describeBlock(blocks[2], plan)).toBe('Step: Respond 429. Built.');
    expect(describeBlock(block('n', 'Never hardcode the limit', { kind: 'note' }), plan)).toBe(
      'Note: Never hardcode the limit.',
    );
    expect(stateWord('yours')).toBe('Planned, yours');
    expect(stateWord('proposed')).toBe('Proposed');
  });
});

describe('laying a plan out', () => {
  it('lays blocks that hang together out as the Map view lays out a flow', () => {
    const layout = layoutPlan({ blocks, arrows });
    const flow = layoutFlow({
      nodes: blocks.map((one) => ({
        id: one.id,
        kind: one.kind === 'ask' ? 'ask' : 'step',
        // A block's number and its mark stand beside its name and take the room of four letters.
        text: `    ${one.text}`,
        changed: false,
        path: null,
        line: null,
      })),
      arrows,
    });
    expect(layout.boxes).toEqual(flow.boxes.map(({ id, x, y, w, h }) => ({ id, x, y, w, h })));
    expect(layout.lines.map((line) => line.d)).toEqual(flow.lines.map((line) => line.d));
    // Each line knows its arrow, so an arrow to a proposed block can be drawn apart.
    expect(layout.lines.map((line) => [line.from, line.to, line.label])).toEqual([
      ['b1', 'b2', null],
      ['b2', 'b3', 'yes'],
      ['b2', 'b4', 'no'],
    ]);
    expect(layout.width).toBe(flow.width);
    // The two ends of the flow get a button to go on from, and the chart has room for the lower one.
    expect(layout.plus.map((plus) => plus.after)).toEqual(['b3', 'b4']);
    const last = layout.boxes.find((box) => box.id === 'b4')!;
    expect(layout.plus[1]).toEqual({ after: 'b4', x: last.x + last.w / 2 - 12, y: last.y + last.h + 8 });
    expect(layout.height).toBe(last.y + last.h + 8 + 24 + 8);
  });

  it('puts loose blocks and notes under the flow, each in a row of its own', () => {
    const loose = block('b5', 'Log the blocked attempt');
    const note = block('b6', 'Never hardcode the limit', { kind: 'note' });
    const alone = layoutPlan({ blocks, arrows });
    const layout = layoutPlan({ blocks: [...blocks, loose, note], arrows });
    const box = (id: string) => layout.boxes.find((entry) => entry.id === id)!;
    expect(layout.boxes.slice(0, 4)).toEqual(alone.boxes);
    expect(box('b5').y).toBeGreaterThanOrEqual(alone.height);
    expect(box('b6').y).toBeGreaterThan(box('b5').y + box('b5').h);
    // Each stands in the line of the flow's first block.
    expect(box('b5').x + box('b5').w / 2).toBe(box('b1').x + box('b1').w / 2);
    expect(box('b6').x).toBe(box('b5').x);
    // A loose step can be built on; a note cannot.
    expect(layout.plus.map((plus) => plus.after)).toEqual(['b3', 'b4', 'b5']);
    // Nothing overlaps: every box lies under the one before it or beside it.
    for (const [index, one] of layout.boxes.entries()) {
      for (const other of layout.boxes.slice(index + 1)) {
        const apart =
          one.x + one.w <= other.x ||
          other.x + other.w <= one.x ||
          one.y + one.h <= other.y ||
          other.y + other.h <= one.y;
        expect(apart, `${one.id} and ${other.id}`).toBe(true);
      }
    }
  });

  it('starts a group at the block nothing leads to, wherever it stands in the list', () => {
    const turned = [block('b2', 'Second'), block('b1', 'First')];
    const layout = layoutPlan({ blocks: turned, arrows: [arrow('b1', 'b2')] });
    const box = (id: string) => layout.boxes.find((entry) => entry.id === id)!;
    expect(box('b1').y).toBeLessThan(box('b2').y);
    // An arrow to a block that is gone is not drawn, and breaks nothing.
    expect(layoutPlan({ blocks: turned, arrows: [arrow('b1', 'b2'), arrow('b2', 'b9')] }).lines).toHaveLength(1);
    expect(layoutPlan({ blocks: [], arrows: [] })).toEqual({ width: 0, height: 0, boxes: [], lines: [], plus: [] });
  });

  it('draws a block the same whatever its state: who and how are said when it is pointed at', () => {
    const heightOf = (one: Block) => layoutPlan({ blocks: [one], arrows: [] }).boxes[0];
    expect(heightOf(block('a', 'Log the blocked attempt')).h).toBe(44);
    expect(heightOf(block('a', 'Log the blocked attempt', { state: 'yours' })).h).toBe(44);
    expect(heightOf(block('a', 'Over the limit?', { kind: 'ask' }))).toMatchObject({ w: 220, h: 88 });
    expect(heightOf(block('a', 'Over the limit?', { kind: 'ask', state: 'building' }))).toMatchObject({
      w: 220,
      h: 88,
    });
    // A note has no number and no mark, so it gets no room for them.
    expect(heightOf(block('n', 'x'.repeat(44), { kind: 'note' })).h).toBe(44);
    expect(heightOf(block('s', 'x'.repeat(44))).h).toBe(83);
    // What waits for a yes cannot be built on yet: it has no button under it.
    expect(layoutPlan({ blocks: [block('a', 'One', { state: 'proposed' })], arrows: [] }).plus).toEqual([]);
  });

  it('leaves the elements of Engineering mode out of the Simple chart', () => {
    const modal = block('b5', 'PasswordPolicyModal', { kind: 'class' });
    const loop = block('b6', 'for each f in e.fields', { kind: 'loop' });
    expect(layoutPlan({ blocks: [...blocks, modal, loop], arrows })).toEqual(layoutPlan({ blocks, arrows }));
  });

  it('moves the paths of the flow layout to the right and down', () => {
    expect(movedBy('M 110 56 V 91', 0, 100)).toBe('M 110 156 V 191');
    expect(movedBy('M 220 140 H 275', 0, 100)).toBe('M 220 240 H 275');
    expect(movedBy('M 110 56 V 76 H 300 V 91', 20, 10)).toBe('M 130 66 V 86 H 320 V 101');
    expect(movedBy('M 200 34 H 416 V 180 H 205', 5, 6)).toBe('M 205 40 H 421 V 186 H 210');
  });
});

describe('the quiet chart and the head', () => {
  it('numbers each step and question in the order of the plan, but not a note or what waits for a yes', () => {
    const numbers = numbersOf([
      ...blocks,
      block('n', 'A note', { kind: 'note' }),
      block('p', 'Proposed', { state: 'proposed' }),
      block('c', 'PasswordPolicyModal', { kind: 'class' }),
      block('b5', 'Log it', { state: 'done' }),
    ]);
    expect([...numbers]).toEqual([
      ['b1', 1],
      ['b2', 2],
      ['b3', 3],
      ['b4', 4],
      ['b5', 5],
    ]);
  });

  it('counts what the user did apart from what agents built', () => {
    const counts = { built: 3, total: 7, building: 1, planned: 2, proposed: 1, done: 0 };
    expect(doneLine(counts)).toBe('3 of 7 built');
    expect(doneLine({ ...counts, done: 1 })).toBe('4 of 7 done, 1 of them by you');
    expect(doneLine({ ...counts, total: 0 })).toBe('Nothing to build yet');
    expect(countsLine({ ...counts, done: 1 })).toBe(
      '3 of 7 built · 1 done by you · 1 being built · 2 planned · 1 proposed',
    );
    expect(stateWord('done')).toBe('Done by you');
    expect(describeBlock(block('b9', 'Strings in en and de', { state: 'done' }), { blocks, arrows })).toBe(
      'Step: Strings in en and de. Done by you.',
    );
    expect(describeBlock(block('c', 'CompanyApi', { kind: 'interface' }), { blocks, arrows })).toBe(
      'Interface: CompanyApi.',
    );
  });
});

describe('where a block is in the code', () => {
  const at = (why: string): Found => ({
    place: { path: 'src/a.ts', line: 3, to: 9 },
    why,
    name: 'save',
    kind: 'function',
    changed: true,
    excerpt: [],
  });

  it('marks a block in the code, with a place proposed, or not in it, by what is known', () => {
    const built = block('b1', 'One', { state: 'built', files: [{ path: 'src/a.ts', line: 3 }] });
    const planned = block('b2', 'Two');
    expect(codeStatus(built, undefined)).toBe('in');
    expect(
      codeStatus(block('b1', 'One', { state: 'built', files: [{ path: 'src/a.ts', line: null }] }), undefined),
    ).toBe(null);
    expect(codeStatus(planned, undefined)).toBe(null);
    expect(codeStatus(planned, [at('name')])).toBe('proposed');
    expect(codeStatus(planned, [])).toBe('none');
    // What the user said wins over what was found.
    expect(codeStatus({ ...planned, code: { place: null, why: 'none' } }, [at('name')])).toBe('none');
    expect(codeStatus({ ...built, code: { place: { path: 'src/b.ts', line: 1 }, why: 'picked' } }, [])).toBe('in');
  });

  it('says how sure a place is by the rule that found it, not by a number', () => {
    expect(whyWords('built', 'Claude')).toBe('Built here by Claude');
    expect(whyWords('same')).toBe('The name is the same');
    expect(whyWords('name')).toBe('The name matches');
    expect(whyWords('words')).toBe('Only the words match');
    expect(whyWords('picked')).toBe('You picked this place');
    expect(whyWords('none')).toBe('Not in the code yet');
  });
});

describe('laying Engineering mode out', () => {
  const modal = block('b5', 'PasswordPolicyModal', { kind: 'class', members: ['draft: Policy', 'save()'] });
  const api = block('b6', 'CompanyApi', { kind: 'interface' });

  it('keeps the flow where Simple puts it and stands the elements under it, in a row', () => {
    const simple = layoutPlan({ blocks, arrows });
    const eng = layoutEngineering({ blocks: [...blocks, modal, api], arrows, links: [] });
    const box = (id: string) => eng.boxes.find((one) => one.id === id)!;
    const first = simple.boxes[0];
    expect(box('b1').x - first.x).toBe(box('b3').x - simple.boxes[2].x);
    expect(box('b5').y).toBeGreaterThan(Math.max(...['b1', 'b2', 'b3', 'b4'].map((id) => box(id).y + box(id).h)));
    expect(box('b6').y).toBe(box('b5').y);
    expect(box('b6').x).toBeGreaterThan(box('b5').x + box('b5').w);
    // As narrow as the flow, so the picture is not shrunk for what was added.
    expect(eng.width).toBeLessThanOrEqual(Math.max(640, simple.width + 24) + 24);
    expect(box('b5')).toMatchObject(elementSize(modal));
    expect(elementSize(modal).h).toBeGreaterThan(elementSize(api).h - 14);
  });

  it('puts an element where the user put it, and draws a container around what it holds', () => {
    const placed = { ...modal, pos: { x: 400, y: 300 }, inside: 'b7' };
    const loop = block('b7', 'for each f in e.fields', { kind: 'loop' });
    const inner = { ...blocks[2], inside: 'b7' };
    const eng = layoutEngineering({
      blocks: [blocks[0], blocks[1], inner, blocks[3], placed, api, loop],
      arrows,
      links: [{ from: 'b5', to: 'b6', kind: 'call', label: null }],
    });
    const box = (id: string) => eng.boxes.find((one) => one.id === id)!;
    expect(box('b5')).toMatchObject({ x: 400, y: 300 });
    const around = box('b7');
    expect(around.container).toBe(true);
    for (const id of ['b3', 'b5']) {
      expect(box(id).x).toBeGreaterThan(around.x);
      expect(box(id).y).toBeGreaterThan(around.y);
      expect(box(id).x + box(id).w).toBeLessThan(around.x + around.w);
      expect(box(id).y + box(id).h).toBeLessThan(around.y + around.h);
    }
    // A container is drawn first, under what it holds.
    expect(eng.boxes[0].id).toBe('b7');
    // A link runs from the edge of one box to the edge of the other.
    const link = eng.lines.find((line) => line.kind === 'call')!;
    expect(link.x1).toBeGreaterThanOrEqual(box('b5').x);
    expect(link.x1).toBeLessThanOrEqual(box('b5').x + box('b5').w);
    expect(eng.lines.filter((line) => line.kind === 'flow')).toHaveLength(3);
  });
});

describe('where a block was built and what proves it', () => {
  it('says one line or a stretch of lines', () => {
    expect(linesOf({ path: 'a.ts', line: 3 })).toBe('line 3');
    expect(linesOf({ path: 'a.ts', line: 3, to: 3 })).toBe('line 3');
    expect(linesOf({ path: 'a.ts', line: 4, to: 9 })).toBe('lines 4 to 9');
    expect(linesOf({ path: 'a.ts', line: null })).toBe('');
  });

  it('names each file once, with all its stretches', () => {
    const files = filesOf({
      files: [
        { path: 'src/a.ts', line: 4, to: 9 },
        { path: 'src/b.ts', line: null },
        { path: 'src/a.ts', line: 20, to: 22 },
        { path: 'src/c.ts', line: 1, to: 1 },
        { path: 'src/c.ts', line: 5, to: 6 },
        { path: 'src/c.ts', line: 9, to: 9 },
      ],
    });
    expect(files.map((one) => [one.place.path, one.words])).toEqual([
      ['src/a.ts', 'lines 4 to 9 and 20 to 22'],
      ['src/b.ts', ''],
      ['src/c.ts', 'line 1, 5 to 6, 9'],
    ]);
  });

  it('knows a test file by its name', () => {
    for (const path of [
      'tests/limit.ts',
      'src/__tests__/a.ts',
      'src/a.test.ts',
      'a.spec.js',
      'pkg/limit_test.go',
      'x/test_limit.py',
    ]) {
      expect(isTestFile(path), path).toBe(true);
    }
    for (const path of ['src/latest.ts', 'src/contest/a.ts', 'attest.ts', 'src/a.ts']) {
      expect(isTestFile(path), path).toBe(false);
    }
  });

  it('takes the tests the agent named and the test files the turn changed as proof', () => {
    const proof = proofOf({
      proved: ['answers 429 on the sixth attempt'],
      files: [
        { path: 'src/limit.ts', line: 3, to: 3 },
        { path: 'tests/limit.test.ts', line: 1, to: 9 },
      ],
    });
    expect(proof.tests).toEqual(['answers 429 on the sixth attempt']);
    expect(proof.files.map((place) => place.path)).toEqual(['tests/limit.test.ts']);
    expect(proofOf({ files: [] })).toEqual({ tests: [], files: [] });
  });
});
