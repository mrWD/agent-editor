import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** The token of a Jira on a company's own server. */
export const JIRA_TOKEN = 'jira_good';

/** The smallest picture there is: one see-through dot. */
const DOT = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const ISSUES = [
  { id: '10214', key: 'APP-214', summary: 'Login allows unlimited attempts', labels: ['auth'], priority: 'High' },
  { id: '10215', key: 'APP-215', summary: 'Orders need pagination', labels: [], priority: 'Medium' },
  { id: '10007', key: 'OPS-7', summary: 'Rotate the keys', labels: [], priority: 'Low' },
];
/** The ones assigned to whoever the token belongs to. */
const MINE = ['APP-214', 'OPS-7'];

export type FakeJira = {
  url: string;
  server: Server;
  /** The status each issue is in now, by its key. */
  status: Record<string, string>;
};

const statusOf = (name: string) => ({
  name,
  statusCategory: { key: name === 'To Do' ? 'new' : name === 'Done' ? 'done' : 'indeterminate' },
});

/**
 * A server of the test's own that answers as a Jira Data Center does. The real one is never reached.
 */
export async function startJira(port = 0): Promise<FakeJira> {
  const status: Record<string, string> = {};
  const server = createServer((request, response) => {
    const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { pathname, searchParams } = new URL(request.url ?? '/', at);
    const answer = (code: number, body?: unknown) => {
      response.writeHead(code, { 'content-type': 'application/json' });
      response.end(body === undefined ? undefined : JSON.stringify(body));
    };
    let sent = '';
    request.on('data', (chunk) => (sent += String(chunk)));
    request.on('end', () => {
      if (request.headers.authorization !== `Bearer ${JIRA_TOKEN}`) return answer(401, { message: 'Unauthorized' });
      const place = pathname.replace(/^\/rest\/api\/2\//, '');
      const issue = (one: (typeof ISSUES)[number], whole = false) => ({
        id: one.id,
        key: one.key,
        fields: {
          summary: one.summary,
          description:
            'h2. What is wrong\n*Anyone* may try {{/login}} as often as they like.\n\n# Open the sign-in page\n# Try ten passwords\n\n' +
            '||Tries||Answer||\n|5|200|\n|50|200|\n\n{code:ts}\nconst limit = Infinity;\n{code}\n!shot.png|width=300!',
          status: statusOf(status[one.key] ?? 'To Do'),
          labels: one.labels,
          assignee: MINE.includes(one.key) ? { name: 'ann', displayName: 'Ann Lee' } : null,
          updated: '2026-11-12T19:05:30.000+0000',
          project: { key: one.key.split('-')[0], name: one.key.startsWith('APP') ? 'The app' : 'Operations' },
          priority: { name: one.priority },
          ...(whole
            ? {
                reporter: { name: 'bob', displayName: 'Bob Ray' },
                created: '2026-11-10T08:00:00.000+0000',
                attachment: [
                  {
                    filename: 'shot.png',
                    mimeType: 'image/png',
                    content: `${at}/secure/attachment/1/shot.png`,
                  },
                ],
                comment: {
                  comments: [
                    {
                      author: { name: 'bob', displayName: 'Bob Ray' },
                      created: '2026-11-11T08:00:00.000+0000',
                      body: '[~ann] five a minute is *enough*.',
                    },
                  ],
                },
              }
            : {}),
        },
      });
      if (pathname === '/secure/attachment/1/shot.png') {
        response.writeHead(200, { 'content-type': 'image/png' });
        return response.end(DOT);
      }
      if (place === 'myself') return answer(200, { name: 'ann', displayName: 'Ann Lee' });
      if (place === 'project')
        return answer(200, [
          { key: 'APP', name: 'The app' },
          { key: 'OPS', name: 'Operations' },
        ]);
      if (place === 'search') {
        const jql = searchParams.get('jql') ?? '';
        const project = /project = "(\w+)"/.exec(jql)?.[1];
        const found = ISSUES.filter((one) => (project ? one.key.startsWith(`${project}-`) : MINE.includes(one.key)));
        return answer(200, { issues: found.filter((one) => status[one.key] !== 'Done').map((one) => issue(one)) });
      }
      const [, asked, what] = /^issue\/([^/]+)(?:\/(\w+))?$/.exec(place) ?? [];
      const one = ISSUES.find((known) => known.key === asked || known.id === asked);
      if (!one) return answer(404, { errorMessages: ['Issue Does Not Exist'], errors: {} });
      if (what === 'remotelink') return answer(200, []);
      if (what === 'transitions' && request.method === 'POST') {
        const step = (JSON.parse(sent) as { transition: { id: string } }).transition.id;
        status[one.key] = step === '2' ? 'Done' : 'In Progress';
        return answer(204);
      }
      if (what === 'transitions')
        return answer(200, {
          transitions: [
            { id: '1', name: 'Start', to: statusOf('In Progress') },
            { id: '2', name: 'Finish', to: statusOf('Done') },
          ],
        });
      answer(200, issue(one, true));
    });
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, status };
}
