import {
  createEffect,
  createMemo,
  ErrorBoundary,
  For,
  lazy,
  Match,
  onCleanup,
  onMount,
  Suspense,
  Switch,
  type JSX,
} from 'solid-js';
import { refuseStrayDrops } from '../components/Attached';
import { ContextMenu } from '../components/ContextMenu';
import { MoveTaskDialog } from '../components/MoveTask';
import { Header } from '../components/Header';
import { ProjectsRail } from '../components/ProjectsRail';
import { SearchPalette } from '../components/SearchPalette';
import { Agents } from '../screens/Agents';
import { Automations } from '../screens/Automations';
import { Health } from '../screens/Health';
import { Home } from '../screens/Home';
import { Issues } from '../screens/Issues';
import { Onboarding } from '../screens/Onboarding';
import { Settings } from '../screens/Settings';
import { placeToReopen, rememberedPlace } from '../core/reopen';
import { shellMark } from '../core/shell';
import { state, timesMoved } from '../core/store';
import { route, type View } from './router';

// The editor is the heavy part of the interface. Home opens without it; it is fetched with the first task.
const TaskScreen = lazy(() => import('../screens/Task').then((module) => ({ default: module.TaskScreen })));

export function App(): JSX.Element {
  // A file dropped where nothing takes it must not replace the editor with that file.
  onMount(() => onCleanup(refuseStrayDrops()));

  // The app's window opens on the bare address, which is Home. Once the core has said which tasks
  // there are, it goes back to where it was left: the task and its view, as they were.
  let reopened = false;
  createEffect(() => {
    if (reopened || !state.ready) return;
    reopened = true;
    if (!shellMark()) return;
    const place = placeToReopen(location.hash, rememberedPlace(), (id) => Boolean(state.tasks[id]));
    if (place) location.replace(place);
  });

  // The task last shown. It keeps its value while the task screen is being taken
  // down, so a part of that screen that reads it at that moment still finds it.
  // (An accessor handed out by <Match> throws when read after its condition turned false.)
  const shownTask = createMemo<{ id: string; view: View } | undefined>(
    (last) => {
      const current = route();
      return current.page === 'task' ? { id: current.id, view: current.view } : last;
    },
    undefined,
    { equals: (a, b) => a?.id === b?.id && a?.view === b?.view },
  );
  // The task screen stays while the shown task changes (what was typed is kept per task as it
  // goes). It is drawn anew only when the shown task itself moves to another folder.
  let drawnFor: { id?: string; moves: number } = { moves: 0 };
  const screenKey = createMemo((times: number) => {
    const id = shownTask()?.id;
    const moves = id ? timesMoved(id) : 0;
    const moved = id !== undefined && id === drawnFor.id && moves !== drawnFor.moves;
    drawnFor = { id, moves };
    return moved ? times + 1 : times;
  }, 0);

  return (
    <div class="app">
      <Header />
      <div class="app-body">
        <Switch>
          <Match when={route().page === 'home'}>
            <Home />
          </Match>
          <Match when={route().page === 'task'}>
            {/* The task screen is fetched when first needed. If that fails, say so: a blank screen says nothing. */}
            <ErrorBoundary
              fallback={(error) => (
                <main class="page">
                  <div class="page-inner">
                    <h1 class="headline">This screen could not be loaded</h1>
                    <p class="soft">{error instanceof Error ? error.message : String(error)}</p>
                    <p>
                      <button type="button" class="btn" onClick={() => window.location.reload()}>
                        Reload the window
                      </button>
                    </p>
                  </div>
                </main>
              )}
            >
              <Suspense>
                {/* A task moved to another folder is drawn anew: its files and changes are that folder's. */}
                <For each={[screenKey()]}>{() => <TaskScreen id={shownTask()!.id} view={shownTask()!.view} />}</For>
              </Suspense>
            </ErrorBoundary>
          </Match>
          <Match when={route().page === 'issues'}>
            <Issues />
          </Match>
          <Match when={route().page === 'automations'}>
            <Automations />
          </Match>
          <Match when={route().page === 'agents'}>
            <Agents />
          </Match>
          <Match when={route().page === 'health'}>
            <Health />
          </Match>
          <Match when={route().page === 'settings'}>
            <Settings />
          </Match>
        </Switch>
      </div>
      <ProjectsRail />
      <SearchPalette />
      <Onboarding />
      <ContextMenu />
      <MoveTaskDialog />
    </div>
  );
}
