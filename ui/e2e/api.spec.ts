import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Locator } from '@playwright/test';
import { AGENT_BINARY } from './support/core';
import { expect, test, unique, writeIn, type App } from './support/fixtures';

const KEY = 'Bearer shop-key';

/**
 * The description of the shop's API. `ofTask` is how the task's branch has it: placing an
 * order needs a count, an order no longer says its total, and there is a new operation.
 */
function description(ofTask: boolean) {
  const order = {
    type: 'object',
    required: ofTask ? ['id'] : ['id', 'total'],
    properties: ofTask ? { id: { type: 'integer' } } : { id: { type: 'integer' }, total: { type: 'number' } },
  };
  const placing = {
    type: 'object',
    required: ofTask ? ['sku', 'count'] : ['sku'],
    properties: {
      sku: { type: 'string', example: 'tea-1' },
      ...(ofTask ? { count: { type: 'integer', minimum: 1 } } : {}),
    },
  };
  return {
    openapi: '3.1.0',
    info: { title: 'Shop', version: '0.3' },
    paths: {
      '/health': { get: { summary: 'Whether it is up', responses: { '200': {} } } },
      '/orders': {
        post: {
          summary: 'Place an order',
          requestBody: { required: true, content: { 'application/json': { schema: placing } } },
          responses: { '201': { content: { 'application/json': { schema: order } } } },
        },
      },
      '/orders/{id}': {
        get: {
          summary: 'One order',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'integer' } },
            { name: 'expand', in: 'query', schema: { type: 'string' } },
          ],
          responses: { '200': {}, '404': {} },
        },
      },
      ...(ofTask ? { '/gifts': { get: { summary: 'What can be given', responses: { '200': {} } } } } : {}),
    },
  };
}

type Service = {
  address: string;
  server: Server;
  asked: string[];
  /** Where the service sends its traces, as one that runs with OpenTelemetry's instrumentation does. */
  tracesTo: string | null;
  /** Where the sampler in the service posts what it sees, as "Profile Python code" starts it. */
  profileTo: string | null;
};

/**
 * What a sampler in the service would post around one request that began now and takes 120 ms:
 * it looked every 4 ms, and saw the handler stand in a quadratic walk for the first three
 * quarters and wait for the rest. The base, before the task's change, walked for a fifth of
 * that time and then summed everything up, in a function the task no longer has.
 */
function looksAround(now: number, ofTask = true) {
  const nanos = (ms: number) => Math.round((now + ms) * 1_000_000);
  const [samples, ticks]: [unknown[], unknown[]] = [[], []];
  let used = 0;
  for (let at = -40; at <= 400; at += 4) {
    const walking = at >= 0 && at < (ofTask ? 90 : 70);
    if (walking) used += 4_000_000;
    ticks.push([nanos(at), used]);
    if (at >= 0 && at < 120) {
      const inner = ofTask || at < 20 ? ['app/pairs.py', 'pairs', ofTask ? 12 : 9] : ['app/totals.py', 'sum_all', 4];
      const stack = walking ? [['app/reports.py', 'report', 30], inner] : [['app/reports.py', 'report', 30]];
      samples.push([nanos(at), walking ? 'own' : 'wait', stack]);
    }
  }
  return { pid: ofTask ? 4242 : 4141, every: 4, samples, ticks, collections: [[nanos(10), 24_000_000]] };
}

/**
 * What a service with instrumentation would send for one request, under the trace the request
 * named: the request took 200 ms; it read a list, then one row thirteen times; it called
 * another service, which answered 404. The base reads one row twice as many times.
 */
function spansOf(traceparent: string, ofTask: boolean) {
  const [, trace, parent] = traceparent.split('-');
  const ms = (n: number) => String(n * 1_000_000);
  const span = (id: string, under: string, kind: number, from: number, to: number, said: Record<string, string>) => ({
    traceId: trace,
    spanId: id.padStart(16, '0'),
    parentSpanId: under.padStart(16, '0'),
    name: 'GET /traced',
    kind,
    startTimeUnixNano: ms(from),
    endTimeUnixNano: ms(to),
    attributes: Object.entries(said).map(([key, value]) => ({ key, value: { stringValue: value } })),
  });
  const read = (text: string) => ({ 'db.system': 'postgresql', 'db.statement': text });
  const spans = [
    span('aa', parent, 2, 0, 200, { 'http.route': '/traced' }),
    span('b0', 'aa', 3, 2, 10, read('select id from orders')),
    ...Array.from({ length: ofTask ? 13 : 26 }, (_, at) =>
      span(`c${at.toString(16)}`, 'aa', 3, 12 + at * 2, 13 + at * 2, read('select sku from orders where id = $1')),
    ),
    span('d0', 'aa', 3, 50, 80, {
      'http.method': 'GET',
      'http.url': 'http://prices.local/now?key=k',
      'http.status_code': '404',
    }),
  ];
  return { resourceSpans: [{ scopeSpans: [{ scope: { name: 'stand-in' }, spans }] }] };
}

/**
 * A service of the test's own that describes itself the way FastAPI does and answers a few requests.
 * It writes down what it was asked. Two things it says are not in its description: a report whose
 * sum the task's branch counts differently, and the number of the call, which is another every time.
 */
