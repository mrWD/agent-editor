import { describe, expect, it } from 'vitest';
import {
  answerForAgent,
  answerTone,
  answersSummary,
  answersWord,
  atBaseWords,
  bodyProblem,
  budgetSet,
  contractForAgent,
  leaveOutPath,
  levelCounts,
  runSummary,
  serverTiming,
  serverTimingWords,
  sinceWords,
  timingWords,
  unchangedWords,
  whyOf,
  breakdownForAgent,
  budgetWords,
  callStatus,
  changesData,
  contractWords,
  deployedWords,
  differencePlace,
  differenceWords,
  draftOf,
  errorsWords,
  functionChangeWords,
  functionPlace,
  graphqlAsks,
  graphqlOf,
  graphqlRequest,
  grpcFailure,
  grpcRefusal,
  matching,
  msWords,
  operationName,
  operationShown,
  parseIgnore,
  profileChange,
  profileChangeForAgent,
  profileChangeWords,
  profileForAgent,
  profileWords,
  partCount,
  partsWords,
  queriesChange,
  rangeWords,
  requestChangesData,
  requestHeaders,
  requestPath,
  requestShown,
  rowShown,
  runForAgent,
  runWords,
  runsWords,
  samplerEnv,
  screenRunWords,
  shownBody,
  shownName,
  sizeWords,
  splitWords,
  spread,
  statusTone,
  statusWords,
  statusesWords,
  streamWords,
  taskFromMeasure,
  tasksFromMeasure,
  timeChange,
  timeParts,
  timesSummary,
  timesWords,
  inContainer,
  traceEnv,
  tookWords,
  type ApiAnswer,
  type ApiBreakdown,
  type ApiOperation,
  type ApiProfile,
  type ApiRun,
  type ApiRunRow,
  type ApiSide,
  describeWords,
} from './api';
import { describePointed } from './preview';

const operation = (over: Partial<ApiOperation> = {}): ApiOperation => ({
  id: 'GET /orders/{id}',
  method: 'GET',
  path: '/orders/{id}',
  summary: 'One order',
  tags: ['orders'],
  deprecated: false,
  parameters: [
    { name: 'id', in: 'path', required: true, kind: 'integer', example: '7', about: '' },
    { name: 'expand', in: 'query', required: false, kind: 'string', example: 'lines', about: '' },
    { name: 'X-Shop', in: 'header', required: false, kind: 'string', example: '', about: '' },
  ],
  body: null,
  responses: ['200'],
  change: null,
  ...over,
});

const answer = (over: Partial<ApiAnswer> = {}): ApiAnswer => ({
  status: 500,
  reason: 'Internal Server Error',
  headers: [['content-type', 'application/json']],
  body: '{"detail":"boom"}',
  kind: 'json',
  size: 17,
  cut: false,
  took: 12,
  sent: { method: 'POST', url: 'http://localhost:8000/api/orders?dry=1' },
  ...over,
});

describe('the request for an operation', () => {
  it('starts from what the description needs, and leaves an optional filter empty', () => {
    const draft = draftOf(operation());
    expect(draft.values).toEqual({ 'path:id': '7' });
    expect(draftOf(operation({ body: { kind: 'application/json', required: true, example: '{"a":1}' } })).body).toBe(
      '{"a":1}',
    );
  });

  it('fills the blanks of the path and adds the query, each piece written out', () => {
    const draft = { values: { 'path:id': 'a/b c', 'query:expand': 'lines&buyer' }, headers: '', body: '' };
    expect(requestPath('/api', operation(), draft)).toEqual({
      path: '/api/orders/a%2Fb%20c?expand=lines%26buyer',
      missing: [],
    });
  });

  it('names a blank of the path that has no value yet', () => {
    expect(requestPath('', operation(), { values: {}, headers: '', body: '' })).toEqual({
      path: '/orders/{id}',
      missing: ['id'],
    });
  });

  it('sends the header parameters, the lines typed, and says what the body is', () => {
    const one = operation({ body: { kind: 'application/json', required: true, example: '' } });
    const draft = { values: { 'header:X-Shop': 'berlin' }, headers: 'X-Trace: 1\n\n', body: '{}' };
    expect(requestHeaders(one, draft)).toEqual({
      headers: [
        ['X-Shop', 'berlin'],
        ['X-Trace', '1'],
        ['Content-Type', 'application/json'],
      ],
      problem: null,
    });
    // What the user says the body is stands; a body typed by hand for any request is guessed.
    expect(requestHeaders(one, { ...draft, headers: 'content-type: text/csv' }).headers).toContainEqual([
      'content-type',
      'text/csv',
    ]);
    expect(requestHeaders(null, { values: {}, headers: '', body: 'a,b' }).headers).toEqual([
      ['Content-Type', 'text/plain'],
    ]);
    expect(requestHeaders(null, { values: {}, headers: 'no colon here', body: '' }).problem).toContain(
      'is not a header',
    );
  });

  it('says why a body is not JSON before it is sent', () => {
    expect(bodyProblem('application/json', '{"a":1}')).toBeNull();
    expect(bodyProblem('application/json', '')).toBeNull();
    expect(bodyProblem('application/json', '{a:1}')).toMatch(/^The body is not JSON/);
    expect(bodyProblem('text/plain', '{a:1}')).toBeNull();
  });
});

describe('the answer', () => {
  it('is read in sizes, times and tones', () => {
    expect([sizeWords(17), sizeWords(1536), sizeWords(20 * 1024), sizeWords(3 * 1024 * 1024)]).toEqual([
      '17 B',
      '1.5 KB',
      '20 KB',
      '3.0 MB',
    ]);
    expect([tookWords(12), tookWords(1400)]).toEqual(['12 ms', '1.4 s']);
    expect([200, 302, 404, 503].map(statusTone)).toEqual(['good', 'moved', 'refused', 'failed']);
  });

  it('lays JSON out and leaves the rest as it came', () => {
    expect(shownBody(answer())).toBe('{\n  "detail": "boom"\n}');
    expect(shownBody(answer({ body: '{"cut', kind: 'json' }))).toBe('{"cut');
    expect(shownBody(answer({ body: 'plain', kind: 'text' }))).toBe('plain');
  });

  it('goes to the agent with its request, without the values of the headers kept for the project', () => {
    const made = answerForAgent(
      answer(),
      {
        headers: [
          ['Authorization', 'Bearer shop-key'],
          ['Content-Type', 'application/json'],
        ],
        body: '{"sku":"tea-1"}',
      },
      [['authorization', 'Bearer shop-key']],
    );
    expect(made.title).toBe('POST /api/orders answered 500');
    expect(made.text).toBe(
      [
        'POST http://localhost:8000/api/orders?dry=1',
        'authorization: (kept for the project, not shown)',
        'Content-Type: application/json',
        '',
        '{"sku":"tea-1"}',
        '',
        'Answered 500 Internal Server Error in 12 ms:',
        '{\n  "detail": "boom"\n}',
      ].join('\n'),
    );
    expect(made.text).not.toContain('shop-key');
  });

  it('is cut for the agent when it is long, and said to be cut', () => {
    const long = answerForAgent(
      answer({ body: 'x'.repeat(9000), kind: 'text', size: 9000 }),
      { headers: [], body: '' },
      [],
    );
    expect(long.text).toContain('… (cut: the answer is 8.8 KB)');
    expect(long.text.length).toBeLessThan(6400);
    const bytes = answerForAgent(answer({ kind: 'binary', body: '', size: 2048 }), { headers: [], body: '' }, []);
    expect(bytes.text).toContain('(2.0 KB that are not text)');
  });

  it('stands before the next message as what the user shows, with what they say about it', () => {
    const text = describePointed(null, [], '/work', [
      { n: 1, title: 'POST /orders answered 500', text: 'boom\n', note: ' it should be 201 ' },
    ]);
    expect(text).toBe(
      'The user shows you this from the preview: POST /orders answered 500. They say: "it should be 201"\n\n```\nboom\n```',
    );
  });
});

