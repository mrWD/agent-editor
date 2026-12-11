/**
 * Dropping something on the code of a task. Whoever drags a file (the tree of
 * files does) asks the code view of that task where the drop would land, so the
 * place is lit while the file is held over it, and hands it the file on the drop.
 */
export type CodeDrop = {
  /** Lights the place a drop at this point of the screen would open the file in. `false`: the point is not on the code. */
  aim: (x: number, y: number) => boolean;
  /** Opens the file where it is dropped. `false`: the point is not on the code, and nothing was done. */
  drop: (x: number, y: number, path: string) => boolean;
  /** Nothing is held over the code any more. */
  clear: () => void;
};

const targets = new Map<string, CodeDrop>();

/** The code view of a task is on screen and takes drops. Gives back what takes it away again. */
export function registerCodeDrop(taskId: string, target: CodeDrop): () => void {
  targets.set(taskId, target);
  return () => {
    if (targets.get(taskId) === target) targets.delete(taskId);
  };
}

export const codeDropOf = (taskId: string): CodeDrop | undefined => targets.get(taskId);
