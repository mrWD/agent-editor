import { createSignal, Show, type JSX } from 'solid-js';
import { bitbucketWanted } from '../core/bitbucket';
import { installerName, installTool, missingTool } from '../core/tools';
import { BitbucketWanted } from './BitbucketConnect';

/**
 * The red line a card shows when the code host could not be asked. When the reason is that `gh` or
 * `glab` is not on this computer, it says so in plain words and installs it with one press. When it is
 * that nobody connected the project's Bitbucket yet, it connects it there and then.
 * The cards look again by themselves once it is there: the core tells them (`tools.changed`).
 */
export function ToolProblem(props: {
  said: string;
  /** A button of the card's own at the end of the line, such as Dismiss. */
  end?: JSX.Element;
}): JSX.Element {
  const tool = () => missingTool(props.said);
  const [installing, setInstalling] = createSignal(false);
  /** What the package manager said when it could not install. */
  const [failed, setFailed] = createSignal<string | null>(null);

  const install = async (name: string) => {
    if (installing()) return;
    setInstalling(true);
    setFailed(null);
    try {
      await installTool(name as 'gh' | 'glab');
    } catch (error) {
      setFailed(error instanceof Error ? error.message : String(error));
    } finally {
      setInstalling(false);
    }
  };

  return (
    <Show
      when={tool()}
      fallback={
        <Show
          when={bitbucketWanted(props.said)}
          fallback={
            <p class="banner danger flush" role="alert">
              <span class="grow">{props.said}</span>
              {props.end}
            </p>
          }
        >
          {(host) => <BitbucketWanted host={host()} said={props.said} />}
        </Show>
      }
    >
      {(name) => (
        <div class="tool-missing" role="alert" aria-label={`${name()} is not installed`}>
          <div class="tool-missing-text">
            <strong>
              <span class="mono">{name()}</span> is not installed
            </strong>
            <span class="fine">
              {name() === 'glab' ? 'GitLab' : 'GitHub'} is reached through it: merge requests, pipelines and issues.
            </span>
          </div>
          <button
            type="button"
            class="btn small primary"
            disabled={installing()}
            title={`Installs ${name()} with ${installerName()}. Signing in stays with you: ${name()} auth login.`}
            onClick={() => void install(name())}
          >
            {installing() ? `Installing ${name()}…` : `Install ${name()}`}
          </button>
          <Show when={installing()}>
            <p class="fine tool-missing-note">{installerName()} is at work. It may take a minute.</p>
          </Show>
          <Show when={failed()}>{(why) => <p class="tool-missing-note danger">{why()}</p>}</Show>
        </div>
      )}
    </Show>
  );
}