describe('the list and the contract', () => {
  it('finds operations by every word typed, in the method, the path, the summary or a tag', () => {
    const all = [
      operation(),
      operation({ id: 'POST /carts', method: 'POST', path: '/carts', summary: 'A new cart', tags: [] }),
    ];
    expect(matching(all, '')).toHaveLength(2);
    expect(matching(all, 'post cart').map((one) => one.id)).toEqual(['POST /carts']);
    expect(matching(all, 'ORDERS one').map((one) => one.id)).toEqual(['GET /orders/{id}']);
    expect(matching(all, 'nothing')).toEqual([]);
  });

  it('counts the changes of a contract by weight', () => {
    const change = (level: 'breaking' | 'careful' | 'safe') => ({ operation: 'GET /a', level, text: '' });
    expect(contractWords([])).toBe('No change in the contract');
    expect(contractWords([change('breaking'), change('safe'), change('breaking')])).toBe('2 breaking, 1 safe');
    expect(contractWords([change('careful')])).toBe('1 to check');
  });
});

const side = (times: number[], over: Partial<ApiSide> = {}): ApiSide => ({
  status: 200,
  statuses: [200],
  times,
  size: 120,
  problem: null,
  ...over,
});

const row = (over: Partial<ApiRunRow> = {}): ApiRunRow => ({
  method: 'GET',
  path: '/orders',
  task: side([6, 7, 8]),
  base: side([12, 13, 30]),
  answers: 'same',
  differences: [],
  more: 0,
  unsteady: [],
  ignored: 0,
  note: null,
  ...over,
});

const run = (over: Partial<ApiRun> = {}): ApiRun => ({
  name: 'Dashboard reads',
  address: 'localhost:8000',
  against: 'localhost:8001',
  rounds: 3,
  asked: 3,
  warmed: true,
  stopped: false,
  broke: null,
  skipped: [],
  ignore: [],
  took: 900,
  rows: [row()],
  ...over,
});

describe('a service that speaks GraphQL', () => {
  const document = 'query orders($state: State) {\n  orders(state: $state) {\n    id\n  }\n}';
  const orders = operation({
    id: 'query orders',
    method: 'POST',
    path: '/graphql',
    summary: 'The orders of the shop.',
    tags: [],
    parameters: [],
    body: {
      kind: 'application/json',
      required: true,
      example: JSON.stringify({ query: document, variables: {} }),
    },
    responses: [],
    graphql: 'query',
  });
  const placing = operation({
    ...orders,
    id: 'mutation placeOrder',
    summary: '',
    body: {
      kind: 'application/json',
      required: true,
      example: JSON.stringify({ query: 'mutation placeOrder { placeOrder }', variables: { order: { sku: '' } } }),
    },
    graphql: 'mutation',
  });
  const posted = (body: unknown) => ({ method: 'POST', path: '/graphql', headers: [], body: JSON.stringify(body) });

  it('shows an operation by its field, not by the method and the path all of them share', () => {
    expect(operationShown(orders)).toEqual({ tag: 'query', tone: 'GET', name: 'orders' });
    expect(operationShown(placing)).toEqual({ tag: 'mutation', tone: 'POST', name: 'placeOrder' });
    expect(operationShown(operation())).toEqual({ tag: 'GET', tone: 'GET', name: '/orders/{id}' });
    expect(shownName(operationShown(orders))).toBe('query orders');
    // The filter finds it by its kind, its field and its summary; "post" finds no query.
    expect(matching([orders, placing], 'orders').map((one) => one.id)).toEqual(['query orders']);
    expect(matching([orders, placing], 'mutation').map((one) => one.id)).toEqual(['mutation placeOrder']);
    expect(matching([orders, placing], 'shop')).toEqual([orders]);
    expect(matching([orders, placing], 'post')).toEqual([]);
  });

  it('starts from a document and its variables in place of a body', () => {
    expect(draftOf(orders)).toEqual({ values: {}, headers: '', body: '', document, variables: '' });
    expect(draftOf(placing).variables).toBe('{\n  "order": {\n    "sku": ""\n  }\n}');
    // A body the core could not have made is no document, and nothing is made up.
    expect(draftOf({ ...orders, body: null })).toMatchObject({ document: '', variables: '' });
  });

  it('makes the request of the two, and says why one cannot be sent', () => {
    expect(graphqlRequest({ document, variables: ' ' })).toEqual({
      query: document,
      variables: {},
      body: JSON.stringify({ query: document }),
      problem: null,
    });
    const filled = graphqlRequest({ document, variables: '{"state": "OPEN"}' });
    expect(filled.variables).toEqual({ state: 'OPEN' });
    expect(JSON.parse(filled.body)).toEqual({ query: document, variables: { state: 'OPEN' } });
    expect(graphqlRequest({ document: '  ', variables: '' }).problem).toBe('Write the document: a query or a mutation');
    expect(graphqlRequest({ document, variables: '{state: OPEN}' }).problem).toMatch(/^The variables are not JSON: /);
    expect(graphqlRequest({ document, variables: '[1]' }).problem).toBe(
      'The variables are an object of JSON, such as {"id": 7}',
    );
    expect(graphqlRequest({}).problem).not.toBeNull();
    // What the content of the body is, is said as for any body that is JSON.
    const { headers } = requestHeaders(orders, { ...draftOf(orders), body: filled.body });
    expect(headers).toEqual([['Content-Type', 'application/json']]);
  });

  it('reads what a document asks off its first field', () => {
    expect(graphqlAsks(document)).toEqual({ kind: 'query', field: 'orders' });
    expect(graphqlAsks('{ orders { id } }')).toEqual({ kind: 'query', field: 'orders' });
    expect(graphqlAsks('# the open ones\nquery { mine: orders(state: OPEN) { id } }')).toEqual({
      kind: 'query',
      field: 'orders',
    });
    expect(
      graphqlAsks(
        'mutation Place($order: NewOrder! = { note: "a ) in a note" }) @live(if: true) { placeOrder(order: $order) { id } }',
      ),
    ).toEqual({ kind: 'mutation', field: 'placeOrder' });
    expect(graphqlAsks('subscription { placed { id } }')).toEqual({ kind: 'subscription', field: 'placed' });
    for (const text of ['tea', 'query Orders(', '{ ...Everything }', '']) expect(graphqlAsks(text)).toBeNull();
  });

  it('calls a request of a set by what it asks, and takes a query for a reading', () => {
    const query = posted({ query: '{ orders { id } }' });
    const mutation = posted({ query: 'mutation { placeOrder(order: {sku: "tea-1"}) { id } }' });
    const search = posted({ query: 'tea', page: 2 });
    expect(requestShown(query)).toEqual({ tag: 'query', tone: 'GET', name: 'orders' });
    expect(requestShown(mutation)).toEqual({ tag: 'mutation', tone: 'POST', name: 'placeOrder' });
    expect(requestShown(search)).toEqual({ tag: 'POST', tone: 'POST', name: '/graphql' });
    expect([query, mutation, search].map(requestChangesData)).toEqual([false, true, true]);
    expect(requestChangesData({ method: 'GET', body: '' })).toBe(false);
    expect(graphqlOf({ method: 'PUT', body: query.body })).toBeNull();
    expect(graphqlOf({ method: 'POST', body: '{"query": ' })).toBeNull();
    // A row of a run goes by what the core said the request asks.
    expect(rowShown({ method: 'POST', path: '/graphql', name: 'query orders' })).toEqual(requestShown(query));
    expect(rowShown({ method: 'GET', path: '/orders' })).toEqual({ tag: 'GET', tone: 'GET', name: '/orders' });
  });

  it('takes an answer that says in its body that it failed for a failure, whatever its status', () => {
    const failed = answer({ status: 200, reason: 'OK', errors: ['A sku is needed (at placeOrder)'] });
    expect(answerTone(failed)).toBe('refused');
    expect(answerTone(answer({ status: 200, errors: null }))).toBe('good');
    expect(answerTone(answer({ status: 500, errors: ['It broke'] }))).toBe('failed');
    expect([errorsWords(['one']), errorsWords(['one', 'two'])]).toEqual(['1 error', '2 errors']);

    const sent = { headers: [] as [string, string][], body: '{"query":"mutation placeOrder { placeOrder }"}' };
    const made = answerForAgent(
      { ...failed, body: '{"errors":[]}' },
      sent,
      [],
      null,
      null,
      null,
      'mutation placeOrder',
    );
    expect(made.title).toBe('mutation placeOrder answered with errors');
    expect(made.text).toContain('Answered 200 OK, with 1 error in the body, in 12 ms:');
    const fine = answerForAgent(answer({ status: 200, reason: 'OK' }), sent, [], null, null, null, 'query orders');
    expect(fine.title).toBe('query orders answered 200');
  });

  it('says in the run of a set which request it was and that its answer failed', () => {
    const side: ApiSide = { status: 200, statuses: [200], times: [4, 5, 6], size: 40, problem: null };
    const run: ApiRun = {
      name: 'Shop',
      address: 'localhost:8000',
      against: null,
      rounds: 3,
      asked: 3,
      warmed: true,
      stopped: false,
      broke: null,
      skipped: ['mutation placeOrder'],
      ignore: [],
      took: 40,
      rows: [
        {
          method: 'POST',
          path: '/graphql',
          name: 'query orders',
          errors: ['Not signed in'],
          task: side,
          base: null,
          answers: null,
        },
      ],
    };
    const text = runForAgent(run).text;
    expect(text).toContain('query orders: 5.0 ms (4.0–6.0 ms), answered 200');
    expect(text).toContain("  The task's answer says it failed: Not signed in");
    expect(text).toContain('Not sent, because they change data: mutation placeOrder.');
    expect(text).not.toContain('POST /graphql');
  });
});

