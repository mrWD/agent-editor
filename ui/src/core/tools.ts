import { core } from './client';

/**
 * The command-line tools GitHub and GitLab are reached through, `gh` and `glab`: which one a
 * message from the core says is missing, and having it installed from the app.
 */

export type HostTool = 'gh' | 'glab';

/** The tool a message from the core says is not on this computer, or `null` when it says something else. */
export function missingTool(said: string | null | undefined): HostTool | null {
  const found = /The `(gh|glab)` command was not found/.exec(said ?? '');
  return found ? (found[1] as HostTool) : null;
}

/** What installs it on this computer, in words for a button's hint. */
export function installerName(platform = typeof navigator === 'undefined' ? '' : navigator.platform): string {
  return /^Win/i.test(platform) ? 'winget' : 'Homebrew';
}

/**
 * Installs the tool. Resolves once it is there; every card that said it was missing is told
 * (`tools.changed`) and looks again. Rejects with what the package manager said.
 */
export function installTool(tool: HostTool) {
  return core.request<Record<string, never>>('tools.install', { tool });
}
