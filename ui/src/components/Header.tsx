import { createMemo, Show, type JSX } from 'solid-js';
import { lastTask, route, taskHref } from '../app/router';
import { core } from '../core/client';
import { state } from '../core/store';
import { Icon, modKey } from './bits';
import { LoadChip } from './LoadChip';
import { openSearch } from './SearchPalette';

/** The top row: the sections of the app, the same on every screen. */
export function Header(): JSX.Element {
  const needsYou = createMemo(
    () => Object.values(state.tasks).filter((task) => task.info.state === 'waiting_permission').length,
  );
  const current = (page: string) => (route().page === page ? 'page' : undefined);

  return (
    <>
      <header class="header">
        <nav class="header-nav" aria-label="Sections">
          {/* The way back to the task that was left for this page: Settings and the other pages have no other. */}
          <Show when={route().page !== 'task' && lastTask() && state.tasks[lastTask()!.id]}>
            {(task) => (
              <a
                class="nav-link nav-back"
                href={taskHref(lastTask()!.id, lastTask()!.view)}
                title={`Back to the task you came from: ${task().info.title}`}
              >
                <span aria-hidden="true">←</span>
                <span class="sr-only">Back to </span>
                <span class="nav-back-title">{task().info.title}</span>
              </a>
            )}
          </Show>
          <a class="nav-link" href="#/" aria-current={current('home')}>
            <Icon.Inbox />
            Home
            <Show when={needsYou() > 0}>
              <span class="badge" aria-label={`${needsYou()} need you`}>
                {needsYou()}
              </span>
            </Show>
          </a>
          <a class="nav-link" href="#/issues" aria-current={current('issues')}>
            Issues
          </a>
          <a class="nav-link" href="#/health" aria-current={current('health')}>
            Health
          </a>
          <a class="nav-link" href="#/automations" aria-current={current('automations')}>
            Automations
          </a>
          <a class="nav-link" href="#/agents" aria-current={current('agents')}>
            Agents
          </a>
          <a class="nav-link" href="#/">
            <Icon.Plus />
            New task
          </a>
        </nav>
        <LoadChip />
        <button type="button" class="search-link" onClick={openSearch}>
          <Icon.Search />
          Search
          <kbd>{modKey}K</kbd>
        </button>
        <a
          class="icon-button"
          href="#/settings"
          aria-label="Settings"
          title="Settings"
          aria-current={current('settings')}
        >
          <Icon.Settings />
        </a>
      </header>
      <Show when={core.status() === 'lost'}>
        <div class="link-lost" role="status">
          The core is not answering. Agents keep working if it is still running; this page reconnects by itself.
        </div>
      </Show>
    </>
  );
}
