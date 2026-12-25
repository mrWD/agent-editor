/**
 * What happened in the folder of a task from outside the editor: a command in a terminal, an
 * agent, another program. The core watches the folder while a window shows the task and tells
 * it in batches (`files.disk`); this says what of the screen a batch is about.
 */
export type DiskBatch = {
  taskId: string;
  /** The folders that list other entries now, relative to the task's folder; '' is that folder itself. */
  folders: string[];
  /** The files and folders that were touched. */
  paths: string[];
  /** More happened than is named: everything on screen is worth another look. */
  all: boolean;
};

/** The folders of the tree to read again: those that are read already and list other entries now. */
export function foldersToRead(batch: Pick<DiskBatch, 'folders' | 'all'>, read: string[]): string[] {
  if (batch.all) return read;
  const changed = new Set(batch.folders);
  return read.filter((folder) => changed.has(folder));
}

/**
 * The open files to read again: those that were touched, and those inside a folder that was (a
 * folder that got another name, or is gone, takes its files with it).
 */
export function filesToRead(batch: Pick<DiskBatch, 'paths' | 'all'>, open: string[]): string[] {
  if (batch.all) return open;
  const touched = new Set(batch.paths);
  return open.filter((file) => touched.has(file) || batch.paths.some((path) => file.startsWith(`${path}/`)));
}

/**
 * Runs `work` for a key, one run at a time. Asked again while a run is under way, it runs once
 * more when that one ends, however often it was asked: a flood of changes reads a folder twice,
 * not a hundred times, and what is shown in the end is never older than the last change.
 */
export function oneAtATime(work: (key: string) => Promise<unknown>): (key: string) => Promise<void> {
  const again = new Map<string, boolean>();
  return async (key) => {
    if (again.has(key)) {
      again.set(key, true);
      return;
    }
    again.set(key, false);
    try {
      do {
        again.set(key, false);
        await work(key).catch(() => {});
      } while (again.get(key));
    } finally {
      again.delete(key);
    }
  };
}

/**
 * Reads several things in rounds, and shows a round whole. `read` reads one thing and gives back
 * what shows it; `show` runs all of those as one change of the screen. A file that moved from one
 * folder to another is then never on the screen in both, as it was when each folder was shown the
 * moment it was read. What is asked for in one go is one round; what is asked for while a round is
 * under way, however often, is the next one, so what is shown in the end is never older than the
 * last change. Something that cannot be read keeps nothing else from being shown.
 */
export function inRounds(
  read: (key: string) => Promise<() => void>,
  show: (all: () => void) => void,
): (keys: string[]) => void {
  const wanted = new Set<string>();
  let underWay = false;
  const goOn = async () => {
    try {
      // The rest of what is asked for in this go belongs to this round.
      await Promise.resolve();
      while (wanted.size > 0) {
        const keys = [...wanted];
        wanted.clear();
        const found = await Promise.all(keys.map((key) => read(key).catch(() => () => {})));
        show(() => {
          for (const one of found) one();
        });
      }
    } finally {
      // In the same breath as the last look at what is wanted: nothing asked for falls in between.
      underWay = false;
    }
  };
  return (keys) => {
    for (const key of keys) wanted.add(key);
    if (underWay || wanted.size === 0) return;
    underWay = true;
    void goOn();
  };
}
