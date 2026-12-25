/**
 * Which project (folder) an issue of the user's in Linear or Jira starts in, when nobody picked one
 * for it. A product may have several folders for one Linear team, a backend and a frontend, and its
 * issues say by their labels which one they are about: "Frontend", "backend", "API" (#122).
 */

/**
 * A project an issue may start in: its id, its name, and the team of Linear, or the project of Jira, it
 * takes issues from: what stands before the number in the key of an issue. The caller gives the one of
 * the tracker the issue is in: the two may have the same key for different things.
 */
export type Place = { projectId: string; name: string; team: string | null };

/** Words that mean the same side of a product, as labels and folder names write them. */
const SIDES: readonly (readonly string[])[] = [
  ['frontend', 'front', 'fe', 'web', 'ui', 'client', 'webapp', 'app'],
  ['backend', 'back', 'be', 'api', 'server', 'service'],
  ['mobile', 'ios', 'android', 'app'],
  ['infra', 'infrastructure', 'devops', 'ops', 'platform', 'deploy'],
];

/** A label or a name as compared: small letters and digits only ("Front-End" is "frontend"). */
const plain = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '');

/** The words of a folder's name: "appose-frontend" has "appose" and "frontend", and the whole. */
const wordsOf = (name: string) => {
  const parts = name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return new Set([plain(name), ...parts]);
};

/** How well a label speaks of a folder: 2 for its name or a word of it, 1 for the same side, 0 for nothing. */
function fit(label: string, name: string): number {
  const said = plain(label);
  if (said === '') return 0;
  const words = wordsOf(name);
  if (words.has(said)) return 2;
  const side = SIDES.find((same) => same.includes(said));
  if (side && [...words].some((word) => side.includes(word))) return 1;
  return 0;
}

/**
 * The project an issue starts in: the one its labels speak of best, among the projects of its
 * team first and then among all; with no label that fits, the project of its team, else the first.
 */
export function placeOfIssue(key: string, labels: readonly string[], places: readonly Place[]): string {
  const team = key.split('-')[0] ?? '';
  const ofTeam = places.filter((place) => place.team === team);
  const best = (among: readonly Place[]) => {
    let found: Place | undefined;
    let score = 0;
    for (const place of among) {
      const here = Math.max(0, ...labels.map((label) => fit(label, place.name)));
      if (here > score) [found, score] = [place, here];
    }
    return found;
  };
  return (best(ofTeam) ?? best(places) ?? ofTeam[0] ?? places[0])?.projectId ?? '';
}
