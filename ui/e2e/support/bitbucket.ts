import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** The token of both stand-ins, and the e-mail the one of the cloud wants beside it. */
export const BITBUCKET_TOKEN = 'bitbucket_good';
export const BITBUCKET_EMAIL = 'ann@example.com';

type Sent = {
  title?: string;
  description?: string;
  source?: { branch: { name: string } };
  destination?: { branch: { name: string } };
  content?: { raw: string };
};

export type FakeBitbucket = {
  url: string;
  server: Server;
  /** What was changed there, in the order it was asked for: the way and the place within the repository. */
  changed: string[];
  /** The replies written under the comment about a line. */
  replies: string[];
};

/**
 * A server of the test's own that answers as Bitbucket Cloud does to an e-mail with its token (under
 * `/2.0`), and, as far as connecting it goes, as a company's own does to a token alone (under `/rest`).
 * The request of any repository is opened, waits at a step of its pipeline, and is merged.
 */
export async function startBitbucket(): Promise<FakeBitbucket> {
  const cloud = `Basic ${Buffer.from(`${BITBUCKET_EMAIL}:${BITBUCKET_TOKEN}`).toString('base64')}`;
  const changed: string[] = [];
  const replies: string[] = [];
  const opened: Record<string, { sent: Sent; state: string }> = {};
  let deploy: 'waits' | 'runs' | 'stopped' = 'waits';
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url ?? '/', 'http://127.0.0.1');
    const answer = (code: number, body?: unknown) => {
      response.writeHead(code, { 'content-type': 'application/json', 'x-ausername': 'ann' });
      response.end(body === undefined ? undefined : JSON.stringify(body));
    };
    const page = (...values: unknown[]) => answer(200, { values, isLastPage: true });
    let text = '';
    request.on('data', (chunk) => (text += String(chunk)));
    request.on('end', () => {
      const own = pathname.startsWith('/rest/');
      if (request.headers.authorization !== (own ? `Bearer ${BITBUCKET_TOKEN}` : cloud)) return answer(401);
      if (own)
        return page(...(pathname.endsWith('/users') ? [{ name: 'ann', slug: 'ann', displayName: 'Ann Lee' }] : []));
      if (pathname === '/2.0/user') return answer(200, { uuid: '{ann}', display_name: 'Ann Lee' });

      const [, slug = '', place = ''] = /^\/2\.0\/repositories\/([^/]+\/[^/]+)\/(.*)$/.exec(pathname) ?? [];
      const sent = (text === '' ? {} : JSON.parse(text)) as Sent;
      if (request.method !== 'GET') changed.push(`${request.method} ${decodeURIComponent(place)}`);
      const held = opened[slug];
      const pull = () => ({
        id: 7,
        title: held?.sent.title,
        summary: { raw: held?.sent.description },
        state: held?.state,
        draft: false,
        author: { uuid: '{bob}', display_name: 'Bob Ray' },
        source: {
          branch: held?.sent.source?.branch,
          commit: { hash: 'abcdef012345' },
          repository: { full_name: slug },
        },
        destination: {
          branch: { ...held?.sent.destination?.branch, merge_strategies: ['merge_commit', 'squash'] },
          repository: { full_name: slug },
        },
        participants: [],
        reviewers: [],
        links: { html: { href: `https://bitbucket.org/${slug}/pull-requests/7` } },
        created_on: '2026-11-12T08:00:00+00:00',
        updated_on: '2026-11-12T09:00:00+00:00',
      });
      switch (`${request.method} ${decodeURIComponent(place)}`) {
        case 'GET pullrequests':
          return held ? page(pull()) : page();
        case 'POST pullrequests':
          opened[slug] = { sent, state: 'OPEN' };
          return answer(201, { id: 7 });
        case 'GET pullrequests/7':
          return answer(200, pull());
        case 'GET pullrequests/7/mergeability/checks':
          return page({ type: 'git_mergeability_check', status: 'PASSED', reason: 'clean' });
        case 'GET pullrequests/7/comments':
          return page({
            id: 2,
            content: { raw: 'Why six?' },
            user: { display_name: 'Bob Ray' },
            inline: { path: 'src/middleware/rateLimit.ts', to: 3 },
            created_on: '2026-11-12T11:00:00+00:00',
            links: { html: { href: `https://bitbucket.org/${slug}/pull-requests/7/_/diff#comment-2` } },
          });
        case 'POST pullrequests/7/comments':
          replies.push(sent.content?.raw ?? '');
          return answer(201, { id: 3 });
        case 'POST pullrequests/7/merge':
          held!.state = 'MERGED';
          return answer(200, pull());
        case 'GET pipelines':
          return page({
            uuid: '{0a-1}',
            build_number: 12,
            state:
              deploy === 'stopped'
                ? { name: 'COMPLETED', result: { name: 'STOPPED' } }
                : { name: 'IN_PROGRESS', stage: { name: deploy === 'waits' ? 'PAUSED' : 'RUNNING' } },
            target: { type: 'pipeline_ref_target', commit: { hash: 'abcdef012345' }, selector: { type: 'default' } },
          });
        case 'GET pipelines/{0a-1}/steps':
          return page(
            { uuid: '{b-1}', name: 'Test', state: { name: 'COMPLETED', result: { name: 'SUCCESSFUL' } } },
            {
              uuid: '{b-2}',
              name: 'Deploy',
              state: {
                waits: { name: 'PENDING', stage: { name: 'PAUSED' } },
                runs: { name: 'IN_PROGRESS', stage: { name: 'RUNNING' } },
                stopped: { name: 'COMPLETED', result: { name: 'STOPPED' } },
              }[deploy],
            },
          );
        case 'POST pipelines/{0a-1}/steps/{b-2}/start':
          deploy = 'runs';
          return answer(202);
        case 'POST pipelines/{0a-1}/stopPipeline':
          deploy = 'stopped';
          return answer(204);
        default:
          return page();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, changed, replies };
}