describe('a service that speaks gRPC', () => {
  const getting = operation({
    id: 'shop.Orders/GetOrder',
    method: 'POST',
    path: '/shop.Orders/GetOrder',
    summary: 'Takes shop.GetOrderRequest and gives shop.Order.',
    tags: [],
    parameters: [],
    body: { kind: 'application/json', required: true, example: '{\n  "id": ""\n}' },
    responses: [],
    grpc: 'unary',
  });
  const listing = operation({
    ...getting,
    id: 'shop.Orders/ListOrders',
    path: '/shop.Orders/ListOrders',
    grpc: 'server',
  });
  const importing = operation({ ...getting, id: 'shop.Orders/ImportOrders', grpc: 'client' });
  const talking = operation({ ...getting, id: 'shop.Orders/Talk', grpc: 'both' });
  const said = (over: Partial<NonNullable<ApiAnswer['grpc']>> = {}): NonNullable<ApiAnswer['grpc']> => ({
    code: 'OK',
    message: '',
    stream: false,
    messages: 1,
    cut: null,
    listened: 10,
    ...over,
  });
  const got = (over: Partial<ApiAnswer> = {}) =>
    answer({
      status: 0,
      reason: 'OK',
      body: '{"id":"7"}',
      grpc: said(),
      sent: { method: 'POST', url: 'http://127.0.0.1:50051/shop.Orders/GetOrder' },
      ...over,
    });

  it('shows a method by the name gRPC calls it by, and whether it gives one message or a stream', () => {
    expect(operationShown(getting)).toEqual({ tag: 'unary', tone: 'POST', name: 'shop.Orders/GetOrder' });
    expect(operationShown(listing)).toEqual({ tag: 'stream', tone: 'POST', name: 'shop.Orders/ListOrders' });
    // One that cannot be sent from here has no colour.
    expect(operationShown(importing)).toEqual({ tag: 'stream', tone: '', name: 'shop.Orders/ImportOrders' });
    expect(operationName(getting)).toBe('shop.Orders/GetOrder');
    expect(operationName(operation())).toBe('GET /orders/{id}');
    expect(matching([getting, listing], 'listorders').map((one) => one.id)).toEqual(['shop.Orders/ListOrders']);
    expect(matching([getting, listing], 'post')).toEqual([]);
  });

  it('starts from the message the method takes, and does not say of it that it is JSON on the wire', () => {
    expect(draftOf(getting)).toEqual({ values: {}, headers: '', body: '{\n  "id": ""\n}' });
    expect(requestHeaders(getting, { ...draftOf(getting), headers: 'X-Trace: t-1' })).toEqual({
      headers: [['X-Trace', 't-1']],
      problem: null,
    });
  });

  it('says plainly that a method which takes a stream cannot be sent yet', () => {
    expect([grpcRefusal(getting), grpcRefusal(listing), grpcRefusal(operation())]).toEqual([null, null, null]);
    for (const one of [importing, talking])
      expect(grpcRefusal(one)).toBe(
        'This method takes a stream of messages, and a stream cannot be sent from here yet',
      );
  });

  it('reads the status of gRPC where the status of HTTP stands for the others', () => {
    const missing = got({
      status: 5,
      reason: 'NOT_FOUND',
      body: '',
      grpc: said({ code: 'NOT_FOUND', message: 'No order has the id "8"', messages: 0 }),
    });
    expect([statusWords(got()), statusWords(missing), statusWords(answer())]).toEqual([
      'OK',
      'NOT_FOUND',
      '500 Internal Server Error',
    ]);
    // 5 is NOT_FOUND here, and not a status of HTTP that says all is well.
    expect([answerTone(got()), answerTone(missing)]).toEqual(['good', 'refused']);
    expect(answerTone(got({ status: 13, reason: 'INTERNAL', grpc: said({ code: 'INTERNAL' }) }))).toBe('failed');
    expect(grpcFailure(got())).toBeNull();
    expect(grpcFailure(answer())).toBeNull();
    expect(grpcFailure(missing)).toBe('The service answered NOT_FOUND and said: No order has the id "8"');
    expect(grpcFailure(got({ grpc: said({ code: 'UNAVAILABLE' }) }))).toBe(
      'The service answered UNAVAILABLE and said nothing more.',
    );
    expect(statusesWords(got({ statuses: [0, 5, 99] }))).toBe('OK, NOT_FOUND, 99');
    expect(statusesWords(answer({ statuses: [200, 404] }))).toBe('200, 404');

    const made = answerForAgent(
      missing,
      { headers: [], body: '{"id":"8"}' },
      [],
      null,
      null,
      null,
      'shop.Orders/GetOrder',
    );
    expect(made.title).toBe('shop.Orders/GetOrder answered NOT_FOUND');
    expect(made.text).toContain('(gRPC: the message is written here as JSON and went as protobuf)');
    expect(made.text).toContain('Answered NOT_FOUND ("No order has the id "8"") in 12 ms:');
    expect(answerForAgent(got(), { headers: [], body: '' }, [], null, null, null, 'shop.Orders/GetOrder').title).toBe(
      'shop.Orders/GetOrder answered OK',
    );
  });

  it('says how much of a stream is shown, and makes up no status for one that was left', () => {
    expect(streamWords(got())).toBeNull();
    expect(streamWords(answer())).toBeNull();
    expect(streamWords(got({ grpc: said({ stream: true, messages: 3 }) }))).toBe('3 messages');
    expect(streamWords(got({ grpc: said({ stream: true, messages: 1 }) }))).toBe('1 message');
    const long = got({ reason: '', cut: true, grpc: said({ code: null, stream: true, messages: 200, cut: 'count' }) });
    expect(streamWords(long)).toBe('the first 200 messages; the stream had more');
    expect([statusWords(long), answerTone(long)]).toEqual(['no status', 'moved']);
    expect(grpcFailure(long)).toBeNull();
    expect(streamWords(got({ grpc: said({ code: null, stream: true, messages: 4, cut: 'time' }) }))).toBe(
      '4 messages in 10 seconds; the stream was still going',
    );
    const made = answerForAgent(long, { headers: [], body: '{}' }, [], null, null, null, 'shop.Orders/ListOrders');
    expect(made.title).toBe('shop.Orders/ListOrders answered no status');
    expect(made.text).toContain('Answered no status in 12 ms, the first 200 messages; the stream had more:');
  });
});