async function startService(ofTask: boolean): Promise<Service> {
  const asked: string[] = [];
  const service: Service = {
    address: '',
    server: undefined as unknown as Server,
    asked,
    tracesTo: null,
    profileTo: null,
  };
  let calls = ofTask ? 100 : 0;
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://shop');
    if (url.pathname !== '/openapi.json') asked.push(`${request.method} ${url.pathname}`);
    const say = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json', 'x-served-by': 'shop' });
      response.end(JSON.stringify(body));
    };
    let sent = '';
    request.on('data', (chunk) => (sent += chunk));
    request.on('end', () => {
      if (url.pathname === '/openapi.json') return say(200, description(ofTask));
      if (url.pathname === '/health') return say(200, { up: true });
      if (url.pathname === '/report') return say(200, { rows: [{ day: 'Mon', sum: ofTask ? 41 : 40 }] });
      if (url.pathname === '/now') return say(200, { made: calls++, zone: 'UTC' });
      // The slowest of the task's requests, by far more than the noise of a busy machine (a few ms),
      // and still made fast by the task's branch: the base takes three times as long.
      if (url.pathname === '/slow') return void setTimeout(() => say(200, { done: true }), ofTask ? 30 : 90);
      if (url.pathname === '/timed') {
        // What the service says of its own time, the way a framework's middleware writes it.
        response.writeHead(200, {
          'content-type': 'application/json',
          'server-timing': 'db;dur=12.5;desc="Database", app;dur=3.1',
        });
        return response.end('{"timed":true}');
      }
      if (url.pathname === '/profiled') {
        // The sampler's looks go out at once; the answer takes as long as the looks say it did.
        const body = JSON.stringify(looksAround(Date.now(), ofTask));
        const posted = service.profileTo
          ? fetch(service.profileTo, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
          : Promise.resolve(null);
        void posted.catch(() => undefined).then(() => setTimeout(() => say(200, { profiled: true }), 120));
        return;
      }
      if (url.pathname === '/traced') {
        const named = request.headers.traceparent;
        // The trace goes out a moment after the answer, as an exporter sends it.
        if (typeof named === 'string' && service.tracesTo)
          setTimeout(() => {
            void fetch(`${service.tracesTo}/v1/traces`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(spansOf(named, ofTask)),
            }).catch(() => undefined);
          }, 100);
        return say(200, { traced: true });
      }
      if (url.pathname === '/orders' && request.method === 'POST') {
        if (request.headers.authorization !== KEY) return say(401, { detail: 'Not signed in' });
        const asked = JSON.parse(sent || '{}') as { sku?: string; count?: number };
        return say(201, { id: 7, sku: asked.sku, count: asked.count });
      }
      const order = /^\/orders\/(\d+)$/.exec(url.pathname);
      if (order)
        return say(order[1] === '7' ? 200 : 404, { id: Number(order[1]), expand: url.searchParams.get('expand') });
      return say(404, { detail: 'Not found' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  service.address = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  service.server = server;
  return service;
}

/** A type as introspection nests it: `Order`, `Order!`, `[Order!]!`. */
function gqlType(written: string): unknown {
  if (written.endsWith('!')) return { kind: 'NON_NULL', name: null, ofType: gqlType(written.slice(0, -1)) };
  if (written.startsWith('[')) return { kind: 'LIST', name: null, ofType: gqlType(written.slice(1, -1)) };
  const kinds: Record<string, string> = { Order: 'OBJECT', Buyer: 'OBJECT', NewOrder: 'INPUT_OBJECT', State: 'ENUM' };
  return { kind: kinds[written] ?? 'SCALAR', name: written, ofType: null };
}

const gqlInput = (name: string, kind: string) => ({ name, defaultValue: null, type: gqlType(kind) });

const gqlField = (name: string, args: [string, string][], gives: string, about: string | null = null) => ({
  name,
  description: about,
  isDeprecated: false,
  args: args.map(([arg, kind]) => gqlInput(arg, kind)),
  type: gqlType(gives),
});

/**
 * The schema of the shop, as its introspection gives it. `ofTask` is how the task's branch has
 * it: placing an order needs a count, an order no longer says its total, and there is a new query.
 */
function schema(ofTask: boolean) {
  const queries = [
    gqlField('orders', [['state', 'State']], '[Order!]!', 'The orders of the shop.'),
    gqlField('order', [['id', 'ID!']], 'Order'),
    gqlField('up', [], 'Boolean!'),
    ...(ofTask ? [gqlField('gifts', [], '[String!]!')] : []),
  ];
  const order = [
    gqlField('id', [], 'ID!'),
    ...(ofTask ? [] : [gqlField('total', [], 'Float!')]),
    gqlField('buyer', [], 'Buyer'),
  ];
  const placing = [gqlInput('sku', 'String!'), ...(ofTask ? [gqlInput('count', 'Int!')] : [])];
  return {
    data: {
      __schema: {
        queryType: { name: 'Query' },
        mutationType: { name: 'Mutation' },
        types: [
          { kind: 'OBJECT', name: 'Query', fields: queries },
          {
            kind: 'OBJECT',
            name: 'Mutation',
            fields: [gqlField('placeOrder', [['order', 'NewOrder!']], 'Order!')],
          },
          { kind: 'OBJECT', name: 'Order', fields: order },
          { kind: 'OBJECT', name: 'Buyer', fields: [gqlField('name', [], 'String!')] },
          { kind: 'INPUT_OBJECT', name: 'NewOrder', inputFields: placing },
          { kind: 'ENUM', name: 'State', enumValues: [{ name: 'OPEN' }, { name: 'PAID' }] },
          { kind: 'SCALAR', name: 'String' },
          { kind: 'SCALAR', name: 'ID' },
        ],
      },
    },
  };
}

type Asked = { query: string; variables?: Record<string, unknown> };

/**
 * A service of the test's own that speaks GraphQL at `/graphql`: it gives its schema when asked
 * for it and answers two queries and a mutation. It writes down what it was sent. It says "no"
 * the way GraphQL does: with a status that says all is well, and `errors` in the body.
 */
async function startGraphql(ofTask: boolean): Promise<{ address: string; server: Server; asked: Asked[] }> {
  const asked: Asked[] = [];
  const server = createServer((request, response) => {
    let sent = '';
    request.on('data', (chunk) => (sent += chunk));
    request.on('end', () => {
      const say = (status: number, body: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(body));
      };
      if (request.method !== 'POST' || request.url !== '/graphql') return say(404, { detail: 'Not found' });
      const one = JSON.parse(sent || '{}') as Asked;
      if (one.query.includes('__schema')) return say(200, schema(ofTask));
      asked.push(one);
      if (one.query.includes('placeOrder')) {
        const sku = (one.variables?.order as { sku?: string } | undefined)?.sku;
        return sku
          ? say(200, { data: { placeOrder: { id: '8' } } })
          : say(200, { data: null, errors: [{ message: 'A sku is needed', path: ['placeOrder'] }] });
      }
      if (one.query.includes('orders'))
        return say(200, { data: { orders: [{ id: '7', state: one.variables?.state ?? null }] } });
      return say(200, { errors: [{ message: 'Cannot query that' }] });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { address: `127.0.0.1:${(server.address() as AddressInfo).port}`, server, asked };
}

/**
 * The practice service that speaks gRPC: a real server over HTTP/2 with reflection, started as a
 * program of its own on a free port. `--base` is the shop as it was before the task.
 */
async function startGrpc(...flags: string[]): Promise<{ address: string; child: ChildProcess }> {
  const child = spawn(AGENT_BINARY, ['grpc', ...flags], { stdio: ['ignore', 'pipe', 'inherit'] });
  const address = await new Promise<string>((resolve, reject) => {
    let said = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      said += chunk.toString();
      const found = /listening on (\S+)/.exec(said);
      if (found) resolve(found[1]!);
    });
    child.once('error', reject);
    child.once('exit', (code) =>
      reject(new Error(`The practice service of gRPC ended with ${code} before it listened`)),
    );
  });
  return { address, child };
}

/** A task with the API of the Preview on show. */
async function openApi(app: App, folder: string) {
  await app.openHome();
  await app.createTask({ text: unique('Describe the limiter'), folder });
  await app.showView('Preview');
  const view = app.page.getByRole('region', { name: 'Preview', exact: true });
  await view
    .getByRole('group', { name: 'What to preview on' })
    .getByRole('button', { name: 'API', exact: true })
    .click();
  return view;
}

test.describe('The API of a task', () => {
  let task: Service;
  let base: Service;
  test.beforeEach(async () => {
    [task, base] = await Promise.all([startService(true), startService(false)]);
  });
  test.afterEach(async () => {
    await Promise.all([task, base].map((one) => new Promise((resolve) => one.server.close(resolve))));
  });

  test('API-01 API-02 the operations of the running service are listed, a request is sent and its answer is shown with the status and the time', async ({
    app,
    project,
  }) => {
    const view = await openApi(app, (await project()).dir);
    // Nothing runs and no file describes the API: that is said, and any request can still be written.
    await expect(view.getByRole('status')).toContainText('No description of the API was found among the files');
    const list = view.getByRole('navigation', { name: 'What the API offers' });
    await expect(list.locator('.api-row')).toHaveText(['Any request']);

    await view.getByLabel('Address of the service').fill(task.address);
    await view.getByLabel('Address of the service').press('Enter');
    await expect(view).toContainText('Shop 0.3, as the service gives it at /openapi.json');
    await expect(list.locator('.api-row')).toHaveText([
      /GET\s*\/gifts/,
      /GET\s*\/health/,
      /POST\s*\/orders/,
      /GET\s*\/orders\/\{id\}/,
      'Any request',
    ]);

    // The first operation is on show at once. A path with a blank is not sent before the blank is filled.
    const request = view.getByRole('region', { name: 'Request' });
    await list.getByRole('button', { name: /orders\/\{id\}/ }).click();
    await expect(request.getByRole('heading')).toContainText('GET/orders/{id}');
    await expect(request.getByRole('button', { name: 'Send' })).toBeDisabled();
    await expect(request).toContainText('Fill in id in the path.');
    await request.getByLabel('id').fill('7');
    await request.getByLabel('expand').fill('lines & buyer');
    await expect(request.getByLabel('Where the request goes')).toHaveText(
      `GET http://${task.address}/orders/7?expand=lines%20%26%20buyer`,
    );
    await request.getByRole('button', { name: 'Send' }).click();
    const answer = request.getByRole('region', { name: 'Answer' });
    await expect(answer.locator('.tag')).toHaveText('200 OK');
    await expect(answer).toContainText(/\d+ ms · \d+ B/);
    await expect(answer.getByLabel('Body of the answer')).toHaveText('{\n  "id": 7,\n  "expand": "lines & buyer"\n}');
    await answer.getByText('Headers of the answer').click();
    await expect(answer.locator('.api-headers')).toContainText('x-served-by');

    // An answer that says "no" is shown as an answer; what was typed for one operation waits while another is tried.
    await request.getByLabel('id').fill('8');
    await request.getByRole('button', { name: 'Send' }).click();
    await expect(answer.locator('.tag')).toHaveText('404 Not Found');
    await list.getByRole('button', { name: /health/ }).click();
    await request.getByRole('button', { name: 'Send' }).click();
    await expect(answer.getByLabel('Body of the answer')).toHaveText('{\n  "up": true\n}');
    await list.getByRole('button', { name: /orders\/\{id\}/ }).click();
    await expect(request.getByLabel('id')).toHaveValue('8');
    await expect(answer.locator('.tag')).toHaveText('404 Not Found');

    // A request the description does not know: any method, any path.
    await list.getByRole('button', { name: 'Any request' }).click();
    await request.getByLabel('Method').selectOption('DELETE');
    await request.getByLabel('Path of the request').fill('/nowhere');
    await request.getByRole('button', { name: 'Send' }).click();
    await expect(answer.locator('.tag')).toHaveText('404 Not Found');
    await expect(answer.getByLabel('Body of the answer')).toContainText('"detail": "Not found"');

    // Left and come back to, the view opens on the API with everything where it was.
    await app.showView('Code');
    await app.showView('Preview');
    await expect(request.getByLabel('Path of the request')).toHaveValue('/nowhere');
    await expect(answer.locator('.tag')).toHaveText('404 Not Found');
  });

  test('API-03 a body starts from the description, a header kept for the project goes with every request, and an answer is shown to the agent without it', async ({
    app,
    project,
  }) => {
    const view = await openApi(app, (await project()).dir);
    await view.getByLabel('Address of the service').fill(task.address);
    await view.getByLabel('Address of the service').press('Enter');
    const list = view.getByRole('navigation', { name: 'What the API offers' });
    const request = view.getByRole('region', { name: 'Request' });
    const answer = request.getByRole('region', { name: 'Answer' });
    await list.getByRole('button', { name: /POST/ }).click();
    await expect(request.getByLabel('Body')).toHaveValue('{\n  "count": 1,\n  "sku": "tea-1"\n}');

    // A body that is not JSON is not sent.
    await request.getByLabel('Body').fill('{sku: tea}');
    await expect(request.getByRole('button', { name: 'Send' })).toBeDisabled();
    await expect(request).toContainText('The body is not JSON');
    await request.getByLabel('Body').fill('{"sku": "tea-2", "count": 3}');
    await request.getByRole('button', { name: 'Send' }).click();
    await expect(answer.locator('.tag')).toHaveText('401 Unauthorized');

    // The key is kept once, for the project, and goes with every request from then on.
    await view.getByRole('button', { name: 'Set up' }).click();
    const setup = view.getByRole('form', { name: 'How the API is read' });
    await setup.getByLabel('Headers for every request').fill('Authorization shop-key');
    await setup.getByRole('button', { name: 'Save' }).click();
    await expect(view.getByRole('alert')).toContainText('is not a header');
    await setup.getByLabel('Headers for every request').fill(`Authorization: ${KEY}`);
    await setup.getByRole('button', { name: 'Save' }).click();
    await expect(setup).toHaveCount(0);
    await request.getByRole('button', { name: 'Send' }).click();
    await expect(answer.locator('.tag')).toHaveText('201 Created');
    await expect(answer.getByLabel('Body of the answer')).toContainText('"sku": "tea-2"');

    // Shown to the agent, the answer stands above the message box and goes with the next message, without the key.
    await answer.getByRole('button', { name: 'Show it to the agent' }).click();
    await expect(answer).toContainText('It goes along with your next message.');
    const card = app.conversation.getByRole('region', { name: 'From the preview: POST /orders answered 201' });
    await expect(card).toContainText('Authorization: (kept for the project, not shown)');
    await expect(card).not.toContainText('shop-key');
    await card.getByPlaceholder('Say what is wrong here').fill('the count is missing');
    await app.say('Why?');
    const said = app.conversation.locator('.bubble').last();
    await expect(said).toContainText('The user shows you this from the preview: POST /orders answered 201.');
    await expect(said).toContainText('They say: "the count is missing"');
    await expect(said).toContainText('Answered 201 Created');
    await expect(card).toHaveCount(0);
  });

  test('API-04 API-05 against a service that runs the base, what the task changed in the contract is weighed and its operations come first', async ({
    app,
    project,
  }) => {
    const view = await openApi(app, (await project()).dir);
    await view.getByLabel('Address of the service').fill(task.address);
    await view.getByLabel('Address of the service').press('Enter');
    const list = view.getByRole('navigation', { name: 'What the API offers' });
    await expect(list.locator('.api-row')).toHaveCount(5);

    // Without a base there is nothing to compare with, and the view says what to give.
    await view.getByRole('button', { name: 'Contract', exact: true }).click();
    const contract = view.getByRole('region', { name: 'What the task changes in the contract' });
    await expect(contract).toContainText('give the address of a service that runs the base branch');

    await view.getByRole('button', { name: 'Set up' }).click();
    const setup = view.getByRole('form', { name: 'How the API is read' });
    await setup.getByLabel('A service that runs the base branch').fill(base.address);
    await setup.getByRole('button', { name: 'Save' }).click();
    await expect(view.getByRole('button', { name: '2 breaking, 1 safe' })).toHaveAttribute('aria-pressed', 'true');
    await expect(contract.getByRole('heading', { level: 2 })).toHaveText(`2 breaking, 1 safe against ${base.address}`);
    await expect(contract.getByRole('listitem')).toHaveText([
      /^POST \/ordersThe body now needs count/,
      /^POST \/ordersThe 201 answer no longer has total/,
      /^GET \/giftsIt is new/,
    ]);

    // Once there is something to compare with, the list holds only what the task touched, each marked.
    const scope = list.getByRole('group', { name: 'Which operations to list' });
    await expect(scope.getByRole('button', { name: 'Changed 2' })).toHaveAttribute('aria-pressed', 'true');
    await expect(list.locator('.api-row')).toHaveText([
      /GET\s*\/gifts\s*new/,
      /POST\s*\/orders\s*changed/,
      'Any request',
    ]);
    // The whole API is one press away: what the task touched stands first in it.
    await scope.getByRole('button', { name: 'All 4' }).click();
    await expect(scope.getByRole('button', { name: 'All 4' })).toHaveAttribute('aria-pressed', 'true');
    await expect(list.locator('.api-row')).toHaveText([
      /GET\s*\/gifts\s*new/,
      /POST\s*\/orders\s*changed/,
      /GET\s*\/health$/,
      /GET\s*\/orders\/\{id\}$/,
      'Any request',
    ]);
    // Pressed in the contract, an operation opens.
    await contract.getByRole('button', { name: 'POST /orders' }).first().click();
    const request = view.getByRole('region', { name: 'Request' });
    await expect(request.getByRole('heading')).toContainText('POST/orders');
    await expect(request.getByRole('list', { name: 'What the task changed here' }).getByRole('listitem')).toHaveText([
      /^Breaks clientsThe body now needs count/,
      /^Breaks clientsThe 201 answer no longer has total/,
    ]);
  });

  test('API-31 with no base running, a command of the project prints the description in a copy of the base, and the contract is compared with that', async ({
    app,
    project,
  }) => {
    // The service describes itself only in its code; here the "code" is a file a script prints.
    const shop = await project();
    shop.write('routes.json', JSON.stringify(description(false)));
    shop.write(
      'print-api.mjs',
      "import { readFileSync } from 'node:fs';\nconsole.error('reading the routes');\nconsole.log(readFileSync('routes.json', 'utf8'));\n",
    );
    shop.git(['add', '.']);
    shop.git(['commit', '-q', '-m', 'The routes']);
    const view = await openApi(app, shop.dir);
    await view.getByLabel('Address of the service').fill(task.address);
    await view.getByLabel('Address of the service').press('Enter');
    await expect(view.getByRole('navigation', { name: 'What the API offers' }).locator('.api-row')).toHaveCount(5);

    // No base runs: the view says what can be done, and that a command has to be named first.
    await view.getByRole('button', { name: 'Contract', exact: true }).click();
    const contract = view.getByRole('region', { name: 'What the task changes in the contract' });
    await expect(contract).toContainText('or press "Describe the base"');
    const describe = contract.getByRole('region', { name: 'The base, described by a command' });
    await expect(describe).toContainText(
      'Name the command of the project that prints the description of its API, under Set up',
    );

    // A command that prints something else: nothing to compare with, and why.
    await view.getByRole('button', { name: 'Set up' }).click();
    const setup = view.getByRole('form', { name: 'How the API is read' });
    await setup.getByLabel('A command that prints the description').fill('echo loading; echo "not ready" >&2');
    await setup.getByRole('button', { name: 'Save' }).click();
    await describe.getByRole('button', { name: 'Describe the base' }).click();
    await expect(describe).toContainText('What the command printed is not a description of an API');
    await expect(describe.getByLabel('What the command said')).toContainText('not ready');
    await expect(view.getByRole('button', { name: /breaking/ })).toHaveCount(0);

    // The command that prints it, run in the copy of the base: what the task changed is weighed against that.
    await view.getByRole('button', { name: 'Set up' }).click();
    await setup.getByLabel('A command that prints the description').fill('node print-api.mjs');
    await setup.getByRole('button', { name: 'Save' }).click();
    await expect(describe).toContainText('It runs node print-api.mjs in a copy of the project as it was');
    await describe.getByRole('button', { name: 'Describe the base' }).click();
    await expect(contract.getByRole('heading', { level: 2 })).toHaveText(
      /^2 breaking, 1 safe against the base at [0-9a-f]{7}, as a command of the project prints it$/,
    );
    await expect(contract.getByRole('listitem')).toHaveCount(3);
    await expect(contract.getByRole('button', { name: 'Describe the base again' })).toBeVisible();
    // The operations the task touched come first in the list, as with any other base.
    await expect(view.getByRole('button', { name: '2 breaking, 1 safe' })).toHaveAttribute('aria-pressed', 'true');
  });

  test('API-06 a description kept as a file is compared with the file where the branch started', async ({
    app,
    project,
  }) => {
    const shop = await project();
    shop.write('docs/openapi.json', JSON.stringify(description(false)));
    shop.git(['add', '.']);
    shop.git(['commit', '-q', '-m', 'Describe the API']);
    const view = await openApi(app, shop.dir);
    await expect(view).toContainText('Shop 0.3, read from docs/openapi.json');
    await expect(view.getByRole('button', { name: 'No change in the contract' })).toBeVisible();
    await expect(view.getByRole('status')).toContainText('No service of this task is running');
    // With nothing touched the whole API is listed; asked for what changed, the list says there is none.
    const scope = view.getByRole('group', { name: 'Which operations to list' });
    await expect(scope.getByRole('button', { name: 'All 3' })).toHaveAttribute('aria-pressed', 'true');
    await scope.getByRole('button', { name: 'Changed 0' }).click();
    await expect(view.getByRole('navigation', { name: 'What the API offers' })).toContainText(
      'This task changes no operation of the API.',
    );

    // The task rewrites the file: the contract says what changed, with nothing committed.
    const folder = await app.folderOf(app.taskId());
    writeIn(folder, 'docs/openapi.json', JSON.stringify(description(true)));
    await view.getByRole('button', { name: 'No change in the contract' }).click();
    const contract = view.getByRole('region', { name: 'What the task changes in the contract' });
    // The change on the disk is not told to anybody here; looking again is.
    await app.showView('Code');
    await app.showView('Preview');
    await expect(contract.getByRole('heading', { level: 2 })).toHaveText('2 breaking, 1 safe against main');
  });
  /** Puts the request on show into a set: one that is there, or a new one of this name. */
  async function addToSet(view: Locator, name: string) {
    const request = view.getByRole('region', { name: 'Request' });
    await request.getByRole('button', { name: 'Add to a set' }).click();
    const form = request.getByRole('form', { name: 'Add the request to a set' });
    const which = form.getByLabel('Which set');
    const known = await which.locator('option').allTextContents();
    if (known.includes(name)) await which.selectOption({ label: name });
    else {
      await which.selectOption({ label: 'A new set' });
      await form.getByLabel('Name of the new set').fill(name);
    }
    await form.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(request.getByRole('status')).toContainText(`Added to “${name}”.`);
  }

  /** Writes a request the description does not know, ready to be sent or kept. */
  async function anyRequest(view: Locator, path: string) {
    await view
      .getByRole('navigation', { name: 'What the API offers' })
      .getByRole('button', { name: 'Any request' })
      .click();
    await view.getByRole('region', { name: 'Request' }).getByLabel('Path of the request').fill(path);
  }

  test('API-09 a request is sent many times with one press, and the answer says its middle time and how far the times lie apart', async ({
    app,
    project,
  }) => {
    const view = await openApi(app, (await project()).dir);
    await view.getByLabel('Address of the service').fill(task.address);
    await view.getByLabel('Address of the service').press('Enter');
    const request = view.getByRole('region', { name: 'Request' });
    await view
      .getByRole('navigation', { name: 'What the API offers' })
      .getByRole('button', { name: /health/ })
      .click();
    await expect(request.getByRole('button', { name: 'Send', exact: true })).toBeVisible();

    await request.getByLabel('How many times to send').selectOption({ label: '5 times' });
    await request.getByRole('button', { name: 'Send 5 times' }).click();
    const answer = request.getByRole('region', { name: 'Answer' });
    await expect(answer.locator('.tag')).toHaveText('200 OK');
    await expect(answer).toContainText(/median [\d.]+ ms, [\d.]+(–[\d.]+)? ms over 5 · \d+ B/);
    expect(task.asked.filter((one) => one === 'GET /health')).toHaveLength(5);

    // Shown to the agent, the answer says that it is the last of five and how the times lay.
    await answer.getByRole('button', { name: 'Show it to the agent' }).click();
    const card = app.conversation.getByRole('region', { name: 'From the preview: GET /health answered 200' });
    await expect(card).toContainText(/the last of 5 sendings \(median [\d.]+ ms/);
  });

  test('API-10 API-11 requests are kept together as a set, and the set is sent in rounds: only its readings, unless told otherwise', async ({
    app,
    project,
  }) => {
    const view = await openApi(app, (await project()).dir);
    await view.getByLabel('Address of the service').fill(task.address);
    await view.getByLabel('Address of the service').press('Enter');
    const list = view.getByRole('navigation', { name: 'What the API offers' });
    const request = view.getByRole('region', { name: 'Request' });

    // Before any request is kept, the view of sets says what a set is for.
    await view.getByRole('button', { name: 'Sets', exact: true }).click();
    const sets = view.getByRole('region', { name: 'Sets of requests' });
    await expect(sets).toContainText('No requests are kept together yet.');
    await view.getByRole('button', { name: 'Sets', exact: true }).click();

    // A request whose path has a blank is not kept before the blank is filled.
    await list.getByRole('button', { name: /orders\/\{id\}/ }).click();
    await request.getByRole('button', { name: 'Add to a set' }).click();
    const form = request.getByRole('form', { name: 'Add the request to a set' });
    await form.getByLabel('Name of the new set').fill('Shop');
    await expect(form.getByRole('button', { name: 'Add', exact: true })).toBeDisabled();
    await expect(form).toContainText('Fill in id in the path.');
    await request.getByLabel('id').fill('7');
    await form.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(request.getByRole('status')).toContainText('Added to “Shop”.');
    // The next ones go into the set that is there.
    await list.getByRole('button', { name: /health/ }).click();
    await addToSet(view, 'Shop');
    await list.getByRole('button', { name: /POST/ }).click();
    await addToSet(view, 'Shop');
    await request.getByRole('button', { name: 'Open the set' }).click();

    await expect(view.getByRole('button', { name: 'Sets 1' })).toHaveAttribute('aria-pressed', 'true');
    await expect(sets.getByLabel('Set', { exact: true })).toHaveValue('Shop');
    await expect(sets).toContainText('3 requests, kept for the project');
    const kept = sets.getByRole('list', { name: 'Requests of the set' }).getByRole('listitem');
    await expect(kept).toHaveText([/GET\s*\/orders\/7/, /GET\s*\/health/, /POST\s*\/orders\s*changes data/]);
    // There is no base to compare with yet, and the view says what to give.
    await expect(sets.getByRole('button', { name: 'Compare with the base' })).toBeDisabled();
    await expect(sets).toContainText(
      'To compare with the base, give the address of a service that runs the base branch',
    );

    task.asked.length = 0;
    await sets.getByLabel('Rounds').selectOption({ label: '3 rounds' });
    await sets.getByRole('button', { name: 'Send to the task alone' }).click();
    const went = sets.getByRole('region', { name: 'How the set went' });
    await expect(went.getByRole('heading')).toHaveText(`Sent to the task at ${task.address}`);
    const rows = went.getByRole('table').locator('tbody tr');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText(/GET\s*\/orders\/7\s*200\s*[\d.]+ ms/);
    await expect(went).toContainText('3 rounds, after one more to warm it up.');
    await expect(went).toContainText('Not sent, because it changes data: POST /orders');
    // Three rounds and one to warm up, of the two readings; the request that changes data never went.
    expect(task.asked.filter((one) => one === 'GET /health')).toHaveLength(4);
    expect(task.asked).not.toContain('POST /orders');

    // Told to, the set sends what changes data too, and says what that means.
    await sets.getByLabel('Rounds').selectOption({ label: '1 round' });
    await sets.getByLabel('Also the request that changes data').check();
    await expect(sets).toContainText('A request that changes data is sent once in every round');
    await sets.getByRole('button', { name: 'Send to the task alone' }).click();
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(2)).toContainText(/POST\s*\/orders\s*401/);
    await expect(went).toContainText('1 round.');

    // Left and come back to, the view opens on the set with how it went.
    await app.showView('Code');
    await app.showView('Preview');
    await expect(rows).toHaveCount(3);

    // A request is taken out; the set is removed with two presses.
    await kept.nth(2).getByRole('button', { name: 'Take out of the set: POST /orders' }).click();
    await expect(kept).toHaveCount(2);
    await sets.getByRole('button', { name: 'Remove the set' }).click();
    await expect(kept).toHaveCount(2);
    await sets.getByRole('button', { name: 'Press again to remove' }).click();
    await expect(sets).toContainText('No requests are kept together yet.');
  });

  test('API-12 API-13 API-14 against a service that runs the base, the times stand side by side and the answers are compared field by field', async ({
    app,
    project,
  }) => {
    const view = await openApi(app, (await project()).dir);
    await view.getByLabel('Address of the service').fill(task.address);
    await view.getByLabel('Address of the service').press('Enter');
    await view.getByRole('button', { name: 'Set up' }).click();
    const setup = view.getByRole('form', { name: 'How the API is read' });
    await setup.getByLabel('A service that runs the base branch').fill(base.address);
    await setup.getByRole('button', { name: 'Save' }).click();
    await expect(setup).toHaveCount(0);

    // With a base, the list holds what the task touched; the reading wanted here is in the whole API.
    const list = view.getByRole('navigation', { name: 'What the API offers' });
    await list.getByRole('button', { name: 'All 4' }).click();
    await list.getByRole('button', { name: /health/ }).click();
    await addToSet(view, 'Dashboard');
    await anyRequest(view, '/report');
    await addToSet(view, 'Dashboard');
    await anyRequest(view, '/now');
    await addToSet(view, 'Dashboard');
    await view.getByRole('region', { name: 'Request' }).getByRole('button', { name: 'Open the set' }).click();
    const sets = view.getByRole('region', { name: 'Sets of requests' });

    base.asked.length = 0;
    task.asked.length = 0;
    await sets.getByLabel('Rounds').selectOption({ label: '3 rounds' });
    await sets.getByRole('button', { name: 'Compare with the base' }).click();
    const went = sets.getByRole('region', { name: 'How the set went' });
    await expect(went.getByRole('heading')).toHaveText(
      '2 of 3 answers are the same (1 but for what changes by itself), 1 differs',
    );
    // Both services were asked the same, four rounds each: three counted and one to warm up.
    expect(base.asked).toHaveLength(12);
    expect(task.asked).toEqual(base.asked);
    await expect(went.getByRole('columnheader')).toHaveText(['Request', 'Base', 'Task', 'Time', 'Answers']);
    const row = (path: string) => went.getByRole('row').filter({ hasText: path });
    await expect(row('/health').locator('td').nth(3)).toHaveText('the same');
    await expect(row('/report').locator('td').nth(0)).toContainText(/[\d.]+ ms/);
    await expect(row('/report').locator('td').nth(3)).toHaveText('differ');
    // Where the answers part is named by its path, with what each side has there.
    await expect(
      went.getByRole('list', { name: 'Where the answers to GET /report differ' }).getByRole('listitem'),
    ).toHaveText(['rows[0].sum40 in the base, 41 in the taskLeave it out']);
    // A number that is another with every call is not held against the task, and is said so.
    await expect(row('/now').locator('td').nth(3)).toHaveText('the samebut for what changes by itself');
    await expect(went).toContainText(
      'Changes from call to call in one service alone, so it is not held against the task: made',
    );
    await expect(went).toContainText(
      '3 rounds, after one more to warm both up. The task and the base took turns to go first.',
    );
    await expect(went).toContainText(`The base is at ${base.address}.`);

    // A field named to be left out is left out: in one round too, where nothing shows that it moves.
    await sets.getByLabel('Fields left out of the comparison').fill('sum, made');
    await sets.getByLabel('Fields left out of the comparison').press('Enter');
    await sets.getByLabel('Rounds').selectOption({ label: '1 round' });
    await sets.getByRole('button', { name: 'Compare with the base' }).click();
    await expect(went.getByRole('heading')).toHaveText('3 of 3 answers are the same');
    await expect(row('/report').locator('td').nth(3)).toHaveText('the same1 left out');

    // The table goes to the agent in words, with the next message.
    await went.getByRole('button', { name: 'Show it to the agent' }).click();
    await expect(went).toContainText('It goes along with your next message.');
    const card = app.conversation.getByRole('region', {
      name: /From the preview: "Dashboard" against the base: 3 of 3 answers are the same/,
    });
    await expect(card).toContainText(`a service that runs the base (${base.address})`);
    await expect(card).toContainText(/GET \/report: base [\d.]+ ms/);
    await expect(card).toContainText('Left out of the comparison: sum, made.');
  });
  test('API-17 API-18 a service that sends traces has the time of a request split into its own code, the database and other services, and what the numbers show is said', async ({
    app,
    project,
  }) => {
    const view = await openApi(app, (await project()).dir);
    task.tracesTo = `${app.core.url}/otlp/${app.taskId()}`;
    await view.getByLabel('Address of the service').fill(task.address);
    await view.getByLabel('Address of the service').press('Enter');
    await anyRequest(view, '/traced');
    const request = view.getByRole('region', { name: 'Request' });
    await request.getByRole('button', { name: 'Send', exact: true }).click();
    const answer = request.getByRole('region', { name: 'Answer' });
    await expect(answer.locator('.tag').first()).toHaveText('200 OK');

    // The trace comes a moment after the answer, and is shown beside it.
    const split = answer.getByRole('region', { name: 'Where the time went' });
    await expect(split.getByRole('heading')).toHaveText('Where the time went 200 ms, as the service measured');
    await expect(split.getByRole('img')).toHaveAccessibleName('its own code 75 %, database 11 %, other services 15 %');
    await expect(split.locator('.api-parts li')).toHaveText([
      /Its own code\s*149 ms\s*75 %/,
      /Database\s*21 ms\s*11 % · 14 queries/,
      /Other services\s*30 ms\s*15 % · 1 call/,
    ]);
    // By rule, not by guess: one query again and again, the time not in the database, a call that failed.
    await expect(split.getByRole('list', { name: 'What the numbers show' }).getByRole('listitem')).toHaveText([
      'One query was sent 13 times for this one request, 13 ms in all: select sku from orders where id = $1',
      "75 % of the time is the service's own code and 11 % is the database: an index will not make this request faster",
      'GET http://prices.local/now answered 404',
    ]);
    // Every query and every call is one press away. The key in the address of the call is not shown.
    await split.getByText('Queries: 14 sent, 2 different').click();
    const queries = split.getByRole('table', { name: 'The queries of this request, the longest first' });
    await expect(queries.locator('tbody tr')).toHaveText([
      /select sku from orders where id = \$1\s*13\s*13 ms/,
      /select id from orders\s*1\s*8\.0 ms/,
    ]);
    // A query can be asked for its plan where it stands. This shop has no PostgreSQL running, and that is said.
    const itsPlan = queries.getByRole('button', { name: 'The plan of: select id from orders' });
    await itsPlan.click();
    await expect(itsPlan).toHaveAttribute('aria-expanded', 'true');
    await expect(queries).toContainText('A plan is read for PostgreSQL only so far');
    await itsPlan.click();
    await expect(queries).not.toContainText('A plan is read for PostgreSQL only so far');
    await split.getByText('Calls to other services: 1').click();
    const calls = split.getByRole('table', { name: /The calls this request made/ });
    await expect(calls.locator('tbody tr')).toHaveText([/GET http:\/\/prices\.local\/now\s*404\s*1\s*30 ms/]);
    await expect(split).not.toContainText('key=k');

    // The agent gets the split with the answer.
    await answer.getByRole('button', { name: 'Show it to the agent' }).click();
    const card = app.conversation.getByRole('region', { name: 'From the preview: GET /traced answered 200' });
    await expect(card).toContainText('Where the 200 ms went, as the service itself measured (GET /traced):');
    await expect(card).toContainText('- Database: 21 ms, 11 %, 14 queries');
    await expect(card).toContainText('- 13× 13 ms: select sku from orders where id = $1');
  });

  test('API-19 a service that sends no trace gets no split, and the view says what to start it with', async ({
    app,
    project,
  }) => {
    const view = await openApi(app, (await project()).dir);
    await view.getByLabel('Address of the service').fill(task.address);
    await view.getByLabel('Address of the service').press('Enter');
    await view
      .getByRole('navigation', { name: 'What the API offers' })
      .getByRole('button', { name: /health/ })
      .click();
    const request = view.getByRole('region', { name: 'Request' });
    await request.getByRole('button', { name: 'Send', exact: true }).click();
    const answer = request.getByRole('region', { name: 'Answer' });
    await expect(answer.getByLabel('Body of the answer')).toHaveText('{\n  "up": true\n}');
    await expect(answer.getByRole('region', { name: 'Where the time went' })).toHaveCount(0);

    // Closed until asked: a service without traces is the usual one, and the answer is what was asked for.
    const help = answer.locator('details.api-trace-help');
    await expect(help.getByText('Where the time went')).toBeVisible();
    await expect(help).not.toHaveAttribute('open', '');
    await help.getByText('Where the time went').click();
    await expect(help).toContainText('The service sent no trace of this request.');
    const values = help.getByLabel('What to start the service with');
    await expect(values).toContainText(`OTEL_EXPORTER_OTLP_ENDPOINT=${app.core.url}/otlp/${app.taskId()}`);
    await expect(values).toContainText('OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf');
    // In a container this computer goes by another name.
    await help.getByLabel('The service runs in a container').check();
    await expect(values).toContainText(
      `OTEL_EXPORTER_OTLP_ENDPOINT=http://host.docker.internal:${app.core.port}/otlp/${app.taskId()}`,
    );
  });
  test('API-23 against a base that sends traces too, the table says what each asked its database', async ({
    app,
    project,
  }) => {
    const view = await openApi(app, (await project()).dir);
    task.tracesTo = base.tracesTo = `${app.core.url}/otlp/${app.taskId()}`;
    await view.getByLabel('Address of the service').fill(task.address);
    await view.getByLabel('Address of the service').press('Enter');
    await view.getByRole('button', { name: 'Set up' }).click();
    const setup = view.getByRole('form', { name: 'How the API is read' });
    await setup.getByLabel('A service that runs the base branch').fill(base.address);
    await setup.getByRole('button', { name: 'Save' }).click();
    await expect(setup).toHaveCount(0);
    await anyRequest(view, '/traced');
    await addToSet(view, 'Traced');
    await view.getByRole('region', { name: 'Request' }).getByRole('button', { name: 'Open the set' }).click();
    const sets = view.getByRole('region', { name: 'Sets of requests' });

    await sets.getByLabel('Rounds').selectOption({ label: '3 rounds' });
    await sets.getByRole('button', { name: 'Compare with the base' }).click();
    const went = sets.getByRole('region', { name: 'How the set went' });
    await expect(went.getByRole('heading')).toHaveText('1 of 1 answer is the same');
    const cells = went.getByRole('row').filter({ hasText: '/traced' }).locator('td');
    // The clock may say "about the same" of two services on one computer; the queries do not.
    await expect(cells.nth(0)).toContainText('27 queries, 34 ms in the database');
    await expect(cells.nth(1)).toContainText('14 queries, 21 ms in the database');
    await expect(cells.nth(2)).toContainText('27 → 14 queries');
    // API-40: where the time of the slowest went, as the task's service measured it in the last round.
    const slowest = went.getByRole('region', { name: 'Where the time went in the slowest' });
    await expect(slowest).toContainText('GET /traced');
    await expect(slowest.getByRole('listitem').filter({ hasText: 'Database' })).toContainText('21 ms');
    await expect(slowest.getByRole('listitem').filter({ hasText: 'Database' })).toContainText('14 queries');

    await went.getByRole('button', { name: 'Show it to the agent' }).click();
    const card = app.conversation.getByRole('region', { name: /From the preview: "Traced" against the base/ });
    await expect(card).toContainText(
      'Database: 27 queries, 34 ms in the database in the base; 14 queries, 21 ms in the database in the task.',
    );
  });
  test('API-24 a set becomes a check of "Done when": the core sends it against the base and says what no longer holds', async ({
    app,
    project,
  }) => {
    const view = await openApi(app, (await project()).dir);
    await view.getByLabel('Address of the service').fill(task.address);
    await view.getByLabel('Address of the service').press('Enter');
    await view.getByRole('button', { name: 'Set up' }).click();
    const setup = view.getByRole('form', { name: 'How the API is read' });
    await setup.getByLabel('A service that runs the base branch').fill(base.address);
    await setup.getByRole('button', { name: 'Save' }).click();
    await expect(setup).toHaveCount(0);
    await anyRequest(view, '/health');
    await addToSet(view, 'Shop');
    await anyRequest(view, '/report');
    await addToSet(view, 'Shop');
    await view.getByRole('region', { name: 'Request' }).getByRole('button', { name: 'Open the set' }).click();
    const sets = view.getByRole('region', { name: 'Sets of requests' });

    // What is asked of the set: the answers, by default. It is kept as a line a person reads.
    await sets.getByText('Keep it true: a check in “Done when”').click();
    await expect(sets.getByLabel('The answers are those of the base')).toBeChecked();
    await sets.getByRole('button', { name: 'Add to “Done when”' }).click();
    await expect(sets.getByRole('status').filter({ hasText: 'Done when' })).toContainText(
      'requests "Shop": answers as the base',
    );
    // The check goes where a request of the task last went.
    await sets.getByLabel('Rounds').selectOption({ label: '1 round' });
    await sets.getByRole('button', { name: 'Send to the task alone' }).click();
    await expect(sets.getByRole('region', { name: 'How the set went' })).toBeVisible();

    // Among the checks it stands like any other, and the core runs it itself.
    await app.showView('Checks');
    const doneWhen = app.page.getByRole('region', { name: 'Done when' });
    const check = doneWhen.locator('.check-row', { hasText: 'Requests of "Shop" against the base' });
    await expect(check).toContainText('not run yet');
    await check.click();
    await expect(app.page.locator('.check-command code')).toHaveText('requests "Shop": answers as the base');
    await app.page
      .getByRole('region', { name: 'How the checks stand' })
      .getByRole('button', { name: 'Run all', exact: true })
      .click();
    await expect(check).toContainText('failed');
    const output = app.page.getByLabel('Output of Requests of "Shop" against the base');
    await expect(output).toContainText('GET /health: base ');
    await expect(output).toContainText('answers differ (rows[0].sum: 40 in the base, 41 in the task)');
    await expect(output).toContainText('FAILED: 1 answer differs from the base: GET /report');
  });
  test('API-38 the contract says what changed field by field and why it matters, is compared again on a press, and goes to the agent', async ({
    app,
    project,
  }) => {
    const shop = await project();
    shop.write('docs/openapi.json', JSON.stringify(description(false)));
    shop.git(['add', '.']);
    shop.git(['commit', '-q', '-m', 'Describe the API']);
    const view = await openApi(app, shop.dir);
    await view.getByRole('button', { name: 'No change in the contract' }).click();
    const contract = view.getByRole('region', { name: 'What the task changes in the contract' });
    await expect(contract).toContainText('Compared just now');
    await expect(contract.getByRole('button', { name: 'Show the contract to the agent' })).toHaveCount(0);

    // The task rewrites the file; a press compares again, without leaving the view.
    const folder = await app.folderOf(app.taskId());
    writeIn(folder, 'docs/openapi.json', JSON.stringify(description(true)));
    await contract.getByRole('button', { name: 'Compare again' }).click();
    await expect(contract.getByRole('heading', { level: 2 })).toHaveText('2 breaking, 1 safe against main');
    // Each change says what changed in the field, and why that matters to a client written against the base.
    await expect(contract.getByRole('listitem')).toHaveText([
      'POST /ordersThe body now needs countbody · count: — → requiredA client written against the base does not send it, so its requests no longer meet the contract.',
      'POST /ordersThe 201 answer no longer has total201 · total: number → —A client that reads it finds nothing there now.',
      'GET /giftsIt is newOnly more is offered: a client written against the base works as before.',
    ]);
    await expect(contract.locator('.api-delta')).toHaveText(['body · count: — → required', '201 · total: number → —']);
    // What the task left as it was is named too.
    await expect(contract).toContainText('2 as in main: GET /health, GET /orders/{id}');

    // The whole contract goes to the agent with the next message.
    await contract.getByRole('button', { name: 'Show the contract to the agent' }).click();
    await expect(contract).toContainText('It goes along with your next message.');
    const card = app.conversation.getByRole('region', {
      name: 'From the preview: The contract against main: 2 breaking, 1 safe',
    });
    await expect(card).toContainText('- POST /orders: The body now needs count (body · count: — → required)');
    await expect(card).toContainText('A client that reads it finds nothing there now.');

    // An operation's own changes go from its request, each with its field-level change.
    await contract.getByRole('button', { name: 'POST /orders' }).first().click();
    const request = view.getByRole('region', { name: 'Request' });
    await expect(request.locator('.api-delta')).toHaveText(['body · count: — → required', '201 · total: number → —']);
    await request.getByRole('button', { name: 'Show these changes to the agent' }).click();
    await expect(request).toContainText('It goes along with your next message.');
    const own = app.conversation.getByRole('region', {
      name: 'From the preview: What the task changed in POST /orders',
    });
    await expect(own).toContainText('- The 201 answer no longer has total (201 · total: number → —)');
    await expect(own).not.toContainText('gifts');
  });

  test('API-39 a request sent many times says its p50 and p95, and sent to the base too it says what the base took and where the answers part', async ({
    app,
    project,
  }) => {
    const view = await openApi(app, (await project()).dir);
    await view.getByLabel('Address of the service').fill(task.address);
    await view.getByLabel('Address of the service').press('Enter');
    const request = view.getByRole('region', { name: 'Request' });
    const answer = request.getByRole('region', { name: 'Answer' });
    const speed = answer.getByRole('region', { name: 'Speed' });

    // With no base there is no button for it; sent many times, the answer has its p50 and p95.
    await anyRequest(view, '/slow');
    await request.getByLabel('How many times to send').selectOption({ label: '5 times' });
    await request.getByRole('button', { name: 'Send 5 times' }).click();
    await expect(speed).toContainText(/p50 [\d.]+ ms · p95 [\d.]+ ms over 5/);
    await expect(speed.getByRole('button', { name: 'Send to the base too' })).toHaveCount(0);

    await view.getByRole('button', { name: 'Set up' }).click();
    const setup = view.getByRole('form', { name: 'How the API is read' });
    await setup.getByLabel('A service that runs the base branch').fill(base.address);
    await setup.getByRole('button', { name: 'Save' }).click();
    await expect(setup).toHaveCount(0);
    await expect(speed).toContainText(`Sends the same request 5 times to ${base.address}, where the base runs`);
    base.asked.length = 0;
    await speed.getByRole('button', { name: 'Send to the base too' }).click();
    await expect(speed).toContainText(/was \d+ ms on the base \(p50 of 5\)/);
    await expect(speed.locator('.api-run-change')).toContainText('faster');
    await expect(speed).toContainText('The answer is the same as the base’s.');
    expect(base.asked.filter((one) => one === 'GET /slow')).toHaveLength(5);

    // An answer that differs from the base's is said field by field.
    await anyRequest(view, '/report');
    await request.getByLabel('How many times to send').selectOption({ label: 'once' });
    await request.getByRole('button', { name: 'Send', exact: true }).click();
    await speed.getByRole('button', { name: 'Send to the base too' }).click();
    await expect(
      speed.getByRole('list', { name: 'Where the answer differs from the base’s' }).getByRole('listitem'),
    ).toHaveText(['rows[0].sum40 in the base, 41 in the task']);
    await expect(speed).toContainText('Each was sent once here');
    await expect(speed.getByRole('button', { name: 'Send to the base again' })).toBeVisible();

    // A request that changes data says so before it goes to the base.
    await view.getByRole('navigation', { name: 'What the API offers' }).getByRole('button', { name: 'All 4' }).click();
    await view.getByRole('navigation', { name: 'What the API offers' }).getByRole('button', { name: /POST/ }).click();
    await request.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(speed).toContainText('It changes data: the base’s data changes too.');
  });

  test('API-40 a run of a set is said in short, a field that differs is left out with a press, and the set’s check in "Done when" is shown and run', async ({
    app,
    project,
  }) => {
    const view = await openApi(app, (await project()).dir);
    await view.getByLabel('Address of the service').fill(task.address);
    await view.getByLabel('Address of the service').press('Enter');
    await view.getByRole('button', { name: 'Set up' }).click();
    const setup = view.getByRole('form', { name: 'How the API is read' });
    await setup.getByLabel('A service that runs the base branch').fill(base.address);
    await setup.getByRole('button', { name: 'Save' }).click();
    await expect(setup).toHaveCount(0);
    await anyRequest(view, '/health');
    await addToSet(view, 'Shop');
    await anyRequest(view, '/report');
    await addToSet(view, 'Shop');
    await anyRequest(view, '/slow');
    await addToSet(view, 'Shop');
    await view.getByRole('region', { name: 'Request' }).getByRole('button', { name: 'Open the set' }).click();
    const sets = view.getByRole('region', { name: 'Sets of requests' });

    await sets.getByLabel('Rounds').selectOption({ label: '3 rounds' });
    await sets.getByRole('button', { name: 'Compare with the base' }).click();
    const went = sets.getByRole('region', { name: 'How the set went' });
    const tile = (label: string) =>
      went.locator('.api-tile').filter({ has: app.page.getByRole('term').filter({ hasText: label }) });
    await expect(tile('Answered')).toHaveText(/Answered3 of 32xx in every round/);
    await expect(tile('Slowest p95')).toContainText('GET /slow');
    await expect(tile('Against the base')).toContainText(/\d faster/);
    await expect(tile('Answers')).toHaveText('Answers1 differsrows[0].sum in GET /report');

    // The field that differs is left out with a press, from the next run on.
    const differ = went.getByRole('list', { name: 'Where the answers to GET /report differ' });
    await differ.getByRole('button', { name: 'Leave rows[].sum out of the comparison' }).click();
    await expect(sets.getByLabel('Fields left out of the comparison')).toHaveValue('rows[].sum');
    await expect(differ).toContainText('left out from the next run');
    await sets.getByRole('button', { name: 'Compare with the base' }).click();
    await expect(tile('Answers')).toHaveText('Answersall the same3 of 3');

    // Kept as a check of "Done when", the set says so, and runs it on a press.
    await expect(sets.getByRole('region', { name: 'In “Done when”' })).toHaveCount(0);
    await sets.getByText('Keep it true: a check in “Done when”').click();
    await sets.getByRole('button', { name: 'Add to “Done when”' }).click();
    const kept = sets.getByRole('region', { name: 'In “Done when”' });
    await expect(kept).toContainText('requests "Shop": answers as the base');
    await expect(kept).toContainText('It has not run yet.');
    await kept.getByRole('button', { name: 'Run the check now' }).click();
    await expect(kept).toContainText('It passed in the last run.', { timeout: 20_000 });
  });

  test('API-41 a service that says its own time in Server-Timing has it shown under the answer as it said it', async ({
    app,
    project,
  }) => {
    const view = await openApi(app, (await project()).dir);
    await view.getByLabel('Address of the service').fill(task.address);
    await view.getByLabel('Address of the service').press('Enter');
    const request = view.getByRole('region', { name: 'Request' });
    const answer = request.getByRole('region', { name: 'Answer' });
    await anyRequest(view, '/health');
    await request.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(answer.locator('.tag').first()).toHaveText('200 OK');
    await expect(answer.getByRole('region', { name: 'Where the time went, as the service said' })).toHaveCount(0);

    await anyRequest(view, '/timed');
    await request.getByRole('button', { name: 'Send', exact: true }).click();
    const said = answer.getByRole('region', { name: 'Where the time went, as the service said' });
    await expect(said).toContainText('as the service said in its Server-Timing header');
    await expect(said.getByRole('listitem')).toHaveText(['Databasedb13 ms', 'app3.1 ms']);
  });

  test('the profile of a request is set against the same request at the base: which functions became cheaper, which dearer, which are gone', async ({
    app,
    project,
  }) => {
    const view = await openApi(app, (await project()).dir);
    task.profileTo = `${app.core.url}/profile/${app.taskId()}`;
    await view.getByLabel('Address of the service').fill(task.address);
    await view.getByLabel('Address of the service').press('Enter');
    await anyRequest(view, '/profiled');
    const request = view.getByRole('region', { name: 'Request' });
    await request.getByRole('button', { name: 'Send', exact: true }).click();
    const answer = request.getByRole('region', { name: 'Answer' });
    await expect(answer.getByRole('region', { name: 'Which of its own code' })).toBeVisible();
    // Without a base on this computer there is nothing to set it against, and nothing offers to.
    const compare = answer.getByRole('button', { name: 'Profile the base too' });
    await expect(compare).toHaveCount(0);

    await view.getByRole('button', { name: 'Set up' }).click();
    const setup = view.getByRole('form', { name: 'How the API is read' });
    await setup.getByLabel('A service that runs the base branch').fill(base.address);
    await setup.getByRole('button', { name: 'Save' }).click();
    await expect(setup).toHaveCount(0);
    await expect(compare).toBeVisible();
    await expect(answer).toContainText(`Sends the same request to ${base.address}, where the base runs`);

    // A base that runs without the sampler answers, and says nothing of where its time went:
    // what to start it with is shown, with the folder of the sampler and where to post.
    await compare.click();
    const against = answer.getByRole('region', { name: 'Against the base' });
    await expect(against.getByRole('note')).toContainText(
      `The base at ${base.address} answered, and no sampler in it said where the time went.`,
    );
    await expect(against.getByLabel('What to start the base with')).toHaveText(
      new RegExp(
        `^PYTHONPATH=.*python-sampler\\s+AE_PROFILE_TO=${app.core.url}/profile/${app.taskId()}\\s+AE_PROFILE_ROOT=<the folder of the base>$`,
      ),
    );
    expect(base.asked).toContain('GET /profiled');

    // With the sampler in the base as well, the two are set against each other.
    base.profileTo = task.profileTo;
    await compare.click();
    await expect(against.getByRole('heading')).toContainText(
      /The request took \d+ ms in the base and \d+ ms in the task: 1 function is dearer, 1 function is gone\./,
    );
    const functions = against
      .getByRole('list', { name: 'The functions of the project, the base against the task' })
      .getByRole('listitem');
    // The one that moved furthest first.
    await expect(functions).toHaveText([
      /pairs\s*app\/pairs\.py:12\s*\d+ ms → \d+ ms, [\d.]+× dearer/,
      /sum_all\s*app\/totals\.py:4\s*gone: it took \d+ ms/,
    ]);
    await expect(against.getByRole('note')).toHaveCount(0);

    // Shown to the agent, the comparison goes along under the profile.
    await answer.getByRole('button', { name: 'Show it to the agent' }).click();
    const card = app.conversation.getByRole('region', { name: 'From the preview: GET /profiled answered 200' });
    await expect(card).toContainText(
      'The functions of the project in this request, the base against the task, by a sampler in each service:',
    );
    await expect(card).toContainText(/- sum_all \(app\/totals\.py:4\): gone: it took \d+ ms/);
  });

  test('a measurement that found several things to work on becomes a task for each, and they wait on Home one behind the other', async ({
    app,
    project,
  }) => {
    const view = await openApi(app, (await project()).dir);
    task.tracesTo = `${app.core.url}/otlp/${app.taskId()}`;
    await view.getByLabel('Address of the service').fill(task.address);
    await view.getByLabel('Address of the service').press('Enter');
    await anyRequest(view, '/traced');
    const request = view.getByRole('region', { name: 'Request' });
    await request.getByRole('button', { name: 'Send', exact: true }).click();
    const answer = request.getByRole('region', { name: 'Answer' });
    await expect(answer.getByRole('region', { name: 'Where the time went' })).toBeVisible();

    // Two faults the numbers show: a query sent again and again, and a call that failed. That an
    // index will not help is a finding too, and not a thing to work on.
    await answer.getByRole('button', { name: 'Write 2 tasks, one for each thing found' }).click();
    const line = app.page.getByRole('textbox', { name: 'New task' });
    await expect(line).toHaveValue('GET /traced: one query is sent again and again');
    const measured = app.page.getByRole('region', { name: 'What goes with the task' });
    await expect(measured.getByRole('status')).toContainText(
      '1 more task was written from the same measurement. Starting this one brings up the next: GET /traced: a call to another service fails.',
    );
    await measured.getByText('Read it').click();
    await expect(measured.getByLabel('What was measured')).toContainText(
      'This task is about one thing in it: this, which the numbers show: One query was sent 13 times for this one request',
    );
    await expect(measured.getByLabel('What was measured')).toContainText(
      'Other tasks, written from the same measurement, are about the other things: leave those as they are.',
    );

    // Started, the first is on the lists and Home stays, with the next in the box and nothing behind it.
    await app.page.getByLabel('Agent', { exact: true }).selectOption({ label: 'Practice agent' });
    await app.page.getByRole('button', { name: 'Start', exact: true }).click();
    await expect(line).toHaveValue('GET /traced: a call to another service fails');
    await expect(measured.getByRole('status')).toHaveCount(0);
    await expect(
      app.page.getByRole('link', { name: /GET \/traced: one query is sent again and again/ }).first(),
    ).toBeVisible();
    // The last one opens as any task does, with its one thing in its first message.
    await app.page.getByRole('button', { name: 'Start', exact: true }).click();
    await expect(app.conversation.locator('.bubble').first()).toContainText(
      'This task is about one thing in it: this, which the numbers show: GET http://prices.local/now answered 404.',
    );
  });

  test('API-27 API-28 a service with the sampler in it has a request profiled by the functions of the project, and a task is written from what was measured', async ({
    app,
    project,
  }) => {
    const view = await openApi(app, (await project()).dir);
    task.profileTo = `${app.core.url}/profile/${app.taskId()}`;
    await view.getByLabel('Address of the service').fill(task.address);
    await view.getByLabel('Address of the service').press('Enter');
    await anyRequest(view, '/profiled');
    const request = view.getByRole('region', { name: 'Request' });
    await request.getByRole('button', { name: 'Send', exact: true }).click();
    const answer = request.getByRole('region', { name: 'Answer' });
    await expect(answer.locator('.tag').first()).toHaveText('200 OK');

    // The sampler knows the request only by its time; the profile comes a moment after the answer.
    const profile = answer.getByRole('region', { name: 'Which of its own code' });
    await expect(profile.getByRole('heading')).toContainText(
      /\d+ ms at work in the project's code, \d+ ms waiting in it/,
    );
    const functions = profile
      .getByRole('list', { name: 'The functions of the project, the heaviest first' })
      .getByRole('listitem');
    await expect(functions).toHaveText([
      /pairs\s*app\/pairs\.py:12\s*\d+ ms/,
      /report\s*app\/reports\.py:30\s*[\d.]+ ms\s*waited \d+ ms/,
    ]);
    await expect(profile.getByRole('list', { name: 'What the profile shows' })).toContainText(
      /pairs in app\/pairs\.py is \d+ % of the request/,
    );
    await expect(profile).toContainText(
      /The processor was at work for \d+ ms of \d+ ms; the collector of garbage ran 1 times, 24 ms in all/,
    );
    // Few looks at one short request: said, with what to do about it.
    await expect(profile.getByRole('note')).toContainText('so the shares are rough. Send the request 10 or 20 times');

    // What was measured becomes the text of a new task. Nothing starts until the user starts it.
    await answer.getByRole('button', { name: 'Write a task from this' }).click();
    const line = app.page.getByRole('textbox', { name: 'New task' });
    await expect(line).toHaveValue(/^Make GET \/profiled faster: pairs is \d+ % of it$/);
    const measured = app.page.getByRole('region', { name: 'What goes with the task' });
    await measured.getByText('Read it').click();
    await expect(measured.getByLabel('What was measured')).toContainText('Everything below was measured, not guessed.');
    await expect(measured.getByLabel('What was measured')).toContainText(
      /- pairs \(app\/pairs\.py:12\): \d+ ms, \d+ %/,
    );
    await expect(measured.getByLabel('What was measured')).toContainText(
      '- GET /profiled answers the same as before the change, field for field',
    );
    // Started, the task has the numbers as its first message.
    await app.page.getByLabel('Agent', { exact: true }).selectOption({ label: 'Practice agent' });
    await app.page.getByRole('button', { name: 'Start', exact: true }).click();
    await expect(app.conversation.locator('.bubble').first()).toContainText("Which of the project's own code the");
    await expect(app.conversation.locator('.bubble').first()).toContainText('Done when:');
  });

  test('a project joined to Sentry says how long the endpoint takes where it is deployed, under the time measured here', async ({
    app,
    project,
  }) => {
    // A Sentry of the test's own: one transaction it knows by the path of the description, with its times.
    const asked: string[] = [];
    const sentry = createServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://sentry');
      asked.push(url.pathname + url.search);
      const say = (status: number, body: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(body));
      };
      if (request.headers.authorization !== 'Bearer sntryu_good') return say(401, { detail: 'Invalid token' });
      if (url.pathname === '/api/0/organizations/acme/') return say(200, { slug: 'acme' });
      if (url.pathname !== '/api/0/organizations/acme/events/') return say(404, { detail: 'no' });
      if (url.searchParams.getAll('field').includes('environment'))
        return say(200, {
          data: [
            { environment: 'production', 'p50(span.duration)': 4200, 'p95(span.duration)': 9100.4, 'count()': 18204 },
            { environment: 'staging', 'p50(span.duration)': 97, 'p95(span.duration)': 240, 'count()': 311 },
          ],
        });
      return say(200, { data: [{ transaction: '/orders/{order_id}', 'transaction.method': 'GET', 'count()': 18515 }] });
    });
    await new Promise<void>((resolve) => sentry.listen(0, '127.0.0.1', resolve));
    try {
      const shop = await project();
      const projectId = await app.addProject(shop.dir);
      const url = `http://127.0.0.1:${(sentry.address() as AddressInfo).port}`;
      await app.core.request('sentry.connect', { token: 'sntryu_good', org: 'acme', url });
      await app.core.request('sentry.join', { projectId, slug: 'shop-api' });

      const view = await openApi(app, shop.dir);
      await view.getByLabel('Address of the service').fill(task.address);
      await view.getByLabel('Address of the service').press('Enter');
      const list = view.getByRole('navigation', { name: 'What the API offers' });
      const request = view.getByRole('region', { name: 'Request' });
      await list.getByRole('button', { name: /orders\/\{id\}/ }).click();
      await request.getByLabel('id').fill('7');
      await request.getByRole('button', { name: 'Send' }).click();
      const answer = request.getByRole('region', { name: 'Answer' });
      await expect(answer.locator('.tag')).toHaveText('200 OK');
      // Found by the shape of the path, whatever the two call the value in it. The stand-in answers
      // in a few milliseconds, so the deployed time is many times the one here, and that is said.
      await expect(answer.locator('.api-deployed')).toHaveText(
        /^Where it is deployed, by Sentry over the last 14 days: production median 4\.2 s, 95th percentile 9\.1 s over 18,204 requests · staging median 97 ms, 95th percentile 240 ms over 311 requests\. The middle time in production is \d+× the time here\.$/,
      );
      expect(asked.some((one) => one.includes('project=shop-api') && one.includes('dataset=spans'))).toBe(true);

      // An endpoint Sentry has no transaction of says so; the line belongs to the answer on show.
      await list.getByRole('button', { name: /health/ }).click();
      await request.getByRole('button', { name: 'Send' }).click();
      await expect(answer.locator('.api-deployed')).toHaveText(
        'Sentry has no transaction of this path in shop-api over the last 14 days, among the 1 it has most of.',
      );
      await list.getByRole('button', { name: /orders\/\{id\}/ }).click();
      await expect(answer.locator('.api-deployed')).toContainText('production median 4.2 s');
    } finally {
      // The core is the worker's, shared with the tests after this one: Sentry is forgotten again,
      // or the Issues screen of the next test says "GitHub, Sentry are connected" (N-01).
      await app.core.request('sentry.connect', { token: '' });
      await new Promise((resolve) => sentry.close(resolve));
    }
  });

  test('a project that is joined to no project of Sentry says nothing of where it is deployed', async ({
    app,
    project,
  }) => {
    const view = await openApi(app, (await project()).dir);
    await view.getByLabel('Address of the service').fill(task.address);
    await view.getByLabel('Address of the service').press('Enter');
    await anyRequest(view, '/health');
    const request = view.getByRole('region', { name: 'Request' });
    await request.getByRole('button', { name: 'Send', exact: true }).click();
    const answer = request.getByRole('region', { name: 'Answer' });
    await expect(answer.getByLabel('Body of the answer')).toContainText('"up": true');
    await expect(answer.locator('.api-deployed')).toHaveCount(0);
  });

  test('API-31 API-32 API-33 a service that speaks GraphQL is listed by its fields, a request is a document with its variables, an answer that failed in its body is shown as a failure, and the schema is compared with the base', async ({
    app,
    project,
  }) => {
    const [shop, before] = await Promise.all([startGraphql(true), startGraphql(false)]);
    try {
      const view = await openApi(app, (await project()).dir);
      await view.getByLabel('Address of the service').fill(shop.address);
      await view.getByLabel('Address of the service').press('Enter');
      await expect(view).toContainText('GraphQL, as the service gives its schema at /graphql');
      // An operation is its field: "POST /graphql" would be the name of every one of them.
      const list = view.getByRole('navigation', { name: 'What the API offers' });
      await expect(list.locator('.api-row')).toHaveText([
        /^query\s*orders$/,
        /^query\s*order$/,
        /^query\s*up$/,
        /^query\s*gifts$/,
        /^mutation\s*placeOrder$/,
        'Any request',
      ]);
      await expect(list).not.toContainText('/graphql');

      // The request is a document and its variables: no blanks of a path, no body.
      const request = view.getByRole('region', { name: 'Request' });
      const answer = request.getByRole('region', { name: 'Answer' });
      await expect(request.getByRole('heading')).toHaveText('queryorders');
      await expect(request).toContainText('The orders of the shop.');
      await expect(request.getByLabel('Document')).toHaveValue(
        'query orders($state: State) {\n  orders(state: $state) {\n    id\n    buyer {\n      name\n    }\n  }\n}',
      );
      await expect(request.getByLabel('Variables')).toHaveValue('');
      await expect(request.getByLabel('Body')).toHaveCount(0);
      await expect(request.getByLabel('Where the request goes')).toHaveText(`POST http://${shop.address}/graphql`);
      // Variables that are not an object of JSON are not sent.
      await request.getByLabel('Variables').fill('{state: OPEN}');
      await expect(request.getByRole('button', { name: 'Send' })).toBeDisabled();
      await expect(request).toContainText('The variables are not JSON');
      await request.getByLabel('Variables').fill('{"state": "OPEN"}');
      await request.getByRole('button', { name: 'Send' }).click();
      await expect(answer.locator('.tag')).toHaveText('200 OK');
      await expect(answer.getByLabel('Body of the answer')).toContainText('"state": "OPEN"');
      expect(shop.asked).toHaveLength(1);
      expect(shop.asked[0]!.variables).toEqual({ state: 'OPEN' });
      expect(shop.asked[0]!.query).toContain('orders(state: $state)');

      // The service says "no" under a status that says all is well: it is shown as a failure, in its own words.
      await list.getByRole('button', { name: /placeOrder/ }).click();
      await expect(request.getByLabel('Variables')).toHaveValue(
        '{\n  "order": {\n    "count": 0,\n    "sku": ""\n  }\n}',
      );
      await request.getByRole('button', { name: 'Send' }).click();
      await expect(answer.locator('.tag')).toHaveText('200 OK, 1 error');
      await expect(answer.locator('.tag')).toHaveAttribute('data-tone', 'refused');
      await expect(answer.getByRole('list', { name: 'What the service says went wrong' })).toHaveText(
        'A sku is needed (at placeOrder)',
      );
      await answer.getByRole('button', { name: 'Show it to the agent' }).click();
      await expect(
        app.conversation.getByRole('region', { name: 'From the preview: mutation placeOrder answered with errors' }),
      ).toContainText('Answered 200 OK, with 1 error in the body');
      // Filled in and sent again, it is an answer like any other, and the first draft waited meanwhile.
      await request.getByLabel('Variables').fill('{"order": {"sku": "tea-1", "count": 2}}');
      await request.getByRole('button', { name: 'Send' }).click();
      await expect(answer.locator('.tag')).toHaveText('200 OK');
      await expect(answer.getByRole('alert')).toHaveCount(0);
      await list.getByRole('button', { name: /^query\s*orders$/ }).click();
      await expect(request.getByLabel('Variables')).toHaveValue('{"state": "OPEN"}');

      // In a set, a request goes by what it asks; a query is a reading, a mutation changes data.
      await addToSet(view, 'Shop');
      await list.getByRole('button', { name: /placeOrder/ }).click();
      await addToSet(view, 'Shop');
      await request.getByRole('button', { name: 'Open the set' }).click();
      const sets = view.getByRole('region', { name: 'Sets of requests' });
      const kept = sets.getByRole('list', { name: 'Requests of the set' }).getByRole('listitem');
      await expect(kept).toHaveText([
        /^query\s*orders\s*Take out$/,
        /^mutation\s*placeOrder\s*changes data\s*Take out$/,
      ]);
      shop.asked.length = 0;
      await sets.getByLabel('Rounds').selectOption({ label: '1 round' });
      await sets.getByRole('button', { name: 'Send to the task alone' }).click();
      const went = sets.getByRole('region', { name: 'How the set went' });
      const rows = went.getByRole('table').locator('tbody tr');
      await expect(rows).toHaveCount(1);
      await expect(rows.nth(0)).toContainText(/query\s*orders\s*200/);
      await expect(went).toContainText('Not sent, because it changes data: mutation placeOrder');
      expect(shop.asked.map((one) => one.variables)).toEqual([{ state: 'OPEN' }]);
      await view.getByRole('button', { name: /^Sets/ }).click();

      // Against a service that runs the base, the two schemas are compared: a type is said once, under its name.
      await view.getByRole('button', { name: 'Set up' }).click();
      const setup = view.getByRole('form', { name: 'How the API is read' });
      await setup.getByLabel('A service that runs the base branch').fill(before.address);
      await setup.getByRole('button', { name: 'Save' }).click();
      await view.getByRole('button', { name: '2 breaking, 1 safe' }).click();
      const contract = view.getByRole('region', { name: 'What the task changes in the contract' });
      await expect(contract.getByRole('listitem')).toHaveText([
        /^input NewOrderIt now needs count/,
        /^type Ordertotal is gone/,
        /^query giftsIt is new/,
      ]);
      // What gives or takes a type that changed is marked, and says which type it was.
      const scope = list.getByRole('group', { name: 'Which operations to list' });
      await expect(scope.getByRole('button', { name: 'Changed 4' })).toHaveAttribute('aria-pressed', 'true');
      await expect(list.locator('.api-row')).toHaveText([
        /^query\s*orders\s*changed$/,
        /^query\s*order\s*changed$/,
        /^query\s*gifts\s*new$/,
        /^mutation\s*placeOrder\s*changed$/,
        'Any request',
      ]);
      await contract.getByRole('button', { name: 'query gifts' }).click();
      await expect(request.getByRole('heading')).toHaveText('querygifts');
      await list.getByRole('button', { name: /placeOrder/ }).click();
      await expect(request.getByRole('list', { name: 'What the task changed here' }).getByRole('listitem')).toHaveText([
        /^Breaks clientsinput NewOrderIt now needs count/,
        /^Breaks clientstype Ordertotal is gone/,
      ]);
    } finally {
      await Promise.all([shop, before].map((one) => new Promise((resolve) => one.server.close(resolve))));
    }
  });

  test('API-35 API-36 a service that speaks gRPC is listed by its methods, a request is a message written as JSON, an answer that failed is shown with the status of gRPC, a stream is shown as a list, and what the service offers is compared with the base', async ({
    app,
    project,
  }) => {
    const [shop, before] = await Promise.all([startGrpc(), startGrpc('--base')]);
    try {
      const view = await openApi(app, (await project()).dir);
      await view.getByLabel('Address of the service').fill(shop.address);
      await view.getByLabel('Address of the service').press('Enter');
      await expect(view).toContainText('gRPC, as the service says what it offers by reflection (grpc.reflection.v1)');
      // A method goes by the name gRPC calls it by, and the service that answered the question is not listed.
      const list = view.getByRole('navigation', { name: 'What the API offers' });
      await expect(list.locator('.api-row')).toHaveText([
        /^unary\s*shop\.Orders\/GetOrder$/,
        /^unary\s*shop\.Orders\/PlaceOrder$/,
        /^stream\s*shop\.Orders\/ListOrders$/,
        /^stream\s*shop\.Orders\/ImportOrders$/,
        /^stream\s*shop\.Orders\/Talk$/,
        /^unary\s*shop\.Orders\/CancelOrder$/,
        'Any request',
      ]);
      await expect(list).not.toContainText('reflection');

      // The request is the message the method takes, written as JSON.
      const request = view.getByRole('region', { name: 'Request' });
      const answer = request.getByRole('region', { name: 'Answer' });
      // The box the message is written in: once an answer is on show, its body has "Body" in its name too.
      const message = request.getByRole('textbox', { name: /^Body/ });
      await expect(request.getByRole('heading')).toHaveText('unaryshop.Orders/GetOrder');
      await expect(request).toContainText('Takes shop.GetOrderRequest and gives shop.Order.');
      await expect(message).toHaveValue('{\n  "id": ""\n}');
      await expect(request.getByLabel('Where the request goes')).toHaveText(
        `POST http://${shop.address}/shop.Orders/GetOrder`,
      );
      await message.fill('{id: 7}');
      await expect(request.getByRole('button', { name: 'Send' })).toBeDisabled();
      await expect(request).toContainText('The body is not JSON');

      // A status that is not OK is an answer that failed, in the words of the service, and not an error of the editor.
      await message.fill('{"id": "8"}');
      await request.getByRole('button', { name: 'Send' }).click();
      await expect(answer.locator('.tag')).toHaveText('NOT_FOUND');
      await expect(answer.locator('.tag')).toHaveAttribute('data-tone', 'refused');
      await expect(answer.getByRole('alert')).toHaveText(
        'The service answered NOT_FOUND and said: No order has the id "8"',
      );
      await answer.getByText('Headers of the answer').click();
      await expect(answer.locator('.api-headers')).toContainText('x-looked-in');
      await answer.getByRole('button', { name: 'Show it to the agent' }).click();
      await expect(
        app.conversation.getByRole('region', { name: 'From the preview: shop.Orders/GetOrder answered NOT_FOUND' }),
      ).toContainText('Answered NOT_FOUND ("No order has the id "8"")');

      // Asked for an order there is, the answer is the message that came back, as JSON.
      await message.fill('{"id": "7"}');
      await request.getByRole('button', { name: 'Send' }).click();
      await expect(answer.locator('.tag')).toHaveText('OK');
      await expect(answer.locator('.tag')).toHaveAttribute('data-tone', 'good');
      await expect(answer.getByRole('alert')).toHaveCount(0);
      await expect(answer).toContainText(/\d+ ms · \d+ B/);
      const body = answer.getByLabel('Body of the answer');
      await expect(body).toContainText('"state": "PAID"');
      await expect(body).toContainText('"totalCents": "1250"');
      await expect(body).toContainText('"placed": "2023-11-14T22:13:20Z"');
      await expect(answer.locator('.api-headers')).toContainText('x-served-by');

      // A method that gives a stream: its messages are shown as a list, and how many there were is said.
      await list.getByRole('button', { name: /ListOrders/ }).click();
      await expect(request.getByRole('heading')).toHaveText('streamshop.Orders/ListOrders');
      await expect(message).toHaveValue('{\n  "state": "STATE_UNKNOWN",\n  "first": 0\n}');
      await message.fill('{"first": 2, "state": "PAID"}');
      await request.getByRole('button', { name: 'Send' }).click();
      await expect(answer.locator('.tag')).toHaveText('OK');
      await expect(answer).toContainText(/\d+ ms · \d+ B · 2 messages/);
      await expect(body).toHaveText(/^\[\s*\{\s*"id": "1",[^]*"id": "2",[^]*\}\s*\]$/);
      // What was typed for one method waited while another was tried.
      await list.getByRole('button', { name: /GetOrder/ }).click();
      await expect(message).toHaveValue('{"id": "7"}');
      await expect(answer.locator('.tag')).toHaveText('OK');
      // It is not kept in a set: a set is sent the way requests of HTTP are.
      await request.getByRole('button', { name: 'Add to a set' }).click();
      const adding = request.getByRole('form', { name: 'Add the request to a set' });
      await expect(adding).toContainText('A request of gRPC cannot be kept in a set yet.');
      await expect(adding.getByRole('button', { name: 'Add', exact: true })).toBeDisabled();
      await adding.getByRole('button', { name: 'Cancel' }).click();

      // A method that takes a stream is listed, and said plainly not to be sent from here yet.
      await list.getByRole('button', { name: /Talk/ }).click();
      await expect(request).toContainText('Takes a stream of shop.Note and gives a stream of shop.Note.');
      await expect(request.getByRole('button', { name: 'Send' })).toBeDisabled();
      await expect(request).toContainText(
        'This method takes a stream of messages, and a stream cannot be sent from here yet.',
      );

      // Against a service that runs the base, what the two offer is compared: a message is said once, under its name.
      await view.getByRole('button', { name: 'Set up' }).click();
      const setup = view.getByRole('form', { name: 'How the API is read' });
      await setup.getByLabel('A service that runs the base branch').fill(before.address);
      await setup.getByRole('button', { name: 'Save' }).click();
      await view.getByRole('button', { name: '1 breaking, 1 to check, 2 safe' }).click();
      const contract = view.getByRole('region', { name: 'What the task changes in the contract' });
      await expect(contract.getByRole('listitem')).toHaveText([
        /^message shop.Ordertotal is gone/,
        /^enum shop.StateIt can now be SENT/,
        /^shop.Orders\/CancelOrderIt is new/,
        /^message shop.NewOrdercount is new/,
      ]);
      // What takes or gives a message that changed is marked, and says which message it was.
      const scope = list.getByRole('group', { name: 'Which operations to list' });
      await expect(scope.getByRole('button', { name: 'Changed 5' })).toHaveAttribute('aria-pressed', 'true');
      await expect(list.locator('.api-row')).toHaveText([
        /GetOrder\s*changed$/,
        /PlaceOrder\s*changed$/,
        /ListOrders\s*changed$/,
        /ImportOrders\s*changed$/,
        /CancelOrder\s*new$/,
        'Any request',
      ]);
      await contract.getByRole('button', { name: 'shop.Orders/CancelOrder' }).click();
      await expect(request.getByRole('heading')).toHaveText('unaryshop.Orders/CancelOrder');
      await list.getByRole('button', { name: /PlaceOrder/ }).click();
      await expect(request.getByRole('list', { name: 'What the task changed here' }).getByRole('listitem')).toHaveText([
        /^Breaks clientsmessage shop.Ordertotal is gone/,
        /^Worth a lookenum shop.StateIt can now be SENT/,
        /^Safemessage shop.NewOrdercount is new/,
      ]);
    } finally {
      for (const one of [shop, before]) one.child.kill();
    }
  });
});
