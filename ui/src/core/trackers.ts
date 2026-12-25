/**
 * The places issues live in, and their names. A project's issues come from its code host, or from
 * a tracker of the user's own that the editor is connected to.
 */

/** Where code lives. Bitbucket keeps no issues: those of a project there come from a tracker of the user's own. */
export type CodeHost = 'github' | 'gitlab' | 'bitbucket';
/** A tracker the user connects with a key of their own, apart from the code hosts. */
export type OwnTracker = 'linear' | 'jira';
export type Tracker = CodeHost | OwnTracker;

export const OWN_TRACKERS: readonly OwnTracker[] = ['linear', 'jira'];

export const trackerName: Record<Tracker, string> = {
  github: 'GitHub',
  gitlab: 'GitLab',
  bitbucket: 'Bitbucket',
  linear: 'Linear',
  jira: 'Jira',
};

/**
 * The tracker of the user's own by its name. `undefined` for a code host: an issue there is found by
 * the project it is of, not by the tracker.
 */
export const ownTracker = (source: string | null | undefined): OwnTracker | undefined =>
  OWN_TRACKERS.find((one) => one === source);
