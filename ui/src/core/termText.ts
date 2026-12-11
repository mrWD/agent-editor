/**
 * What the terminals of a task printed, as text: for sending the last lines
 * of one along with a message. A terminal that is drawn says so here and
 * reads its own screen when asked; nothing is kept in between.
 */

/** The part of a terminal's buffer that is read. `@xterm/xterm`'s buffer is one. */
export type BufferLike = {
  length: number;
  getLine: (index: number) => { isWrapped: boolean; translateToString: (trimRight?: boolean) => string } | undefined;
};

/**
 * The lines of a buffer as they were printed: a line the terminal had to
 * break because it is narrow is one line again, the empty rows under the
 * last line are left out, and of a long session only the last `most` lines
 * are given.
 */
export function linesOf(buffer: BufferLike, most: number): string[] {
  const lines: string[] = [];
  for (let index = 0; index < buffer.length; index++) {
    const row = buffer.getLine(index);
    if (!row) continue;
    const text = row.translateToString(true);
    if (row.isWrapped && lines.length > 0) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop();
  return lines.slice(-most);
}

type Shown = { taskId: string; name: () => string | null; read: () => string[]; seen: number };

const shown = new Set<Shown>();
let clock = 0;

/**
 * A terminal that is drawn offers its text, under the name it has at the
 * moment it is asked for; while it has none (`null`) it is not offered.
 * `looked` is called whenever it comes into view, so the one looked at last
 * is the first to be offered; `gone` when it is no longer drawn.
 */
export function offerTerminal(
  taskId: string,
  name: () => string | null,
  read: () => string[],
): { looked: () => void; gone: () => void } {
  const mine: Shown = { taskId, name, read, seen: ++clock };
  shown.add(mine);
  return {
    looked: () => {
      mine.seen = ++clock;
    },
    gone: () => void shown.delete(mine),
  };
}

/** The terminals of a task whose text can be read now, the one looked at last first. */
export function terminalsOf(taskId: string): { name: string; read: () => string[] }[] {
  return [...shown]
    .filter((one) => one.taskId === taskId)
    .sort((a, b) => b.seen - a.seen)
    .flatMap((one) => {
      const name = one.name();
      return name === null ? [] : [{ name, read: one.read }];
    });
}
