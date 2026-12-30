import type { JSX } from 'solid-js';
import type { Tracker } from '../core/trackers';

const drawn = {
  width: '13',
  height: '13',
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': '1.6',
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
  'aria-hidden': 'true',
} as const;

/** Where an issue lives, as the mark before its key: Linear's slashed ring, Jira's diamond, GitHub's dotted ring, GitLab's page, Bitbucket's bucket, Sentry's triangle. */
export type IssueHost = Tracker | 'sentry';

export function HostMark(props: { host: IssueHost }): JSX.Element {
  return (
    <svg {...drawn} class={`host-mark host-${props.host}`}>
      {props.host === 'linear' && (
        <>
          <circle cx="8" cy="8" r="5.5" />
          <path d="M4.2 11.8l7.6-7.6" />
        </>
      )}
      {props.host === 'jira' && (
        <>
          <path d="M8 2l6 6-6 6-6-6z" />
          <path d="M8 6.2L9.8 8 8 9.8 6.2 8z" />
        </>
      )}
      {props.host === 'github' && (
        <>
          <circle cx="8" cy="8" r="5.5" />
          <circle cx="8" cy="8" r="1.2" fill="currentColor" />
        </>
      )}
      {props.host === 'gitlab' && <path d="M3.5 2.5h9v11h-9zM6 2.5v11" />}
      {props.host === 'bitbucket' && <path d="M2.5 3h11l-1.6 10H4.1zM6 6.3h4l-.6 3.4H6.6z" />}
      {props.host === 'sentry' && <path d="M8 2.5l6 10.5H2z" />}
    </svg>
  );
}

/** The mark of a merge or pull request: a branch that goes into another. */
export function RequestMark(): JSX.Element {
  return (
    <svg {...drawn} class="host-mark host-request">
      <circle cx="4" cy="3.5" r="1.5" />
      <circle cx="4" cy="12.5" r="1.5" />
      <circle cx="12" cy="12.5" r="1.5" />
      <path d="M4 5v6M12 11V6.5a2 2 0 0 0-2-2H7.5M9 3L7.5 4.5 9 6" />
    </svg>
  );
}