describe('a request sent many times', () => {
  it('is said by its middle time and by how far the times lie apart', () => {
    expect(spread([])).toBeNull();
    expect(spread([9, 3, 5])).toEqual({ min: 3, median: 5, max: 9 });
    expect(spread([4, 2, 8, 6])?.median).toBe(5);
    expect(runsWords([12.4, 9.1, 31.2])).toBe('median 12 ms, 9.1–31 ms over 3');
    expect(runsWords([])).toBe('');
  });

  it('has a time a person reads: a few milliseconds keep a sign after the point', () => {
    expect([0.34, 3.44, 9.96, 12.4, 999.6, 1420].map(msWords)).toEqual([
      '0.3 ms',
      '3.4 ms',
      '10 ms',
      '12 ms',
      '1.0 s',
      '1.4 s',
    ]);
    expect(rangeWords(3.2, 3.2)).toBe('3.2 ms');
    expect(rangeWords(9.1, 31)).toBe('9.1–31 ms');
    expect(rangeWords(800, 1400)).toBe('800 ms–1.4 s');
  });

  it('goes to the agent with how the times lay', () => {
    const many = answer({ status: 200, reason: 'OK', runs: [12, 9, 31], statuses: [200, 500] });
    const made = answerForAgent(many, { headers: [], body: '' }, []);
    expect(made.text).toContain(
      'Answered 200 OK in 12 ms, the last of 3 sendings (median 12 ms, 9.0–31 ms over 3; the statuses were 200 and 500):',
    );
    expect(answerForAgent(answer(), { headers: [], body: '' }, []).text).toContain('in 12 ms:');
  });
});

describe('a set of requests against the base', () => {
  it('says faster or slower only for a change somebody could tell', () => {
    expect(timeChange([], [1])).toBeNull();
    // Every time of the task is under every time of the base: it holds.
    expect(timeChange([12, 13, 30], [6, 7, 8])).toEqual({ way: 'faster', words: '46 % faster', doubt: null });
    expect(timeChange([100, 110, 120], [20, 22, 25])).toEqual({ way: 'faster', words: '5.0× faster', doubt: null });
    // The times of the two overlap: the word is said, and the doubt with it.
    expect(timeChange([10, 12, 30], [14, 20, 22])).toEqual({ way: 'slower', words: '67 % slower', doubt: 'overlap' });
    expect(timeChange([10], [20])?.doubt).toBe('few');
    // Less than a tenth, or less than half a millisecond, is no change.
    expect(timeChange([100, 100, 100], [105, 105, 105])?.way).toBe('same');
    expect(timeChange([0.4, 0.4, 0.4], [0.7, 0.7, 0.7])?.words).toBe('about the same');
  });

  it('counts the answers that are the same and the ones that differ', () => {
    const went = run({
      rows: [
        row(),
        row({ answers: 'unsteady', unsteady: ['made'] }),
        row({ answers: 'differs', task: side([40, 41, 42]) }),
        row({ answers: 'unknown', task: side([12, 13, 30]) }),
      ],
    });
    expect(answersSummary(went)).toBe(
      '2 of 4 answers are the same (1 but for what changes by itself), 1 differs, 1 not compared',
    );
    expect(timesSummary(went)).toBe('2 faster, 1 slower, 1 about the same');
    expect(answersSummary(run())).toBe('1 of 1 answer is the same');
    expect(answersSummary(run({ against: null }))).toBeNull();
    expect(timesSummary(run({ against: null }))).toBeNull();
  });

  it('says how the run went: the rounds, the warming up and the turns', () => {
    expect(runWords(run())).toBe(
      '3 rounds, after one more to warm both up. The task and the base took turns to go first.',
    );
    expect(runWords(run({ against: null, rounds: 1, asked: 1, warmed: false }))).toBe('1 round.');
    expect(runWords(run({ rounds: 2, asked: 5 }))).toContain('It was asked for 5.');
  });

  it('names a difference by its place and by what each side has there', () => {
    expect(differenceWords({ path: 'total', base: '40', task: '41' })).toBe('40 in the base, 41 in the task');
    expect(differenceWords({ path: 'note', base: null, task: '"new"' })).toBe('only in the task: "new"');
    expect(differenceWords({ path: 'old', base: '1', task: null })).toBe('gone in the task; the base has 1');
    expect(differencePlace({ path: '', base: '2 items', task: '3 items' })).toBe('the answer');
    expect(answersWord({ answers: 'differs' })).toEqual({ words: 'differ', tone: 'failed', but: null });
    expect(answersWord({ answers: 'unsteady' }).but).toBe('but for what changes by itself');
    expect(answersWord({ answers: null }).words).toBe('');
  });

  it('reads the fields to leave out as they are typed', () => {
    expect(parseIgnore(' updated_at, items[].id ,\n,trace\nupdated_at')).toEqual(['updated_at', 'items[].id', 'trace']);
    expect(parseIgnore('  ')).toEqual([]);
    expect(changesData('get')).toBe(false);
    expect(changesData('DELETE')).toBe(true);
  });

  it('goes to the agent as times and differences, with no header of any request', () => {
    const went = run({
      ignore: ['made'],
      skipped: ['POST /orders'],
      rows: [
        row(),
        row({
          path: '/report',
          answers: 'differs',
          task: side([40, 41, 42], { statuses: [200, 500] }),
          differences: [{ path: 'rows[0].sum', base: '40', task: '41' }],
          more: 2,
        }),
        row({ path: '/now', answers: 'unsteady', unsteady: ['made'] }),
        row({ path: '/slow', answers: 'unknown', task: side([], { problem: 'No answer came in 30 seconds' }) }),
      ],
    });
    const made = runForAgent(went);
    expect(made.title).toBe(
      '"Dashboard reads" against the base: 2 of 4 answers are the same (1 but for what changes by itself), 1 differs, 1 not compared; 2 faster, 1 slower',
    );
    expect(made.text.split('\n')).toEqual([
      'The set of requests "Dashboard reads" was sent to the task (localhost:8000) and to a service that runs the base (localhost:8001), one request at a time: 3 rounds, after one more to warm both up. The task and the base took turns to go first.',
      'Times are the middle one of the rounds, with the fastest and the slowest.',
      '',
      'GET /orders: base 13 ms (12–30 ms), task 7.0 ms (6.0–8.0 ms), 46 % faster.',
      'GET /report: base 13 ms (12–30 ms), task 41 ms (40–42 ms), statuses 200 and 500, 3.2× slower.',
      '  The answers differ:',
      '    rows[0].sum: 40 in the base, 41 in the task',
      '    and 2 more',
      'GET /now: base 13 ms (12–30 ms), task 7.0 ms (6.0–8.0 ms), 46 % faster.',
      '  The answers are the same but for what changes from call to call by itself (made).',
      'GET /slow: base 13 ms (12–30 ms), task no answer (No answer came in 30 seconds).',
      '',
      'Left out of the comparison: made.',
      '',
      'Not sent, because they change data: POST /orders.',
    ]);

    const alone = runForAgent(
      run({ against: null, warmed: false, rounds: 1, asked: 1, rows: [row({ base: null, answers: null })] }),
    );
    expect(alone.title).toBe('"Dashboard reads": 1 request, 1 round');
    expect(alone.text).toContain('GET /orders: 7.0 ms (6.0–8.0 ms), answered 200');
  });
});

