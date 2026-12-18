import { createSignal } from 'solid-js';
import { rememberPlace } from '../core/reopen';

/** The six views of one task, in the order of the switcher. */
export const VIEWS = ['plan', 'code', 'changes', 'preview', 'map', 'checks'] as const;
/** A seventh view that only the entrants of a race have: the results side by side. */
export const RACE_VIEW = 'compare' as const;
export type View = (typeof VIEWS)[number] | typeof RACE_VIEW;

export type Route =
  | { page: 'home' }
  | { page: 'issues' | 'health' | 'automations' | 'agents' }
  /** Settings shows one of its sections at a time: `#/settings/notifications`. None named is the first. */
  | { page: 'settings'; section: string | null }
  | { page: 'task'; id: string; view: View };

function parse(hash: string): Route {
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  switch (parts[0]) {
    case 'issues':
    case 'health':
    case 'automations':
    case 'agents':
      return { page: parts[0] };
    case 'settings':
      return { page: 'settings', section: parts[1] ?? null };
    case 'task': {
      if (!parts[1]) return { page: 'home' };
      const view = [RACE_VIEW, ...VIEWS].includes(parts[2] as View) ? (parts[2] as View) : 'code';
      return { page: 'task', id: parts[1], view };
    }
    default:
      return { page: 'home' };
  }
}

// The address after "#" is the whole route. It survives a reload and needs
// nothing from the server, so it works the same in a browser and in the shell.
const [route, setRoute] = createSignal<Route>(parse(location.hash));

/** The task that was on screen last in this window, and the view of it: where "back" from any other page leads. */
type Left = { id: string; view: View };
const LEFT_KEY = 'ae.lastTask';
function keptLeft(): Left | null {
  try {
    const kept: unknown = JSON.parse(sessionStorage.getItem(LEFT_KEY) ?? 'null');
    if (typeof kept === 'object' && kept !== null && 'id' in kept && typeof kept.id === 'string') {
      const view = 'view' in kept && [RACE_VIEW, ...VIEWS].includes(kept.view as View) ? (kept.view as View) : 'code';
      return { id: kept.id, view };
    }
  } catch {
    // Nothing kept, or storage is refused: there is no way back to offer.
  }
  return null;
}
const [lastTask, setLastTask] = createSignal<Left | null>(keptLeft());
function note(now: Route) {
  if (now.page !== 'task') return;
  setLastTask({ id: now.id, view: now.view });
  try {
    sessionStorage.setItem(LEFT_KEY, JSON.stringify({ id: now.id, view: now.view }));
  } catch {
    // It still holds until the window is reloaded.
  }
}
note(parse(location.hash));
// The place is noted as it changes, so the app's window can open on it again (see `reopen`).
rememberPlace(location.hash);
window.addEventListener('hashchange', () => {
  const now = parse(location.hash);
  note(now);
  setRoute(now);
  rememberPlace(location.hash);
});

export { lastTask, route };

export function taskHref(id: string, view: View = 'code'): string {
  return `#/task/${id}/${view}`;
}

export function go(href: string) {
  location.hash = href.replace(/^#/, '');
}
