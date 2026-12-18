/**
 * The flow chart of the Map view.
 *
 * What happens step by step when a piece of code runs cannot be read off the
 * code without understanding it, so the task's agent is asked. The request
 * shows the agent a small strict format; this file writes that request, reads
 * the answer and lays the chart out.
 *
 * ## The flow format
 *
 * The answer must hold one block that opens with a line "```flow" and closes
 * with a line "```". Anything outside the block is ignored. Inside it every
 * line that is not empty is a node or an arrow:
 *
 * ```
 * step a: Request to POST /login
 * ask b: Over the limit? @ src/middleware/rateLimit.ts:3
 * step* c: Respond 429 @ src/middleware/rateLimit.ts:8
 * step d: Check the password
 * a -> b
 * b -> c: yes
 * b -> d: no
 * ```
 *
 * - A node is `step <id>: <text>` (something that happens) or `ask <id>: <text>`
 *   (a question). A `*` right after the word marks what the task changed.
 *   ` @ <path>:<line>` at the end is optional and says where in the code it happens.
 * - An arrow is `<from> -> <to>`, or `<from> -> <to>: <label>` with a short label
 *   such as "yes".
 * - An id is 1 to 12 letters, digits or underscores, and is used once.
 * - A text is 1 to 60 characters; a label is at most 12.
 * - There are 2 to 30 nodes. The first one is where the flow starts.
 * - Every arrow joins two nodes of the block. Every node but the first is
 *   reached by an arrow. A `step` leads to at most one node. An `ask` leads to
 *   at least two, and each of its arrows has a label.
 *
 * An answer that breaks a rule is not drawn; the reader is told which rule.
 */

export type FlowNode = {
  id: string;
  kind: 'step' | 'ask';
  text: string;
  /** The agent says the task changed this. */
  changed: boolean;
  /** Where in the code it happens, when the agent said so. */
  path: string | null;
  line: number | null;
};

export type FlowArrow = { from: string; to: string; label: string | null };
export type Flow = { nodes: FlowNode[]; arrows: FlowArrow[] };

export type FlowAnswer = { ok: true; flow: Flow } | { ok: false; problem: string };

/** What a flow is asked about: a definition in a file, or a whole file. */
export type FlowSubject = { path: string; symbol: string | null };

const MAX_NODES = 30;
const MAX_TEXT = 60;
const MAX_LABEL = 12;

const EXAMPLE = [
  '```flow',
  'step a: The first thing that happens',
  'ask b: A question with two answers? @ src/file.ts:12',
  'step* c: A step this task changed @ src/file.ts:14',
  'step d: Another step',
  'a -> b',
  'b -> c: yes',
  'b -> d: no',
  '```',
].join('\n');

/** The first line of a request. The interface finds its own requests by it. */
function opening(subject: FlowSubject): string {
  return subject.symbol
    ? `Draw the flow of \`${subject.symbol}\` in \`${subject.path}\`: what happens, step by step, when it is used.`
    : `Draw the flow of \`${subject.path}\`: what happens, step by step, when its code runs.`;
}

/** The message that asks an agent for the flow of `subject`. */
export function flowRequest(subject: FlowSubject): string {
  return [
    `${opening(subject)} Do not change any file.`,
    `Answer with one block in exactly this format, so the editor can draw it:\n\n${EXAMPLE}`,
    [
      'The rules:',
      '- `step` is something that happens. `ask` is a question; give each of its arrows a short label.',
      '- Put `*` right after the word for what this task changed.',
      '- ` @ path:line` is optional. It says where in the code the step happens.',
      `- Ids are short and used once. The first line is where the flow starts. A step leads to one place at most.`,
      `- Use at most ${MAX_NODES} nodes and ${MAX_TEXT} characters of text in each.`,
    ].join('\n'),
  ].join('\n\n');
}

/** Whether a message the user sent is the request for the flow of `subject`. */
export function asksFlowOf(message: string, subject: FlowSubject): boolean {
  return message.startsWith(opening(subject));
}

const NODE = /^(step|ask)(\*?)\s+([A-Za-z0-9_]{1,12})\s*:\s*(.+)$/;
const ARROW = /^([A-Za-z0-9_]{1,12})\s*->\s*([A-Za-z0-9_]{1,12})(?:\s*:\s*(.+))?$/;
const PLACE = /^(.*\S)\s+@\s+(\S+?):(\d+)$/;