const split = (over: Partial<ApiBreakdown> = {}): ApiBreakdown => ({
  name: 'GET /orders',
  total: 200,
  sql: 21,
  queries: 14,
  calls: 30,
  called: 1,
  own: 149,
  byQuery: [
    { text: 'select sku from orders where id = $1', times: 13, took: 13, rows: null },
    { text: 'select id from orders', times: 1, took: 8, rows: 50 },
  ],
  moreQueries: 0,
  byCall: [{ method: 'GET', url: 'http://prices.local/now', status: 404, times: 1, took: 30 }],
  moreCalls: 0,
  findings: [{ kind: 'repeated', text: 'One query was sent 13 times for this one request' }],
  ...over,
});

describe('where the time of a request went', () => {
  it('is three parts of the whole, and a part of no time is left out', () => {
    const parts = timeParts(split());
    expect(parts.map((part) => [part.key, part.ms, part.share, part.count])).toEqual([
      ['own', 149, 75, null],
      ['sql', 21, 11, 14],
      ['calls', 30, 15, 1],
    ]);
    expect(partsWords(parts)).toBe('its own code 75 %, database 11 %, other services 15 %');
    expect(parts.map(partCount)).toEqual(['', '14 queries', '1 call']);
    // A request that asked nobody: its own code alone.
    const alone = timeParts(split({ sql: 0, queries: 0, calls: 0, called: 0, own: 200 }));
    expect(alone.map((part) => part.key)).toEqual(['own']);
    expect(timeParts(split({ total: 0, own: 0, sql: 0, queries: 1, calls: 0, called: 0 }))[0].share).toBe(0);
  });

  it('goes to the agent as the parts, what the numbers show, and the heaviest queries and calls', () => {
    expect(breakdownForAgent(split())).toEqual([
      'Where the 200 ms went, as the service itself measured (GET /orders):',
      '- Its own code: 149 ms, 75 %',
      '- Database: 21 ms, 11 %, 14 queries',
      '- Other services: 30 ms, 15 %, 1 call',
      '',
      'What the numbers show:',
      '- One query was sent 13 times for this one request',
      '',
      'Queries, the longest first (their text comes without the values):',
      '- 13× 13 ms: select sku from orders where id = $1',
      '- 1× 8.0 ms, 50 rows: select id from orders',
      '',
      'Calls to other services:',
      '- 1× 30 ms: GET http://prices.local/now answered 404',
    ]);
    // Past a dozen, the rest are counted; a call that got no answer says so.
    const many = split({
      byQuery: Array.from({ length: 15 }, (_, at) => ({ text: `select ${at}`, times: 1, took: 1, rows: null })),
      moreQueries: 4,
      byCall: [{ method: 'POST', url: 'http://mail.local/send', status: null, times: 2, took: 60 }],
      findings: [],
    });
    const lines = breakdownForAgent(many);
    expect(lines).toContain('- and 7 more');
    expect(lines).toContain('- 2× 60 ms: POST http://mail.local/send answered no answer');
    expect(lines).not.toContain('What the numbers show:');
    // A service that marks the values of its queries: how many sendings went with the same ones is said.
    const marked = split({
      byQuery: [{ text: 'select sku from orders where id = $1', times: 13, took: 13, rows: 13, same: 9 }],
    });
    expect(breakdownForAgent(marked)).toContain(
      '- 13× 13 ms, 13 rows, 9 of them with the same values: select sku from orders where id = $1',
    );
    expect(timesWords({ times: 13, same: 9 })).toBe('13, 9 with the same values');
    expect(timesWords({ times: 5, same: 5 })).toBe('5, all with the same values');
    // Once with each of its values, or not marked at all: the number alone.
    expect(timesWords({ times: 4, same: 1 })).toBe('4');
    expect(timesWords({ times: 4 })).toBe('4');
    // With the answer, it stands under it.
    const made = answerForAgent(answer(), { headers: [], body: '' }, [], split());
    expect(made.text).toContain('\n\nWhere the 200 ms went, as the service itself measured (GET /orders):');
  });

  it('names what a service is started with to send its traces, and the other name of this computer in a container', () => {
    const here = traceEnv('http://127.0.0.1:50127/otlp/task-1');
    expect(here[0]).toBe('OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:50127/otlp/task-1');
    expect(here).toContain('OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf');
    expect(here).toContain('OTEL_TRACES_EXPORTER=otlp');
    expect(traceEnv('http://127.0.0.1:50127/otlp/task-1', true)[0]).toBe(
      'OTEL_EXPORTER_OTLP_ENDPOINT=http://host.docker.internal:50127/otlp/task-1',
    );
    expect(traceEnv('http://localhost:50127/otlp/t', true)[0]).toContain('//host.docker.internal:50127/');
    // Where the editor has a door for containers, they come in at its port.
    expect(traceEnv('http://127.0.0.1:50127/otlp/task-1', true, 40001)[0]).toBe(
      'OTEL_EXPORTER_OTLP_ENDPOINT=http://host.docker.internal:40001/otlp/task-1',
    );
    expect(traceEnv('http://127.0.0.1:50127/otlp/task-1', false, 40001)[0]).toContain('//127.0.0.1:50127/');
    expect(inContainer('http://localhost/profile/t', 40001)).toBe('http://host.docker.internal:40001/profile/t');
    expect(inContainer('http://10.0.0.7:50127/otlp/t', 40001)).toBe('http://10.0.0.7:50127/otlp/t');
    expect(callStatus({ status: null })).toBe('no answer');
  });
});

describe('what each service asked its database, in a set against the base', () => {
  const asked = (queries: number, sql: number) => ({ total: 200, sql, queries, calls: 0, called: 0, own: 200 - sql });

  it('is said for each side, and as a change when the two differ', () => {
    expect(splitWords(asked(14, 21))).toBe('14 queries, 21 ms in the database');
    expect(splitWords(asked(1, 0.4))).toBe('1 query, 0.4 ms in the database');
    const both = row({
      base: side([12, 13, 30], { split: asked(27, 34) }),
      task: side([6, 7, 8], { split: asked(14, 21) }),
    });
    expect(queriesChange(both)).toBe('27 → 14 queries');
    // The same number is no change; a side that said nothing leaves nothing to say.
    expect(
      queriesChange(row({ base: side([1], { split: asked(3, 1) }), task: side([1], { split: asked(3, 2) }) })),
    ).toBeNull();
    expect(queriesChange(row({ task: side([1], { split: asked(3, 2) }) }))).toBeNull();
    expect(queriesChange(row({ base: null }))).toBeNull();
  });

  it('goes to the agent on a line under the times', () => {
    const went = run({
      rows: [
        row({ base: side([12, 13, 30], { split: asked(27, 34) }), task: side([6, 7, 8], { split: asked(14, 21) }) }),
      ],
    });
    expect(runForAgent(went).text).toContain(
      '\n  Database: 27 queries, 34 ms in the database in the base; 14 queries, 21 ms in the database in the task.',
    );
  });
});

