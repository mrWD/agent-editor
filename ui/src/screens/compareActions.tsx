import { createContext, createSignal, useContext, type Accessor } from 'solid-js';
import { go, RACE_VIEW, taskHref } from '../app/router';
import { compareOf, setCompare, sourcesOf, takenOf, type MixEntry } from '../core/compare';
import {
  archiveResult,
  askJudge,
  askReview,
  bringBack,
  countWord,
  discardRace,
  dismissJudge,
  removeResult,
  takeResult,
  type Entrant,
  type Race,
} from '../core/race';

/** What is being done right now, so the button that started it can say so and the others wait. */
export type Busy = { what: string; taskId: string | null } | null;

/** Everything the parts of the Compare view share: the race, the result on screen, and what can be done. */
export type Compare = {
  race: Accessor<Race | undefined>;
  raceId: Accessor<string>;
  /** The result whose conversation is on the right. */
  onScreen: Accessor<string>;
  /** The results that are not set aside, in the order of the race. */
  shown: Accessor<Entrant[]>;
  nameOf: (taskId: string) => string;
  busy: Accessor<Busy>;
  problem: Accessor<string | null>;
  setProblem: (text: string | null) => void;
  note: Accessor<string | null>;
  /** Takes a result: with the mix written into it when `mix` is set, and handed to the user with `byHand`. */
  take: (taskId: string, options: { byHand: boolean; mix: boolean }) => void;
  archive: (taskId: string) => void;
  bringBack: (taskId: string) => void;
  remove: (taskId: string) => void;
  discard: () => void;
  judge: (judgeTaskId: string) => void;
  dismissJudge: () => void;
  review: (taskId: string, reviewerTaskId: string) => void;
};

const Context = createContext<Compare>();

export function useCompare(): Compare {
  const compare = useContext(Context);
  if (!compare) throw new Error('The Compare view is not open');
  return compare;
}

export const CompareProvider = Context.Provider;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Makes what the parts of the Compare view share for the race of the task on screen. */
export function makeCompare(
  race: Accessor<Race | undefined>,
  raceId: Accessor<string>,
  onScreen: Accessor<string>,
): Compare {
  const [busy, setBusy] = createSignal<Busy>(null);
  const [problem, setProblem] = createSignal<string | null>(null);
  const [note, setNote] = createSignal<string | null>(null);
  const shown = () => (race()?.entrants ?? []).filter((one) => !one.archived);
  const nameOf = (taskId: string) => race()?.entrants.find((one) => one.taskId === taskId)?.agentName ?? 'This agent';

  const act = async (what: string, taskId: string | null, work: () => Promise<unknown>) => {
    if (busy()) return;
    setBusy({ what, taskId });
    setProblem(null);
    setNote(null);
    try {
      await work();
    } catch (error) {
      setProblem(message(error));
    } finally {
      setBusy(null);
    }
  };

  return {
    race,
    raceId,
    onScreen,
    shown,
    nameOf,
    busy,
    problem,
    setProblem,
    note,
    take: (taskId, options) =>
      void act(options.byHand ? 'hand' : 'take', taskId, async () => {
        const mix = compareOf(raceId()).mix;
        const taken = options.mix && mix && mix.base === taskId ? takenOf(mix) : [];
        await takeResult(raceId(), taskId, taken, options.byHand);
        setCompare(raceId(), { mix: null });
        // The task taken is an ordinary one now: by hand it opens on its code, else on its changes.
        go(taskHref(taskId, options.byHand ? 'code' : 'changes'));
      }),
    archive: (taskId) => void act('archive', taskId, () => archiveResult(raceId(), taskId)),
    bringBack: (taskId) => void act('back', taskId, () => bringBack(raceId(), taskId)),
    remove: (taskId) =>
      void act('remove', taskId, async () => {
        const left = await removeResult(raceId(), taskId);
        const mix = compareOf(raceId()).mix;
        // A mix that takes from it, or whose parts were numbered against it, cannot be taken any more.
        const uses = (entry: MixEntry) =>
          sourcesOf(entry).includes(taskId) || ('against' in entry && entry.against.includes(taskId));
        if (mix && (mix.base === taskId || Object.values(mix.files).some(uses))) {
          setCompare(raceId(), { mix: null });
        }
        // The one on screen is gone: the comparison goes on from another one.
        if (taskId === onScreen()) {
          const next = left.entrants[0];
          go(next ? taskHref(next.taskId, RACE_VIEW) : '#/');
        }
      }),
    discard: () =>
      void act('discard', null, async () => {
        await discardRace(raceId());
        // Every task of the race is gone now, this one too.
        go('#/');
      }),
    // The card at the top of the results says that it is picking, and then what it picked.
    judge: (judgeTaskId) => void act('judge', judgeTaskId, () => askJudge(raceId(), judgeTaskId)),
    dismissJudge: () => void act('dismiss', null, () => dismissJudge(raceId())),
    review: (taskId, reviewerTaskId) =>
      void act('review', taskId, async () => {
        await askReview(raceId(), taskId, reviewerTaskId);
        setNote(
          `${nameOf(reviewerTaskId)} is reviewing ${nameOf(taskId)}'s result. Its answer comes in its own conversation.`,
        );
      }),
  };
}

/** What taking one result removes, as the question a second press answers. */
export function sureToTake(others: number): string {
  if (others === 0) return 'Really take it?';
  return others === 1 ? 'Really remove the other copy?' : `Really remove the other ${countWord(others)}?`;
}