const bad = (problem: string): FlowAnswer => ({ ok: false, problem });

/** Reads the flow out of an agent's answer, or says in plain words what is wrong with it. */
export function parseFlow(answer: string): FlowAnswer {
  const lines = answer.split(/\r?\n/);
  const open = lines.findIndex((line) => line.trim() === '```flow');
  if (open < 0) return bad('The answer has no flow block.');
  const length = lines.slice(open + 1).findIndex((line) => line.trim() === '```');
  if (length < 0) return bad('The flow block is not closed.');

  const nodes: FlowNode[] = [];
  const arrows: FlowArrow[] = [];
  for (let index = open + 1; index < open + 1 + length; index++) {
    const line = lines[index].trim();
    // Counted inside the block, as the agent wrote it.
    const where = `Line ${index - open} of the flow`;
    if (!line) continue;
    const node = NODE.exec(line);
    if (node) {
      const [, kind, star, id, rest] = node;
      const place = PLACE.exec(rest);
      const text = (place ? place[1] : rest).trim();
      if (text.length > MAX_TEXT) return bad(`${where} has more than ${MAX_TEXT} characters of text.`);
      if (nodes.some((known) => known.id === id)) return bad(`${where} uses the id "${id}" a second time.`);
      nodes.push({
        id,
        kind: kind as FlowNode['kind'],
        text,
        changed: star === '*',
        path: place ? place[2] : null,
        line: place ? Number(place[3]) : null,
      });
      continue;
    }
    const arrow = ARROW.exec(line);
    if (arrow) {
      const label = arrow[3]?.trim() || null;
      if (label && label.length > MAX_LABEL) return bad(`${where} has a label of more than ${MAX_LABEL} characters.`);
      arrows.push({ from: arrow[1], to: arrow[2], label });
      continue;
    }
    return bad(`${where} is not a step, a question or an arrow: "${line.slice(0, 60)}".`);
  }

  if (nodes.length < 2) return bad('A flow needs at least two steps.');
  if (nodes.length > MAX_NODES) return bad(`The flow has more than ${MAX_NODES} steps.`);
  const known = new Set(nodes.map((node) => node.id));
  for (const arrow of arrows) {
    const missing = [arrow.from, arrow.to].find((id) => !known.has(id));
    if (missing) return bad(`An arrow names "${missing}", which is not a step of the flow.`);
    if (arrow.from === arrow.to) return bad(`The step "${arrow.from}" has an arrow to itself.`);
  }
  for (const node of nodes) {
    const out = arrows.filter((arrow) => arrow.from === node.id);
    if (node.kind === 'step' && out.length > 1) {
      return bad(`The step "${node.id}" leads to ${out.length} places. Only a question may do that.`);
    }
    if (node.kind === 'ask' && out.length < 2) return bad(`The question "${node.id}" needs at least two answers.`);
    if (node.kind === 'ask' && out.some((arrow) => !arrow.label)) {
      return bad(`An answer to the question "${node.id}" has no label.`);
    }
    if (node !== nodes[0] && !arrows.some((arrow) => arrow.to === node.id)) {
      return bad(`No arrow leads to the step "${node.id}".`);
    }
  }
  return { ok: true, flow: { nodes, arrows } };
}

// ----- laying the chart out -----

export type FlowBox = FlowNode & { x: number; y: number; w: number; h: number };
/** A line of the chart: the path to draw and, for a labelled arrow, where its label goes. */
export type FlowLine = { d: string; label: string | null; lx: number; ly: number; anchor: 'start' | 'middle' };
export type FlowLayout = { width: number; height: number; boxes: FlowBox[]; lines: FlowLine[] };

/** The sizes the design draws: a step is 180 by 44, a question is a diamond of 220 by 88. */
const PAD_X = 20;
const PAD_Y = 12;
const COLUMN_GAP = 60;
const ROW_GAP = 40;
/** The room an arrowhead takes: a line stops this far before the box it points at. */
const HEAD = 5;