describe('a budget over a set', () => {
  it('is written as the line the core keeps it as', () => {
    expect(budgetWords('Dashboard', { answers: true, queries: true, slower: true, percent: 20 })).toBe(
      'requests "Dashboard": answers as the base, no more queries than the base, at most 20 % slower than the base',
    );
    expect(budgetWords('Dashboard', { answers: true, queries: false, slower: false, percent: 20 })).toBe(
      'requests "Dashboard": answers as the base',
    );
  });
});

describe('a set sent as a screen', () => {
  it('says how long the whole screen took, and whether its requests were answered one at a time', () => {
    const queued = screenRunWords({
      against: null,
      screen: { together: 4, task: [330, 320, 340], base: null, alone: 325 },
    });
    expect(queued?.whole).toBe('The screen as a whole, up to 4 requests at once: 330 ms.');
    expect(queued?.queue).toContain('the service answers them one at a time');
    const apart = screenRunWords({
      against: 'localhost:8001',
      screen: { together: 6, task: [110, 120, 105], base: [240, 250, 260], alone: 410 },
    });
    expect(apart?.whole).toBe('The screen as a whole, up to 6 requests at once: base 250 ms, task 110 ms.');
    expect(apart?.queue).toBe('One after another they take 410 ms in all: the service does answer them side by side.');
    // Without what they take alone there is nothing to compare the screen with; a set sent in a row has no screen.
    expect(
      screenRunWords({ against: null, screen: { together: 2, task: [10], base: null, alone: null } })?.queue,
    ).toBeNull();
    expect(screenRunWords({ against: null, screen: null })).toBeNull();
    expect(screenRunWords({ against: null, screen: { together: 2, task: [], base: null, alone: 5 } })).toBeNull();
  });

  it('says what more workers would do for it, when the service said where the time of each request went', () => {
    const screen = { together: 6, task: [470], base: null, alone: 600 };
    const busy = {
      own: 480,
      longest: 100,
      workers: [
        { workers: 1, about: 480 },
        { workers: 2, about: 240 },
        { workers: 4, about: 120 },
        { workers: 8, about: 100 },
      ],
    };
    expect(screenRunWords({ against: null, screen: { ...screen, byWorkers: busy } })?.workers).toBe(
      "Asked alone, the requests spend 480 ms in all in the service's own code, and that is work one worker does one request at a time. So the screen takes at least about 480 ms with one worker, 240 ms with 2, 120 ms with 4 and 100 ms with 8; never less than its slowest request, 100 ms. The Run tab says how many workers answer now.",
    );
    // Requests that only wait: one worker is as good as many.
    const waiting = { own: 12, longest: 250, workers: [{ workers: 1, about: 250 }] };
    expect(screenRunWords({ against: null, screen: { ...screen, byWorkers: waiting } })?.workers).toBe(
      "Asked alone, the requests spend 12 ms in all in the service's own code, less than the slowest of them takes (250 ms): more workers would not make this screen faster. What it waits for would: the database, other services.",
    );
    // A service that sends no traces is not reckoned for.
    expect(screenRunWords({ against: null, screen })?.workers).toBeNull();
    expect(screenRunWords({ against: null, screen: { ...screen, byWorkers: null } })?.workers).toBeNull();
  });
});

describe('which of its own code a request spent its time in', () => {
  const profile = (over: Partial<ApiProfile> = {}): ApiProfile => ({
    window: 150,
    looks: 60,
    working: 86,
    waiting: 53,
    processor: 86,
    garbage: 27,
    collections: 60,
    functions: [
      { file: 'app/pairs.py', name: 'pairs', line: 11, took: 60, own: 60, waited: 0, withCalls: 60 },
      { file: 'app/rows.py', name: 'rows', line: 21, took: 26, own: 18, waited: 0, withCalls: 26 },
      { file: 'app/reports.py', name: 'report', line: 30, took: 0, own: 0, waited: 53, withCalls: 139 },
      { file: 'app/reports.py', name: 'outer', line: 3, took: 0, own: 0, waited: 0, withCalls: 139 },
    ],
    more: 0,
    findings: [{ kind: 'one-function', text: '`pairs` in `app/pairs.py` is 40 % of the request' }],
    coarse: null,
    rough: null,
    ...over,
  });

  it('is set against the profile of the base: what became cheaper, dearer, what is gone and what is new', () => {
    const fn = (file: string, name: string, line: number, took: number) => ({
      file,
      name,
      line,
      took,
      own: took,
      waited: 0,
      withCalls: took,
    });
    const base = profile({
      window: 480,
      functions: [
        fn('app/pairs.py', 'pairs', 11, 310),
        fn('app/rows.py', 'rows', 21, 26),
        fn('app/totals.py', 'sum_all', 4, 48),
        fn('app/dates.py', 'parse', 9, 20),
        fn('app/reports.py', 'report', 30, 0),
      ],
    });
    const task = profile({
      window: 210,
      functions: [
        // Moved down the file by the change: still the same function.
        fn('app/pairs.py', 'pairs', 19, 40),
        fn('app/rows.py', 'rows', 21, 27),
        fn('app/index.py', 'build', 5, 52),
        fn('app/dates.py', 'parse', 9, 50),
        fn('app/reports.py', 'report', 30, 0),
      ],
    });
    const change = profileChange(base, task);
    expect(change.rows.map((row) => [row.name, row.way])).toEqual([
      ['pairs', 'cheaper'],
      ['build', 'new'],
      ['sum_all', 'gone'],
      ['parse', 'dearer'],
      // Held still, so it comes last. A function that was never the one at work is not listed at all.
      ['rows', 'same'],
    ]);
    expect(change.rows.map(functionChangeWords)).toEqual([
      '310 ms → 40 ms, 87 % cheaper',
      'new: 52 ms',
      'gone: it took 48 ms',
      '20 ms → 50 ms, 2.5× dearer',
      '26 ms → 27 ms, about the same',
    ]);
    expect(profileChangeWords(change)).toBe(
      'The request took 480 ms in the base and 210 ms in the task: 1 function is cheaper, 1 function is dearer, 1 function is gone, 1 function is new.',
    );
    expect(profileChangeForAgent(change)).toEqual([
      'The functions of the project in this request, the base against the task, by a sampler in each service:',
      '- The request took 480 ms in the base and 210 ms in the task: 1 function is cheaper, 1 function is dearer, 1 function is gone, 1 function is new.',
      '- pairs (app/pairs.py:19): 310 ms → 40 ms, 87 % cheaper',
      '- build (app/index.py:5): new: 52 ms',
      '- sum_all (app/totals.py:4): gone: it took 48 ms',
      '- parse (app/dates.py:9): 20 ms → 50 ms, 2.5× dearer',
    ]);
    // Two profiles of the same code: nothing moved, and that is what is said.
    expect(profileChangeWords(profileChange(base, base))).toBe(
      'The request took 480 ms in the base and 480 ms in the task, and no function of the project moved by more than a time moves by itself.',
    );
    // With the answer, the comparison stands under the profile.
    const made = answerForAgent(answer(), { headers: [], body: '' }, [], null, task, change);
    expect(made.text).toContain('\n\nThe functions of the project in this request, the base against the task');
    // What a base that is started by hand is started with to be profiled as well.
    expect(samplerEnv('/data/python-sampler', 'http://127.0.0.1:50127/profile/t1')).toEqual([
      'PYTHONPATH=/data/python-sampler',
      'AE_PROFILE_TO=http://127.0.0.1:50127/profile/t1',
      'AE_PROFILE_ROOT=<the folder of the base>',
    ]);
  });

  it('says how the time splits into work, waiting and what is outside the project', () => {
    expect(profileWords(profile())).toBe("86 ms at work in the project's code, 53 ms waiting in it, 11 ms outside it");
    expect(profileWords(profile({ working: 150, waiting: 0 }))).toBe("150 ms at work in the project's code");
    expect(functionPlace({ file: 'app/pairs.py', line: 11 })).toBe('app/pairs.py:11');
  });

  it('goes to the agent with the functions that worked or waited, the heaviest first', () => {
    expect(profileForAgent(profile({ rough: 'The sampler looked 15 times.' }))).toEqual([
      "Which of the project's own code the 150 ms went to, by a sampler in the service (60 looks):",
      "- 86 ms at work in the project's code, 53 ms waiting in it, 11 ms outside it",
      '- the processor was at work for 86 ms, 57 %',
      '- the collector of garbage ran 60 times, 27 ms in all',
      '',
      'What the profile shows:',
      '- `pairs` in `app/pairs.py` is 40 % of the request',
      '',
      'The functions of the project the time was in, the heaviest first:',
      '- pairs (app/pairs.py:11): 60 ms, 40 %',
      '- rows (app/rows.py:21): 26 ms, 17 %',
      '- report (app/reports.py:30): 0.0 ms, 0 %, and 53 ms waiting',
      '',
      'The sampler looked 15 times.',
    ]);
  });

  it('becomes a task with no number typed by hand, called by the heaviest thing found', () => {
    const many = answer({
      status: 200,
      runs: [150, 148, 160],
      sent: { method: 'GET', url: 'http://localhost:8000/report?day=1' },
    });
    const made = taskFromMeasure(many, split(), profile());
    expect(made.title).toBe('Make GET /report faster: pairs is 40 % of it');
    const lines = made.text.split('\n');
    expect(lines[0]).toBe(
      'GET /report answers 200 in 150 ms (median 150 ms, 148–160 ms over 3). Make it faster without changing what it answers.',
    );
    expect(lines).toContain('Where the 200 ms went, as the service itself measured (GET /orders):');
    expect(lines).toContain('- pairs (app/pairs.py:11): 60 ms, 40 %');
    expect(lines.slice(-3)).toEqual([
      'Done when:',
      '- GET /report answers the same as before the change, field for field',
      '- it is faster, measured the same way: the same request, sent the same number of times',
    ]);
    // Several things to work on: a task for each, and each says which one thing it is about.
    const found = split({
      findings: [
        { kind: 'repeated', text: 'One query was sent 13 times for this one request' },
        { kind: 'not-database', text: '75 % of the time is the service’s own code' },
        { kind: 'failing-call', text: 'GET http://prices.local/now answered 404' },
      ],
    });
    const each = tasksFromMeasure(many, found, profile());
    expect(each.map((one) => one.title)).toEqual([
      // `pairs` is 40 % of the request and `rows` 17 %; `report` only waited.
      'Make GET /report faster: pairs is 40 % of it',
      'Make GET /report faster: rows is 17 % of it',
      'GET /report: one query is sent again and again',
      // That an index will not help is not a fault to work on.
      'GET /report: a call to another service fails',
    ]);
    const second = each[1]!.text.split('\n');
    expect(second.slice(0, 4)).toEqual([
      'GET /report answers 200 in 150 ms (median 150 ms, 148–160 ms over 3). Make it faster without changing what it answers.',
      '',
      'This task is about one thing in it: the function rows (app/rows.py:21), which is 26 ms of the request, 17 %.',
      'Other tasks, written from the same measurement, are about the other things: leave those as they are.',
    ]);
    // The numbers come along whole, and what is done says the one thing first.
    expect(second).toContain('- pairs (app/pairs.py:11): 60 ms, 40 %');
    expect(second.slice(-4)).toEqual([
      'Done when:',
      '- rows takes less of the request than the 26 ms it takes now',
      '- GET /report answers the same as before the change, field for field',
      '- it is faster, measured the same way: the same request, sent the same number of times',
    ]);
    expect(each[2]!.text).toContain(
      'This task is about one thing in it: this, which the numbers show: One query was sent 13 times for this one request.',
    );
    // One thing, or none, is one task: there is nothing to split.
    expect(tasksFromMeasure(many, null, profile({ functions: profile().functions.slice(0, 1) }))).toEqual([]);
    expect(tasksFromMeasure(many, null, null)).toEqual([]);
    // Without a function that stands out, it is called by how long it takes.
    const plain = taskFromMeasure(answer({ status: 200, took: 420 }), null, null);
    expect(plain.title).toBe('Make POST /api/orders faster: it takes 420 ms');
    expect(plain.text).not.toContain('Which of the project');
    // What Sentry says of the endpoint where it is deployed goes along, right under the time here.
    const beside = taskFromMeasure(answer({ status: 200, took: 420 }), null, null, 'Where it is deployed: 2 s.');
    expect(beside.text.split('\n').slice(2, 5)).toEqual([
      'Everything below was measured, not guessed.',
      '',
      'Where it is deployed: 2 s.',
    ]);
  });
});

