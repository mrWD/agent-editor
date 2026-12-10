import type { Editing, Indent, IndentRule } from '../core/editing';

/**
 * Which indentation a file is edited with.
 *
 * Settings decide what a new or empty file gets: one choice for all files,
 * and rules for the file endings they name. A file that is indented already
 * keeps its own indentation, whatever Settings say, so that one file is never
 * written two ways. Nothing here touches the editor, so it is tested on its own.
 */

/** The indentation a file is edited with, and where it comes from. */
export type IndentInUse = Indent & {
  /**
   * `file`: the file is written another way than Settings say, and keeps its own.
   * `rule`: a rule of Settings names the file's ending. `all`: the indentation for all files.
   */
  from: 'file' | 'rule' | 'all';
  /** What Settings give a file of this name. The same as what is in use unless `from` is `file`. */
  set: Indent;
  /** The endings of the rule that names this file, when one does. */
  ruleFor: string[] | null;
};

/** How many lines of a file are looked at to see how it is indented. */
const LINES_READ = 3000;
/** The widest step taken for an indentation. A wider one is a line pushed over to stand under something. */
const WIDEST = 8;

/** The rule of Settings that names a file, by its ending or by its whole name. Case is not looked at. */
export function ruleFor(path: string, rules: readonly IndentRule[]): IndentRule | null {
  const name = (path.split('/').pop() ?? path).toLowerCase();
  const dot = name.lastIndexOf('.');
  const ending = dot < 0 ? null : name.slice(dot + 1);
  return (
    rules.find((rule) =>
      rule.extensions.some((one) => {
        const wanted = one.toLowerCase();
        return wanted === ending || wanted === name;
      }),
    ) ?? null
  );
}

/**
 * How a text is indented: with tabs, or with so many spaces a step. `null`
 * when nothing in it is indented, which is when Settings decide.
 *
 * For spaces the step is the one most lines take when they go one level
 * deeper than the line before. Lines that stand one space in, as the lines of
 * a comment block do, say nothing about it.
 */
export function indentOf(lines: Iterable<string>): { tabs: true } | { tabs: false; size: number } | null {
  let withTabs = 0;
  let withSpaces = 0;
  const steps = new Map<number, number>();
  let before = 0;
  let read = 0;
  for (const line of lines) {
    if (++read > LINES_READ) break;
    if (line.trim() === '') continue;
    if (line.startsWith('\t')) {
      withTabs++;
      before = 0;
      continue;
    }
    let spaces = 0;
    while (line[spaces] === ' ') spaces++;
    if (spaces >= 2) withSpaces++;
    const step = spaces - before;
    if (step >= 2 && step <= WIDEST) steps.set(step, (steps.get(step) ?? 0) + 1);
    before = spaces;
  }
  if (withTabs === 0 && steps.size === 0) return null;
  if (withTabs >= withSpaces) return { tabs: true };
  let size = 0;
  let most = 0;
  // The step most lines take; of two that are as common, the smaller one.
  for (const [step, count] of steps) {
    if (count > most || (count === most && step < size)) {
      size = step;
      most = count;
    }
  }
  return size > 0 ? { tabs: false, size } : null;
}

/** The indentation a file is edited with: its own when it has one that differs from Settings, else what Settings say. */
export function indentInUse(path: string, lines: Iterable<string>, settings: Editing['indent']): IndentInUse {
  const rule = ruleFor(path, settings.rules);
  const set: Indent = rule ? { size: rule.size, tabs: rule.tabs } : { size: settings.size, tabs: settings.tabs };
  const ruleEndings = rule ? rule.extensions : null;
  const fromSettings: IndentInUse = { ...set, from: rule ? 'rule' : 'all', set, ruleFor: ruleEndings };
  const found = indentOf(lines);
  if (!found) return fromSettings;
  if (found.tabs) {
    // A tab is shown as wide as Settings say a step is, whoever chose the tabs.
    return set.tabs ? fromSettings : { size: set.size, tabs: true, from: 'file', set, ruleFor: ruleEndings };
  }
  if (!set.tabs && set.size === found.size) return fromSettings;
  return { size: found.size, tabs: false, from: 'file', set, ruleFor: ruleEndings };
}

/** An indentation in a few words: "4 spaces", "tabs". */
export function indentName(indent: Indent): string {
  if (indent.tabs) return 'tabs';
  return indent.size === 1 ? '1 space' : `${indent.size} spaces`;
}

/** What the status line says about the indentation of the file on screen, and the longer explanation behind it. */
export function indentWords(use: IndentInUse): { text: string; why: string } {
  const name = indentName(use);
  if (use.from === 'file') {
    return {
      text: `Indentation: ${name}, as the file is written`,
      why: `This file is already indented with ${name}, and it keeps that, so it is never indented two ways. Settings say ${indentName(use.set)} for a file like this: that is what a new or empty file gets.`,
    };
  }
  const where =
    use.from === 'rule' && use.ruleFor
      ? `the rule for ${use.ruleFor.join(', ')} in Settings`
      : 'the indentation for all files in Settings';
  return {
    text: `Indentation: ${name}`,
    why: `From ${where}.${use.tabs ? ` A tab is shown ${use.size} columns wide.` : ''} A file that is already indented another way keeps its own.`,
  };
}