function sizeOf(node: FlowNode, column: number, more = 0): { w: number; h: number } {
  // A question with a line under its text needs the room of a longer question.
  const long = node.kind === 'ask' && more > 0 ? Math.max(node.text.length, 29) : node.text.length;
  if (node.kind === 'ask') {
    // A diamond holds little text for its size; a long question gets a larger one.
    if (long <= 28) return { w: 220, h: 88 };
    return long <= 44 ? { w: 260, h: 104 } : { w: 300, h: 120 };
  }
  // Beside the main column the design draws narrower steps, so two columns fit a card.
  const w = column === 0 ? 180 : 150;
  const perLine = column === 0 ? 23 : 19;
  const rows = Math.ceil(long / perLine) + more;
  // A step with a line of its own under its text, as the Plan view draws them, is given air around both.
  if (more > 0) return { w, h: 22 + rows * 19 };
  return { w, h: rows <= 2 ? 44 : 26 + rows * 19 };
}

/**
 * Lays a flow out as the design draws it: the main path runs down the first
 * column, and each other answer of a question goes off to the right of it.
 * `more` says how many lines a node shows under its text; the Map view shows none.
 */
export function layoutFlow(flow: Flow, more: (node: FlowNode) => number = () => 0): FlowLayout {
  const out = (id: string) => flow.arrows.filter((arrow) => arrow.from === id);
  const byId = new Map(flow.nodes.map((node) => [node.id, node]));

  // How many steps follow a node on its longest way out. The longer answer of a question is the main path.
  const depths = new Map<string, number>();
  const depth = (id: string, seen: Set<string>): number => {
    const known = depths.get(id);
    if (known !== undefined) return known;
    if (seen.has(id)) return 0;
    seen.add(id);
    const value = Math.max(0, ...out(id).map((arrow) => 1 + depth(arrow.to, seen)));
    seen.delete(id);
    depths.set(id, value);
    return value;
  };

  const cells = new Map<string, { column: number; row: number }>();
  const taken = new Set<string>();
  const place = (id: string, column: number, row: number) => {
    if (cells.has(id)) return;
    let at = column;
    while (taken.has(`${at},${row}`)) at++;
    cells.set(id, { column: at, row });
    taken.add(`${at},${row}`);
    const arrows = out(id);
    if (arrows.length === 0) return;
    // Of equally long answers the one written last goes down: "no" is usually written after "yes".
    let main = arrows[0];
    for (const arrow of arrows) {
      if (depth(arrow.to, new Set()) >= depth(main.to, new Set())) main = arrow;
    }
    place(main.to, at, row + 1);
    for (const arrow of arrows) {
      if (arrow !== main) place(arrow.to, at + 1, row);
    }
  };
  place(flow.nodes[0].id, 0, 0);
  // A node no arrow reaches cannot come out of `parseFlow`; give it a place all the same.
  let spare = Math.max(0, ...[...cells.values()].map((cell) => cell.row)) + 1;
  for (const node of flow.nodes) {
    if (!cells.has(node.id)) place(node.id, 0, spare++);
  }

  const sizes = new Map(flow.nodes.map((node) => [node.id, sizeOf(node, cells.get(node.id)!.column, more(node))]));
  const columns: number[] = [];
  const rows: number[] = [];
  for (const node of flow.nodes) {
    const cell = cells.get(node.id)!;
    const size = sizes.get(node.id)!;
    columns[cell.column] = Math.max(columns[cell.column] ?? 0, size.w);
    rows[cell.row] = Math.max(rows[cell.row] ?? 0, size.h);
  }
  const lefts: number[] = [];
  let x = PAD_X;
  for (let column = 0; column < columns.length; column++) {
    lefts[column] = x;
    x += (columns[column] ?? 0) + COLUMN_GAP;
  }
  const tops: number[] = [];
  let y = PAD_Y;
  for (let row = 0; row < rows.length; row++) {
    tops[row] = y;
    // Under a question there is a label next to the arrow, so the gap is a little larger.
    const holdsQuestion = flow.nodes.some((node) => node.kind === 'ask' && cells.get(node.id)!.row === row);
    y += (rows[row] ?? 0) + (holdsQuestion ? ROW_GAP + 8 : ROW_GAP);
  }

  const boxes: FlowBox[] = flow.nodes.map((node) => {
    const cell = cells.get(node.id)!;
    const size = sizes.get(node.id)!;
    return {
      ...node,
      x: lefts[cell.column] + (columns[cell.column] - size.w) / 2,
      y: tops[cell.row] + (rows[cell.row] - size.h) / 2,
      ...size,
    };
  });
  const box = (id: string) => boxes.find((entry) => entry.id === id)!;
  let width = Math.max(...boxes.map((entry) => entry.x + entry.w)) + PAD_X;
  const height = Math.max(...boxes.map((entry) => entry.y + entry.h)) + PAD_Y;

  const lines: FlowLine[] = [];
  let goesBack = false;
  for (const arrow of flow.arrows) {
    if (!byId.has(arrow.from) || !byId.has(arrow.to)) continue;
    const from = box(arrow.from);
    const to = box(arrow.to);
    const a = cells.get(arrow.from)!;
    const b = cells.get(arrow.to)!;
    const fromX = from.x + from.w / 2;
    const fromY = from.y + from.h / 2;
    const toX = to.x + to.w / 2;
    const toY = to.y + to.h / 2;
    if (b.row > a.row && a.column === b.column) {
      // Straight down. The label stands to the right of the line.
      const d = `M ${fromX} ${from.y + from.h} V ${to.y - HEAD}`;
      lines.push({ d, label: arrow.label, lx: fromX + 12, ly: from.y + from.h + 4, anchor: 'start' });
    } else if (b.row === a.row && b.column > a.column) {
      // Straight to the right. The label stands over the line.
      const d = `M ${from.x + from.w} ${fromY} H ${to.x - HEAD}`;
      lines.push({ d, label: arrow.label, lx: from.x + from.w + 26, ly: fromY - 28, anchor: 'middle' });
    } else if (b.row > a.row) {
      // Down and across, into the top of the target: two paths joining above a step.
      const turn = to.y - ROW_GAP / 2;
      const d = `M ${fromX} ${from.y + from.h} V ${turn} H ${toX} V ${to.y - HEAD}`;
      lines.push({ d, label: arrow.label, lx: fromX + 12, ly: from.y + from.h + 4, anchor: 'start' });
    } else {
      // Back up, or sideways to an earlier column: around the right edge, into the target's side.
      goesBack = true;
      const lane = width - PAD_X + 16;
      const d = `M ${from.x + from.w} ${fromY} H ${lane} V ${toY} H ${to.x + to.w + HEAD}`;
      lines.push({ d, label: arrow.label, lx: from.x + from.w + 26, ly: fromY - 28, anchor: 'middle' });
    }
  }
  if (goesBack) width += 16;
  return { width, height, boxes, lines };
}