describe('how long an endpoint takes where the app is deployed', () => {
  const found = {
    slug: 'shop-api',
    period: '14d',
    name: '/orders/{order_id}',
    environments: [
      { environment: 'production', p50: 412.3, p95: 1890, count: 18204 },
      { environment: 'staging', p50: 97, p95: 240.4, count: 1 },
    ],
  };

  it('is said by environment, the busiest first, with how it stands against the time here', () => {
    expect(deployedWords(found, 120)).toBe(
      'Where it is deployed, by Sentry over the last 14 days: production median 412 ms, 95th percentile 1.9 s over 18,204 requests · staging median 97 ms, 95th percentile 240 ms over 1 request. The middle time in production is 3.4× the time here.',
    );
    // A time here that is about the deployed one is not remarked on, and neither is one that is not known.
    expect(deployedWords(found, 400)).not.toContain('the time here');
    expect(deployedWords(found, null)).not.toContain('the time here');
    expect(deployedWords({ ...found, environments: [{ environment: '', p50: 900, p95: 950, count: 7 }] }, 30)).toBe(
      'Where it is deployed, by Sentry over the last 14 days: no environment median 900 ms, 95th percentile 950 ms over 7 requests. The middle time in there is 30× the time here.',
    );
  });

  it('says when Sentry has no transaction of the path, and nothing for a project joined to none', () => {
    expect(deployedWords({ slug: 'shop-api', period: '14d', name: null, seen: 4 }, 12)).toBe(
      'Sentry has no transaction of this path in shop-api over the last 14 days, among the 4 it has most of.',
    );
    expect(deployedWords({ slug: null }, 12)).toBeNull();
  });
});

describe('the base described by a command', () => {
  const settings = { address: '', spec: '', base: '', headers: [] as [string, string][] };
  it('says what the button does, how the run stands, and why what was printed is no description', () => {
    expect(describeWords({ settings }, null)).toContain('Name the command of the project that prints the description');
    expect(describeWords({ settings: { ...settings, describeFound: 'uv run python -c x' } }, null)).toBe(
      'It runs uv run python -c x in a copy of the project as it was where this branch left its base, and reads what it prints. No service is started.',
    );
    // The project's own command is the one that is said, not the one that was found.
    expect(describeWords({ settings: { ...settings, describe: 'make api', describeFound: 'other' } }, null)).toContain(
      'It runs make api in a copy',
    );
    expect(describeWords({ settings }, { running: true, exit: null, output: null })).toBe(
      'The command is running in a copy of the base.',
    );
    expect(
      describeWords({ settings }, { running: false, exit: 2, output: 'x', problem: 'It ended with code 2.' }),
    ).toBe('It ended with code 2.');
    expect(
      describeWords({ settings, describedBase: true }, { running: false, exit: 0, output: '', problem: null }),
    ).toContain('The base is described by what a command of the project printed');
  });
});