// ----- the flow by file: a column for each file its steps name -----

/** How many steps follow each node on its longest way out. A loop counts as an end. */
function depthsOf(flow: Flow): (id: string) => number {
  const depths = new Map<string, number>();
  const depth = (id: string, seen: Set<string>): number => {
    const known = depths.get(id);
    if (known !== undefined) return known;
    if (seen.has(id)) return 0;
    seen.add(id);
    const out = flow.arrows.filter((arrow) => arrow.from === id);
    const value = Math.max(0, ...out.map((arrow) => 1 + depth(arrow.to, seen)));
    seen.delete(id);
    depths.set(id, value);
    return value;
  };
  return (id) => depth(id, new Set());
}

/**
 * The main path of a flow: from the first step, each time the way out with the most steps after
 * it, as the chart draws it down its first column. Of equally long ways the one written last is
 * taken: "no" is usually written after "yes". The ids, in order.
 */
export function mainPath(flow: Flow): string[] {
  if (flow.nodes.length === 0) return [];
  const depth = depthsOf(flow);
  const path: string[] = [];
  let at: string | undefined = flow.nodes[0].id;
  while (at && !path.includes(at)) {
    path.push(at);
    let next: FlowArrow | undefined;
    for (const arrow of flow.arrows.filter((one) => one.from === at)) {
      if (!next || depth(arrow.to) >= depth(next.to)) next = arrow;
    }
    at = next?.to;
  }
  return path;
}

/** A column of the chart by file: `key` is the file's path, or '' for steps that name no place. */
export type FlowColumn = { key: string; x: number; w: number };
/** A step of the chart by file: where it stands, its column, and its number on the main path (null off it). */
export type ColumnBox = FlowNode & {
  x: number;
  y: number;
  w: number;
  h: number;
  column: number;
  number: number | null;
};
export type ColumnLayout = {
  width: number;
  height: number;
  columns: FlowColumn[];
  boxes: ColumnBox[];
  lines: FlowLine[];
};

/** The sizes of the chart by file: a column holds steps 168 wide with 10 around them; under its head the steps start. */
const STEP_W = 168;
const COLUMN_PAD = 10;
const COLUMN_SPACE = 8;
const HEAD_ROOM = 64;
const STEP_ROW_GAP = 30;

/** How tall a step is: its text, about 22 letters a line and three lines at most, and one line under it. */
export function stepHeight(node: FlowNode): number {
  const lines = Math.min(3, Math.max(1, Math.ceil(node.text.length / 22)));
  return 36 + 17 * lines;
}

/**
 * Lays a flow out by file, as the design draws it: a column for each file the steps name, in the
 * order the main path meets them, with the steps that name no place in a column of their own on
 * the left. Step by step from the start, the main path first: a step stands under the one it
 * comes from in the same file, and on the same row in another file unless a step stands between,
 * each on the first free row of its column.
 * `columnOf` is the key of a node's column: its file, or null.
 */
export function layoutFlowColumns(
  flow: Flow,
  columnOf: (node: FlowNode) => string | null,
  heightOf: (node: FlowNode) => number = stepHeight,
): ColumnLayout {
  const byId = new Map(flow.nodes.map((node) => [node.id, node]));
  const main = mainPath(flow);
  const keyOf = (id: string) => columnOf(byId.get(id)!) ?? '';
  const keys: string[] = [];
  if (flow.nodes.some((node) => columnOf(node) === null)) keys.push('');
  for (const id of [...main, ...flow.nodes.map((node) => node.id)]) {
    const key = keyOf(id);
    if (!keys.includes(key)) keys.push(key);
  }
  const columnIndex = (id: string) => keys.indexOf(keyOf(id));

  // Rows: the main path first, then each step off it, from the steps it comes from.
  const rows = new Map<string, number>();
  const taken = new Set<string>();
  const free = (column: number, row: number) => !taken.has(`${column},${row}`);
  const put = (id: string, want: number) => {
    const column = columnIndex(id);
    let row = want;
    while (!free(column, row)) row++;
    rows.set(id, row);
    taken.add(`${column},${row}`);
  };
  /** The row a step wants after `from`: the next one in the same column, the same one across, unless a step stands between. */
  const after = (from: string, to: string) => {
    const a = columnIndex(from);
    const b = columnIndex(to);
    const row = rows.get(from)!;
    if (a === b) return row + 1;
    const [low, high] = a < b ? [a, b] : [b, a];
    for (let column = low + 1; column < high; column++) if (!free(column, row)) return row + 1;
    return row;
  };
  // Step by step from the start, the way along the main path first at each step.
  const onMain = (arrow: FlowArrow) =>
    main.indexOf(arrow.to) === main.indexOf(arrow.from) + 1 && main.includes(arrow.from);
  put(flow.nodes[0].id, 0);
  const queue = [flow.nodes[0].id];
  while (queue.length > 0) {
    const from = queue.shift()!;
    const out = flow.arrows.filter((one) => one.from === from);
    for (const arrow of [...out.filter(onMain), ...out.filter((one) => !onMain(one))]) {
      if (rows.has(arrow.to) || !byId.has(arrow.to)) continue;
      put(arrow.to, after(from, arrow.to));
      queue.push(arrow.to);
    }
  }
  // A node no arrow reaches cannot come out of `parseFlow`; give it a place all the same.
  for (const node of flow.nodes) if (!rows.has(node.id)) put(node.id, Math.max(0, ...rows.values()) + 1);

  const heights = new Map(flow.nodes.map((node) => [node.id, heightOf(node)]));
  const rowHeights: number[] = [];
  for (const node of flow.nodes) {
    const row = rows.get(node.id)!;
    rowHeights[row] = Math.max(rowHeights[row] ?? 0, heights.get(node.id)!);
  }
  const tops: number[] = [];
  let y = HEAD_ROOM;
  for (let row = 0; row < rowHeights.length; row++) {
    tops[row] = y;
    y += (rowHeights[row] ?? 0) + STEP_ROW_GAP;
  }
  const columnWidth = STEP_W + 2 * COLUMN_PAD;
  const columns: FlowColumn[] = keys.map((key, index) => ({
    key,
    x: index * (columnWidth + COLUMN_SPACE),
    w: columnWidth,
  }));
  const numbers = new Map(main.map((id, index) => [id, index + 1]));
  const boxes: ColumnBox[] = flow.nodes.map((node) => {
    const column = columnIndex(node.id);
    return {
      ...node,
      column,
      number: numbers.get(node.id) ?? null,
      x: columns[column].x + COLUMN_PAD,
      y: tops[rows.get(node.id)!],
      w: STEP_W,
      h: heights.get(node.id)!,
    };
  });
  const box = new Map(boxes.map((entry) => [entry.id, entry]));
  const width = columns.length * columnWidth + (columns.length - 1) * COLUMN_SPACE;
  const height = y - STEP_ROW_GAP + 16;

  const lines: FlowLine[] = [];
  for (const arrow of flow.arrows) {
    const from = box.get(arrow.from);
    const to = box.get(arrow.to);
    if (!from || !to) continue;
    const a = { column: from.column, row: rows.get(from.id)! };
    const b = { column: to.column, row: rows.get(to.id)! };
    const fromMid = { x: from.x + from.w / 2, y: from.y + from.h / 2 };
    const toMidY = to.y + to.h / 2;
    const right = b.column > a.column;
    const into = right ? to.x - HEAD : to.x + to.w + HEAD;
    let d: string;
    let lx: number;
    let ly: number;
    if (b.row === a.row && b.column !== a.column) {
      // Across, on the same row. Going back, the label stands over the middle of the line.
      d = `M ${right ? from.x + from.w : from.x} ${fromMid.y} H ${into}`;
      ly = fromMid.y - 18;
      if (!right) {
        lines.push({ d, label: arrow.label, lx: (from.x + to.x + to.w) / 2, ly, anchor: 'middle' });
        continue;
      }
      lx = from.x + from.w + 6;
    } else if (b.column === a.column && b.row > a.row) {
      const between = [...rows.entries()].some(
        ([id, row]) => row > a.row && row < b.row && box.get(id)!.column === a.column,
      );
      if (between) {
        // Down past other steps of the column: along its right side, into the side of the target.
        const lane = from.x + from.w + COLUMN_PAD - 3;
        d = `M ${from.x + from.w} ${fromMid.y} H ${lane} V ${toMidY} H ${to.x + to.w + HEAD}`;
        lx = from.x + from.w + 2;
        ly = fromMid.y - 18;
      } else {
        d = `M ${fromMid.x} ${from.y + from.h} V ${to.y - HEAD}`;
        lx = fromMid.x + 8;
        ly = from.y + from.h + 4;
      }
    } else if (b.row > a.row) {
      const [low, high] = a.column < b.column ? [a.column, b.column] : [b.column, a.column];
      const standsAt = (column: number, row: number) =>
        [...rows.entries()].some(([id, at]) => at === row && box.get(id)!.column === column);
      const range = (from: number, to: number) => Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i);
      // Down out of the step and across into the target's side, unless a step stands in the way:
      // under it in its column, or between the two on the target's row.
      const downFirst =
        !range(a.row + 1, b.row + 1).some((row) => standsAt(a.column, row)) &&
        !range(low + 1, high).some((column) => standsAt(column, b.row));
      if (downFirst) {
        d = `M ${fromMid.x} ${from.y + from.h} V ${toMidY} H ${into}`;
        lx = fromMid.x + 8;
        ly = from.y + from.h + 6;
      } else {
        // Out of the side, along the row to the space beside the target's column, down, and in.
        const gap = right ? to.x - COLUMN_PAD - COLUMN_SPACE / 2 : to.x + to.w + COLUMN_PAD + COLUMN_SPACE / 2;
        d = `M ${right ? from.x + from.w : from.x} ${fromMid.y} H ${gap} V ${toMidY} H ${into}`;
        lx = right ? from.x + from.w + 6 : (from.x + gap) / 2;
        ly = fromMid.y - 18;
        if (!right) {
          lines.push({ d, label: arrow.label, lx, ly, anchor: 'middle' });
          continue;
        }
      }
    } else {
      // Back up: out of the right side, up, and into the target's side.
      const lane = Math.max(from.x + from.w, to.x + to.w) + COLUMN_PAD - 3;
      d = `M ${from.x + from.w} ${fromMid.y} H ${lane} V ${toMidY} H ${to.x + to.w + HEAD}`;
      lx = from.x + from.w + 2;
      ly = fromMid.y - 18;
    }
    lines.push({ d, label: arrow.label, lx, ly, anchor: 'start' });
  }
  return { width, height, columns, boxes, lines };
}