describe('what the task changes in the contract, field by field', () => {
  const contract = {
    against: 'main',
    changes: [
      {
        operation: 'GET /orders/export',
        level: 'breaking' as const,
        text: 'It now needs the query parameter `month`',
        delta: 'query month.required: false → true',
        why: 'A client written against the base may leave it out, and such a request no longer meets the contract.',
      },
      { operation: 'type Order', level: 'careful' as const, text: '`total` may now be null' },
      { operation: 'POST /orders/{id}/refund', level: 'safe' as const, text: 'It is new' },
    ],
  };

  it('says why a change matters: the core’s own reason, else what its weight means', () => {
    expect(whyOf(contract.changes[0]!)).toContain('may leave it out');
    expect(whyOf(contract.changes[1]!)).toBe(
      'A client written against the base keeps working unless it leans on this.',
    );
    expect(levelCounts(contract.changes)).toEqual([
      { level: 'breaking', count: 1 },
      { level: 'careful', count: 1 },
      { level: 'safe', count: 1 },
    ]);
  });

  it('names the operations the task left as they were, and counts the rest past a few', () => {
    const ops = [
      operation({ id: 'GET /orders', change: null }),
      operation({ id: 'GET /health', change: null }),
      operation({ id: 'GET /orders/export', change: 'changed' }),
    ];
    expect(unchangedWords(ops, 'main')).toBe('2 as in main: GET /orders, GET /health');
    expect(unchangedWords(ops, 'main', 1)).toBe('2 as in main: GET /orders and 1 more');
    expect(unchangedWords([operation({ change: 'new' })], 'main')).toBeNull();
  });

  it('goes to the agent with every change, what changed in it and why, or with those of one operation', () => {
    const all = contractForAgent(contract);
    expect(all.title).toBe('The contract against main: 1 breaking, 1 to check, 1 safe');
    expect(all.text.split('\n')).toEqual([
      'What this task changes in the contract of the API, against main, operation by operation:',
      '',
      'Breaks clients:',
      '- GET /orders/export: It now needs the query parameter month (query month.required: false → true)',
      '  A client written against the base may leave it out, and such a request no longer meets the contract.',
      '',
      'Worth a look:',
      '- type Order: total may now be null',
      '  A client written against the base keeps working unless it leans on this.',
      '',
      'Safe:',
      '- POST /orders/{id}/refund: It is new',
      '  Only more is offered: a client written against the base works as before.',
    ]);
    const one = contractForAgent(
      { against: 'main', changes: [contract.changes[0]!, { ...contract.changes[1]!, of: 'type Order' }] },
      'GET /orders/export',
    );
    expect(one.title).toBe('What the task changed in GET /orders/export');
    expect(one.text).toContain('- It now needs the query parameter month (query month.required: false → true)');
    expect(one.text).toContain('- type Order: total may now be null');
    expect(one.text).not.toContain('refund');
  });

  it('says when it was compared', () => {
    const at = new Date(2026, 11, 18, 14, 5).getTime();
    expect(sinceWords(at, at + 20_000)).toBe('just now');
    expect(sinceWords(at, at + 4 * 60_000)).toBe('4 min ago');
    expect(sinceWords(at, at + 3 * 3_600_000)).toBe('at 14:05');
  });
});

describe('the speed of a request, and the same request at the base', () => {
  it('says the middle time and the 95th percentile the core reckoned', () => {
    expect(timingWords({ count: 10, min: 9.1, p50: 12, p95: 29.4, max: 31 })).toBe('p50 12 ms · p95 29 ms over 10');
  });

  it('says what the base took for the same request, and how the two stand', () => {
    const task = answer({
      took: 840,
      runs: [830, 840, 850],
      timing: { count: 3, min: 830, p50: 840, p95: 849, max: 850 },
    });
    const base = answer({
      took: 31_200,
      runs: [31_000, 31_200, 31_900],
      timing: { count: 3, min: 31_000, p50: 31_200, p95: 31_830, max: 31_900 },
    });
    const said = atBaseWords(base, task);
    expect(said.was).toBe('was 31.2 s on the base (p50 of 3)');
    expect(said.change).toEqual({ way: 'faster', words: '37.1× faster', doubt: null });
    // Sent once, one time stands for each, and too few to be sure.
    const once = atBaseWords(answer({ took: 40 }), answer({ took: 12 }));
    expect(once.was).toBe('was 40 ms on the base');
    expect(once.change?.doubt).toBe('few');
  });

  it('reads what the service says of its own time in Server-Timing, and nothing more', () => {
    const found = serverTiming([
      ['content-type', 'application/json'],
      ['server-timing', 'db;dur=12.5;desc="Database, the orders", app;dur=3'],
      ['Server-Timing', 'cache;desc=hit, bad name;dur=4, total;dur=nope'],
    ]);
    expect(found).toEqual([
      { name: 'db', ms: 12.5, about: 'Database, the orders' },
      { name: 'app', ms: 3, about: '' },
      { name: 'cache', ms: null, about: 'hit' },
      { name: 'total', ms: null, about: '' },
    ]);
    expect(serverTimingWords(found)).toBe(
      'Database, the orders 13 ms, app 3.0 ms, hit no time given, total no time given',
    );
    expect(serverTiming([['x-took', '12']])).toEqual([]);
  });
});

describe('a run of a set in short', () => {
  it('counts what was answered, names the slowest by its 95th percentile, and how the times and answers stand', () => {
    const went = run({
      rows: [
        row({ task: side([6, 7, 8], { timing: { count: 3, min: 6, p50: 7, p95: 7.9, max: 8 } }) }),
        row({
          path: '/orders/1042',
          task: side([40, 41, 42], { timing: { count: 3, min: 40, p50: 41, p95: 41.9, max: 42 } }),
          answers: 'differs',
          differences: [{ path: 'total', base: '149.9', task: '"149.90"' }],
        }),
        row({
          path: '/orders/7/refund',
          method: 'POST',
          task: side([5, 5, 5], { status: 201, statuses: [201] }),
          base: side([4, 4, 4], { status: 404, statuses: [404] }),
          answers: 'differs',
        }),
      ],
    });
    expect(runSummary(went)).toEqual({
      answered: { ok: 3, of: 3, words: '2xx in every round' },
      slowest: { ms: 41.9, name: 'GET /orders/1042', label: 'Slowest p95' },
      against: { head: '1 faster', rest: '2 slower · 1 with another status' },
      answers: { head: '2 differ', rest: 'total in GET /orders/1042', tone: 'failed' },
    });
    const refused = run({
      against: null,
      rounds: 1,
      rows: [
        row({ task: side([3], { status: 500, statuses: [500] }) }),
        row({ task: side([], { problem: 'No answer' }) }),
      ],
    });
    const short = runSummary(refused);
    expect(short.answered).toEqual({ ok: 0, of: 2, words: '1 answered 4xx, 5xx or errors, 1 not answered' });
    expect(short.slowest).toEqual({ ms: 3, name: 'GET /orders', label: 'Slowest' });
    expect([short.against, short.answers]).toEqual([null, null]);
    expect(runSummary(run()).answers).toEqual({ head: 'all the same', rest: '1 of 1', tone: 'good' });
  });

  it('leaves out a field by its place in any item of a list, and nothing that is no field', () => {
    expect(leaveOutPath({ path: 'items[3].total' })).toBe('items[].total');
    expect(leaveOutPath({ path: 'rows[0].sum' })).toBe('rows[].sum');
    expect(leaveOutPath({ path: 'status' })).toBeNull();
    expect(leaveOutPath({ path: 'line 4' })).toBeNull();
    expect(leaveOutPath({ path: '' })).toBeNull();
  });

  it('knows the set a check of "Done when" is a budget over', () => {
    expect(budgetSet('requests "Orders smoke": answers as the base, at most 10 % slower than the base')).toBe(
      'Orders smoke',
    );
    expect(budgetSet('npm test')).toBeNull();
  });
});
