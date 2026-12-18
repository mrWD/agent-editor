/**
 * The API view of the Preview: what the core says about a task's service, and
 * the words and addresses made of it. Nothing here asks the core for anything.
 */

/** One thing an operation takes beside its body. */
export type ApiParameter = {
  name: string;
  in: 'path' | 'query' | 'header' | 'cookie';
  required: boolean;
  kind: string;
  example: string;
  about: string;
};

export type ApiOperation = {
  /** The method and the path, such as `GET /users/{id}`. */
  id: string;
  method: string;
  path: string;
  summary: string;
  tags: string[];
  deprecated: boolean;
  parameters: ApiParameter[];
  body: { kind: string; required: boolean; example: string } | null;
  responses: string[];
  /** Against the base, when the two were compared. */
  change: 'new' | 'changed' | null;
  /**
   * For an operation of GraphQL: what kind it is. Its `id` is the kind and the field, such as
   * `query orders`; its method and its path are those of every other operation of the service.
   */
  graphql?: 'query' | 'mutation';
  /**
   * For a method of gRPC: how it takes and gives its messages. `server` gives a stream, `client`
   * takes one, `both` does both. Its `id` is the name gRPC calls it by, `shop.Orders/ListOrders`,
   * and its body is the message it takes, written as JSON.
   */
  grpc?: 'unary' | 'server' | 'client' | 'both';
};

export type ContractChange = {
  operation: string;
  level: 'breaking' | 'careful' | 'safe';
  text: string;
  /**
   * What changed, field by field, the base before the task: `query month.required: false → true`,
   * `200 · total: number → string`. Absent where the sentence says it all, and for GraphQL and gRPC.
   */
  delta?: string;
  /** Why it matters to a client written against the base. Absent where the core wrote none. */
  why?: string;
};

export type ApiState = {
  /** Where requests go. `null` when no service is known. */
  address: string | null;
  /**
   * `graphql` is a running service that was asked for its schema, at the path `where`. `grpc` is
   * one that was asked what it offers by the reflection of gRPC: `where` is the name of the protocol it answered to.
   */
  source: { kind: 'file' | 'service' | 'graphql' | 'grpc'; where: string } | null;
  title: string;
  version: string;
  /** What stands before every path of the description. */
  prefix: string;
  operations: ApiOperation[];
  note: string | null;
  /**
   * `touches` is for GraphQL, where a change of a type is said once, under the type: by
   * operation, the types that changed among what it takes and gives.
   */
  contract: { against: string; changes: ContractChange[]; touches?: Record<string, string[]> } | null;
  contractNote: string | null;
  /** Whether the base is described by what a command of the project printed in a copy of the base. */
  describedBase?: boolean;
  /** Whether the base can be described that way: the service describes itself in its code alone. */
  canDescribe?: boolean;
  settings: {
    address: string;
    spec: string;
    base: string;
    headers: [string, string][];
    /** The command of the project that prints the description of the API, or "". */
    describe?: string;
    /** The one its framework has, when it has one. */
    describeFound?: string | null;
  };
  /** The requests kept together for the project. */
  sets: ApiSet[];
  /** The service that runs the base, when it runs on this computer: what a set can be compared with. */
  compareWith: string | null;
  /** Where a service of this task sends its traces. `null` when the core takes none. */
  tracesTo: string | null;
  /** Where the sampler in a Python service of this task posts what it sees. */
  profileTo?: string | null;
  /** The folder of the sampler: what a service started by hand has first on its `PYTHONPATH` to be profiled. */
  samplerFolder?: string;
  /** The port containers reach the editor at, where it has a door of its own for them. */
  door?: number | null;
};

/** How the command that prints the description of the base stands. */
export type DescribeRun = {
  running: boolean;
  exit: number | null;
  /** What it complained about: what it printed went to the core. */
  output: string | null;
  /** Why what it printed is no description, when it is none. */
  problem?: string | null;
};

/** What is said beside "Describe the base", before and after it was pressed. */
export function describeWords(api: Pick<ApiState, 'settings' | 'describedBase'>, run: DescribeRun | null): string {
  if (run?.running) return 'The command is running in a copy of the base.';
  if (run && run.exit !== null && run.problem) return run.problem;
  if (api.describedBase) {
    return 'The base is described by what a command of the project printed in a copy of the base. Press again after the base has moved.';
  }
  const command = api.settings.describe || api.settings.describeFound;
  return command
    ? `It runs ${command} in a copy of the project as it was where this branch left its base, and reads what it prints. No service is started.`
    : 'Name the command of the project that prints the description of its API, under Set up: it is run in a copy of the base, and no service is started.';
}

export type ApiAnswer = {
  status: number;
  reason: string;
  headers: [string, string][];
  body: string;
  kind: 'json' | 'text' | 'binary';
  size: number;
  cut: boolean;
  took: number;
  /** The time of each sending, in milliseconds, when the request was sent more than once. */
  runs?: number[] | null;
  /** Every status that came, when the request was sent more than once. */
  statuses?: number[] | null;
  /** The middle time and the 95th percentile of `runs`, when the request was sent more than once. */
  timing?: ApiTiming | null;
  /** The trace the request named: what the service did for it is asked for by this. */
  trace?: string | null;
  /** What an answer of GraphQL says went wrong, in its body. `null` when it says nothing did. */
  errors?: string[] | null;
  /**
   * What an answer of gRPC says of itself. `status` and `reason` are then the status of gRPC, 5
   * and `NOT_FOUND`, and `body` is the message that came back written as JSON: for a method that
   * gives a stream, its messages as a list.
   */
  grpc?: {
    /** The status by its name. `null` for a stream that was left before its end: it has none. */
    code: string | null;
    /** What the service said of a status that is not `OK`. */
    message: string;
    stream: boolean;
    messages: number;
    /** Why a stream was left: it had more messages than are shown, more bytes, or went on for longer than `listened` seconds. */
    cut: 'count' | 'size' | 'time' | null;
    listened: number;
  } | null;
  /** When the request went out and when its answer was read, in microseconds since 1970: of many sendings, the first and the last. */
  at?: { from: number; to: number } | null;
  sent: { method: string; url: string };
};

/**
 * One query as the service sent it, however many times for one request. `text` is cut where a
 * table would no longer show it; `whole` is then all of it, which is what a plan is asked for.
 */
export type ApiQuery = {
  text: string;
  whole?: string;
  times: number;
  took: number;
  rows: number | null;
  /** The most times it went with one and the same values, when the service marks the values of its queries. */
  same?: number;
};

/** "13", or "13, 4 with the same values" for a query that was sent again with values it had been sent with. */
export function timesWords(query: Pick<ApiQuery, 'times' | 'same'>): string {
  if (!query.same || query.same < 2) return String(query.times);
  return query.same === query.times
    ? `${query.times}, all with the same values`
    : `${query.times}, ${query.same} with the same values`;
}

/** One address of another service the service called, with the status it was answered. */
export type ApiCall = { method: string; url: string; status: number | null; times: number; took: number };

/** Something the numbers of a request show, said by rule. */
export type ApiFinding = { kind: string; text: string };

/** Where the time of one request went, as the service itself measured it. Times in milliseconds. */
export type ApiBreakdown = {
  name: string;
  total: number;
  /** The time some query was going, and how many were sent. */
  sql: number;
  queries: number;
  /** The time some call to another service was going, and how many were made. */
  calls: number;
  called: number;
  /** What is left: the service's own code. */
  own: number;
  byQuery: ApiQuery[];
  moreQueries: number;
  byCall: ApiCall[];
  moreCalls: number;
  findings: ApiFinding[];
};

/** What the core says when asked for the trace of a request. */
export type ApiTrace = {
  breakdown: ApiBreakdown | null;
  /** The service of the task has sent traces lately, of this request or of another. */
  heard: boolean;
  tracesTo: string | null;
  /** The port containers reach the editor at, where it has a door of its own for them. */
  door?: number | null;
};

/** One request of a set, as it is sent. */
export type ApiRequest = { method: string; path: string; headers: [string, string][]; body: string };

/** Requests kept together under a name, and the fields of their answers that are left out of a comparison. */
export type ApiSet = { name: string; requests: ApiRequest[]; ignore: string[] };

/**
 * The times of a request sent many times, as the core reckons them: the middle one (p50) and the
 * one only one sending in twenty is slower than (p95), between the two closest times. In milliseconds.
 */
export type ApiTiming = { count: number; min: number; p50: number; p95: number; max: number };

/** What one service said to one request of a set, over the rounds. */
export type ApiSide = {
  status: number | null;
  statuses: number[];
  /** The time of each counted round, in milliseconds. */
  times: number[];
  /** The middle time and the 95th percentile of those times. `null` when none was counted. */
  timing?: ApiTiming | null;
  size: number;
  problem: string | null;
  /** What the service said it did for the request of the last round, when it sends traces. Times in milliseconds. */
  split?: { total: number; sql: number; queries: number; calls: number; called: number; own: number } | null;
};

/** One place where the answer of the task parts from the answer of the base. */
export type ApiDifference = { path: string; base: string | null; task: string | null };

export type ApiRunRow = {
  method: string;
  path: string;
  /** What a request of GraphQL asks, such as `query orders`. */
  name?: string;
  /** What the task's answer to a request of GraphQL says went wrong, in its body. */
  errors?: string[];
  task: ApiSide;
  base: ApiSide | null;
  /** How the two answers compare. `null` when the set went to the task alone. */
  answers: 'same' | 'unsteady' | 'differs' | 'unknown' | null;
  differences?: ApiDifference[];
  /** How many more differences there are than are listed. */
  more?: number;
  /** The fields that differ and change from call to call in one service alone. */
  unsteady?: string[];
  /** How many differences were in fields named to be left out. */
  ignored?: number;
  note?: string | null;
};

/** A set of requests as it went: in rounds, to the task alone or to the base as well. */
export type ApiRun = {
  name: string;
  address: string;
  against: string | null;
  /** The rounds that were counted, and how many were asked for. */
  rounds: number;
  asked: number;
  warmed: boolean;
  stopped: boolean;
  broke: string | null;
  /** The requests left out because they change data. */
  skipped: string[];
  ignore: string[];
  took: number;
  rows: ApiRunRow[];
  /**
   * For a set recorded off a screen and sent as the screen sends it: how many requests at once,
   * how long the whole screen took in each round at each service, and what the requests take
   * one after another at the task. Times in milliseconds.
   */
  screen?: {
    together: number;
    task: number[];
    base: number[] | null;
    alone: number | null;
    /**
     * What more workers would do for the screen, when the service said where the time of each
     * request went: the time in its own code in all, the slowest request, and the least the
     * screen takes with each number of workers. Times in milliseconds.
     */
    byWorkers?: { own: number; longest: number; workers: { workers: number; about: number }[] } | null;
  } | null;
};

/** What the user typed for one operation, kept while they look at another. */
export type ApiDraft = {
  /** By where it goes and its name, such as `query:page`. */
  values: Record<string, string>;
  /** Headers of this request alone, a line each. */
  headers: string;
  body: string;
  /** For an operation of GraphQL, in place of the body: the document, and its variables as JSON. */
  document?: string;
  variables?: string;
};

/** The request that is not in the description: any method and any path. */
export const ANY = 'any';

export const valueKey = (parameter: Pick<ApiParameter, 'in' | 'name'>) => `${parameter.in}:${parameter.name}`;

/** A draft to start an operation from: the examples of its description. */
export function draftOf(operation: ApiOperation): ApiDraft {
  const values: Record<string, string> = {};
  for (const parameter of operation.parameters) {
    // An optional filter starts empty: its example would narrow the answer unasked.
    if (parameter.required && parameter.example) values[valueKey(parameter)] = parameter.example;
  }
  if (operation.graphql) return { values, headers: '', body: '', ...graphqlStart(operation.body?.example ?? '') };
  return { values, headers: '', body: operation.body?.example ?? '' };
}

// ----- a request of GraphQL -----

/** The document and the variables an operation of GraphQL starts from, out of the body the core made for it. */
function graphqlStart(example: string): { document: string; variables: string } {
  try {
    const made = JSON.parse(example) as { query?: unknown; variables?: unknown };
    const given = made.variables && typeof made.variables === 'object' ? made.variables : {};
    return {
      document: typeof made.query === 'string' ? made.query : '',
      variables: Object.keys(given).length > 0 ? JSON.stringify(given, null, 2) : '',
    };
  } catch {
    return { document: '', variables: '' };
  }
}

/** What stands before the next thing of a document: spaces, commas and comments. */
const skipped = (text: string) => text.replace(/^(?:[\s,\uFEFF]+|#[^\n]*)+/, '');

/** What follows the brackets a text starts with. A bracket inside a text in quotes is not one. */
function pastBrackets(text: string): string | null {
  let [depth, quoted, escaped] = [0, false, false];
  for (let at = 0; at < text.length; at++) {
    const sign = text[at];
    if (escaped) escaped = false;
    else if (sign === '\\' && quoted) escaped = true;
    else if (sign === '"') quoted = !quoted;
    else if (sign === '(' && !quoted) depth++;
    else if (sign === ')' && !quoted) {
      if (depth === 0) return null;
      if (--depth === 0) return text.slice(at + 1);
    }
  }
  return null;
}

const NAME = /^[_A-Za-z][_0-9A-Za-z]*/;

/**
 * What a document asks: `query`, `mutation` or `subscription`, and the first field it asks for.
 * `null` for a text that is not a document. The core reads a document the same way.
 */
export function graphqlAsks(document: string): { kind: string; field: string } | null {
  let rest = skipped(document);
  let kind = 'query';
  if (!rest.startsWith('{')) {
    const said = NAME.exec(rest)?.[0];
    if (said !== 'query' && said !== 'mutation' && said !== 'subscription') return null;
    kind = said;
    rest = skipped(rest.slice(said.length));
    // The name of the operation, its variables and its directives: none of them is the field.
    rest = skipped(rest.slice(NAME.exec(rest)?.[0].length ?? 0));
    if (rest.startsWith('(')) {
      const after = pastBrackets(rest);
      if (after === null) return null;
      rest = skipped(after);
    }
    while (rest.startsWith('@')) {
      const directive = NAME.exec(rest.slice(1))?.[0];
      if (!directive) return null;
      rest = skipped(rest.slice(1 + directive.length));
      if (rest.startsWith('(')) {
        const after = pastBrackets(rest);
        if (after === null) return null;
        rest = skipped(after);
      }
    }
  }
  if (!rest.startsWith('{')) return null;
  rest = skipped(rest.slice(1));
  const first = NAME.exec(rest)?.[0];
  if (!first) return null;
  // `mine: orders` asks for `orders` and calls it `mine`.
  const after = skipped(rest.slice(first.length));
  if (!after.startsWith(':')) return { kind, field: first };
  const field = NAME.exec(skipped(after.slice(1)))?.[0];
  return field ? { kind, field } : null;
}

/**
 * What a request asks, when its body is the body of a request of GraphQL: `{"query": "…"}` with a
 * document in it. `null` for any other request.
 */
export function graphqlOf(request: Pick<ApiRequest, 'method' | 'body'>): { kind: string; field: string } | null {
  if (request.method.toUpperCase() !== 'POST' || !request.body.trimStart().startsWith('{')) return null;
  try {
    const sent = JSON.parse(request.body) as { query?: unknown };
    return typeof sent.query === 'string' ? graphqlAsks(sent.query) : null;
  } catch {
    return null;
  }
}

/**
 * The request a draft of GraphQL makes: the document, the variables, and the two as the body
 * they go in. `problem` says why it cannot be sent as it is.
 */
export function graphqlRequest(draft: Pick<ApiDraft, 'document' | 'variables'>): {
  query: string;
  variables: Record<string, unknown>;
  body: string;
  problem: string | null;
} {
  const query = draft.document ?? '';
  const typed = (draft.variables ?? '').trim();
  const refused = (problem: string) => ({ query, variables: {}, body: '', problem });
  if (query.trim() === '') return refused('Write the document: a query or a mutation');
  let variables: Record<string, unknown> = {};
  if (typed !== '') {
    let read: unknown;
    try {
      read = JSON.parse(typed);
    } catch (error) {
      return refused(`The variables are not JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (read === null || typeof read !== 'object' || Array.isArray(read))
      return refused('The variables are an object of JSON, such as {"id": 7}');
    variables = read as Record<string, unknown>;
  }
  const whole = Object.keys(variables).length > 0 ? { query, variables } : { query };
  return { query, variables, body: JSON.stringify(whole), problem: null };
}

/**
 * How something that is asked of the API is shown in a list: a word in a tag and a name beside
 * it. A request of GraphQL is shown by what it asks, `query` and `orders`: its method and its
 * path are those of every other. `tone` is the method the tag is coloured as.
 */
export type ApiShown = { tag: string; tone: string; name: string };

const asGraphql = (kind: string, field: string): ApiShown => ({
  tag: kind,
  tone: kind === 'query' ? 'GET' : 'POST',
  name: field,
});

export function operationShown(operation: Pick<ApiOperation, 'id' | 'method' | 'path' | 'graphql' | 'grpc'>): ApiShown {
  if (operation.graphql) return asGraphql(operation.graphql, operation.id.slice(operation.graphql.length + 1));
  // A method of gRPC goes by its name. One that cannot be sent from here has no colour.
  if (operation.grpc)
    return {
      tag: operation.grpc === 'unary' ? 'unary' : 'stream',
      tone: grpcRefusal(operation) ? '' : 'POST',
      name: operation.id,
    };
  return { tag: operation.method, tone: operation.method, name: operation.path };
}

/** What an operation is called in a sentence: "GET /orders/7", "query orders", or the name of a method of gRPC alone. */
export const operationName = (operation: Pick<ApiOperation, 'id' | 'method' | 'path' | 'graphql' | 'grpc'>) =>
  operation.grpc ? operation.id : shownName(operationShown(operation));

// ----- a request of gRPC -----

/** Why a method of gRPC cannot be sent from here, or `null`: one that takes a stream cannot yet. */
export function grpcRefusal(operation: Pick<ApiOperation, 'grpc'>): string | null {
  return operation.grpc === 'client' || operation.grpc === 'both'
    ? 'This method takes a stream of messages, and a stream cannot be sent from here yet'
    : null;
}

/** The statuses of gRPC by their numbers, as its specification names them. */
export const GRPC_CODES = [
  'OK',
  'CANCELLED',
  'UNKNOWN',
  'INVALID_ARGUMENT',
  'DEADLINE_EXCEEDED',
  'NOT_FOUND',
  'ALREADY_EXISTS',
  'PERMISSION_DENIED',
  'RESOURCE_EXHAUSTED',
  'FAILED_PRECONDITION',
  'ABORTED',
  'OUT_OF_RANGE',
  'UNIMPLEMENTED',
  'INTERNAL',
  'UNAVAILABLE',
  'DATA_LOSS',
  'UNAUTHENTICATED',
];

/** The statuses of gRPC that say the service failed, and not that the request was wrong. */
const GRPC_FAILED = ['UNKNOWN', 'DEADLINE_EXCEEDED', 'UNIMPLEMENTED', 'INTERNAL', 'UNAVAILABLE', 'DATA_LOSS'];

/**
 * The status of an answer as it is said: "200 OK", and for an answer of gRPC the name of its
 * status alone, "NOT_FOUND". A stream that was left before its end has none.
 */
export function statusWords(answer: Pick<ApiAnswer, 'status' | 'reason' | 'grpc'>): string {
  if (answer.grpc) return answer.grpc.code ?? 'no status';
  return `${answer.status}${answer.reason ? ` ${answer.reason}` : ''}`;
}

/** Every status that came to a request sent many times: by number, and for gRPC by name. */
export function statusesWords(answer: Pick<ApiAnswer, 'statuses' | 'grpc'>, between = ', '): string {
  const all = answer.statuses ?? [];
  return all.map((status) => (answer.grpc ? (GRPC_CODES[status] ?? String(status)) : String(status))).join(between);
}

/** What the service said of an answer of gRPC that failed, in a sentence. `null` for one that did not fail. */
export function grpcFailure(answer: Pick<ApiAnswer, 'grpc'>): string | null {
  const said = answer.grpc;
  if (!said || said.code === null || said.code === 'OK') return null;
  return said.message.trim() === ''
    ? `The service answered ${said.code} and said nothing more.`
    : `The service answered ${said.code} and said: ${said.message.trim()}`;
}

/**
 * How much of a stream of gRPC is shown: "3 messages", or the first of them with why no more
 * are shown. `null` for an answer that is no stream.
 */
export function streamWords(answer: Pick<ApiAnswer, 'grpc'>): string | null {
  const said = answer.grpc;
  if (!said?.stream) return null;
  const count = said.messages === 1 ? '1 message' : `${said.messages} messages`;
  if (said.cut === 'time') return `${count} in ${said.listened} seconds; the stream was still going`;
  if (said.cut) return `the first ${count}; the stream had more`;
  return count;
}

export function requestShown(request: Pick<ApiRequest, 'method' | 'path' | 'body'>): ApiShown {
  const asked = graphqlOf(request);
  return asked ? asGraphql(asked.kind, asked.field) : { tag: request.method, tone: request.method, name: request.path };
}

/** The same for a row of a run: the core has said what a request of GraphQL asks. */
export function rowShown(row: Pick<ApiRunRow, 'method' | 'path' | 'name'>): ApiShown {
  const [kind, field] = (row.name ?? '').split(' ');
  return kind && field ? asGraphql(kind, field) : { tag: row.method, tone: row.method, name: row.path };
}

/** "GET /orders/7", or "query orders": what a request is called in a sentence. */
export const shownName = (shown: ApiShown) => `${shown.tag} ${shown.name}`;

/** "1 error" or "3 errors": what an answer of GraphQL says of itself, beside its status. */
export const errorsWords = (errors: string[]) => (errors.length === 1 ? '1 error' : `${errors.length} errors`);

/**
 * How an answer stands. One of GraphQL that says in its body that it failed did not work,
 * whatever its status: such a service answers 200 to a request it refused.
 */
export function answerTone(answer: Pick<ApiAnswer, 'status' | 'errors' | 'grpc'>): ReturnType<typeof statusTone> {
  // The statuses of gRPC are not those of HTTP: 5 is NOT_FOUND there. A stream that was left neither worked nor failed.
  if (answer.grpc) {
    const code = answer.grpc.code;
    if (code === null) return 'moved';
    return code === 'OK' ? 'good' : GRPC_FAILED.includes(code) ? 'failed' : 'refused';
  }
  const tone = statusTone(answer.status);
  return (answer.errors ?? []).length > 0 && tone === 'good' ? 'refused' : tone;
}

/** A piece of a path, with everything that would mean something else written out. */
const piece = (text: string) =>
  encodeURIComponent(text).replace(/[!'()*]/g, (sign) => `%${sign.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * The path a request for an operation goes to: the blanks filled, the query added.
 * `missing` names the blanks of the path that have no value yet.
 */
export function requestPath(
  prefix: string,
  operation: ApiOperation,
  draft: ApiDraft,
): { path: string; missing: string[] } {
  const missing: string[] = [];
  const filled = operation.path.replace(/\{([^}]+)\}/g, (blank, name: string) => {
    const value = (draft.values[`path:${name}`] ?? '').trim();
    if (value === '') {
      missing.push(name);
      return blank;
    }
    return piece(value);
  });
  const query = operation.parameters
    .filter((parameter) => parameter.in === 'query')
    .map((parameter) => [parameter.name, (draft.values[valueKey(parameter)] ?? '').trim()] as const)
    .filter(([, value]) => value !== '')
    .map(([name, value]) => `${piece(name)}=${piece(value)}`)
    .join('&');
  return { path: `${prefix}${filled}${query ? `?${query}` : ''}`, missing };
}

/** The headers of a request for an operation: its header parameters, then the lines typed for it. */
export function requestHeaders(
  operation: ApiOperation | null,
  draft: ApiDraft,
): { headers: [string, string][]; problem: string | null } {
  const headers: [string, string][] = [];
  for (const parameter of operation?.parameters ?? []) {
    const value = (draft.values[valueKey(parameter)] ?? '').trim();
    if (parameter.in === 'header' && value !== '') headers.push([parameter.name, value]);
  }
  for (const line of draft.headers.split('\n')) {
    if (line.trim() === '') continue;
    const at = line.indexOf(':');
    if (at <= 0)
      return { headers: [], problem: `"${line.trim()}" is not a header. Write a name, a colon and a value.` };
    headers.push([line.slice(0, at).trim(), line.slice(at + 1).trim()]);
  }
  // A body is said to be what the description says it is, unless the user said otherwise.
  // Not for gRPC: the message is written as JSON here and goes as protobuf, and gRPC says so itself.
  const said = headers.some(([name]) => name.toLowerCase() === 'content-type');
  if (!said && draft.body.trim() !== '' && !operation?.grpc)
    headers.push(['Content-Type', operation?.body?.kind ?? guessKind(draft.body)]);
  return { headers, problem: null };
}

/** What a body typed by hand most likely is. */
export function guessKind(body: string): string {
  const start = body.trim()[0];
  return start === '{' || start === '[' || start === '"' ? 'application/json' : 'text/plain';
}

/** Why a body cannot be sent as it is, or `null`. Only JSON is checked: the rest is the service's to judge. */
export function bodyProblem(kind: string, body: string): string | null {
  if (!kind.includes('json') || body.trim() === '') return null;
  try {
    JSON.parse(body);
    return null;
  } catch (error) {
    return `The body is not JSON: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** "1.2 KB": a size a person reads. */
export function sizeWords(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** How long an endpoint takes where the app is deployed, as Sentry has it. */
export type ApiDeployed = {
  /** The project of Sentry the editor's project is joined to. Null when it is joined to none. */
  slug: string | null;
  /** The time looked back over, as Sentry writes it: "14d". */
  period?: string;
  /** The transaction that was found for the endpoint. Null when Sentry has none of that path. */
  name?: string | null;
  /** How many transactions of the project were looked through, when none was found. */
  seen?: number;
  /** The busiest environments first. Times in milliseconds. */
  environments?: { environment: string; p50: number; p95: number; count: number }[];
};

/** "14d" as words: "the last 14 days". */
function periodWords(period: string | undefined): string {
  const found = /^(\d+)([dhw])$/.exec(period ?? '');
  if (!found) return 'lately';
  const unit = { d: 'day', h: 'hour', w: 'week' }[found[2] as 'd' | 'h' | 'w'];
  return `the last ${found[1]} ${unit}${found[1] === '1' ? '' : 's'}`;
}

/**
 * What Sentry says of an endpoint, in a line under the time measured here: the middle time and
 * the 95th percentile of each environment, and how the busiest stands against `local`, the time
 * of this computer in milliseconds. Null for a project that is joined to no project of Sentry.
 */
export function deployedWords(found: ApiDeployed, local: number | null): string | null {
  if (!found.slug) return null;
  const over = periodWords(found.period);
  const rows = found.environments ?? [];
  if (!found.name || rows.length === 0)
    return `Sentry has no transaction of this path in ${found.slug} over ${over}, among the ${found.seen ?? 0} it has most of.`;
  const each = rows.map(
    (row) =>
      `${row.environment || 'no environment'} median ${msWords(row.p50)}, 95th percentile ${msWords(row.p95)} over ${row.count.toLocaleString('en-US')} ${row.count === 1 ? 'request' : 'requests'}`,
  );
  let words = `Where it is deployed, by Sentry over ${over}: ${each.join(' · ')}.`;
  // A time of this computer that is far from the deployed one says little about what people wait for.
  const busiest = rows[0]!;
  if (local !== null && local > 0 && busiest.p50 >= local * 1.5) {
    const times = busiest.p50 / local;
    const place = busiest.environment || 'there';
    words += ` The middle time in ${place} is ${times >= 10 ? Math.round(times) : times.toFixed(1)}× the time here.`;
  }
  return words;
}

/** "12 ms" or "1.4 s". */
export function tookWords(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/** How a status stands: it worked, it was sent elsewhere, the request was wrong, the service failed. */
export function statusTone(status: number): 'good' | 'moved' | 'refused' | 'failed' {
  if (status >= 500) return 'failed';
  if (status >= 400) return 'refused';
  if (status >= 300) return 'moved';
  return 'good';
}

/** The body of an answer the way it is easiest to read: JSON laid out, the rest as it came. */
export function shownBody(answer: Pick<ApiAnswer, 'kind' | 'body'>): string {
  if (answer.kind !== 'json') return answer.body;
  try {
    return JSON.stringify(JSON.parse(answer.body), null, 2);
  } catch {
    return answer.body;
  }
}

/**
 * The operations that match what was typed into the filter: every word is in the method, the path,
 * the summary or a tag, or in the kind and the field of an operation of GraphQL, or in the name
 * of a method of gRPC.
 */
export function matching(operations: ApiOperation[], filter: string): ApiOperation[] {
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return operations;
  return operations.filter((operation) => {
    const named = operation.graphql || operation.grpc ? operation.id : `${operation.method} ${operation.path}`;
    const text = `${named} ${operation.summary} ${operation.tags.join(' ')}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** "2 breaking, 1 to check, 3 safe": the changes of a contract, counted by weight. */
export function contractWords(changes: ContractChange[]): string {
  if (changes.length === 0) return 'No change in the contract';
  const count = (level: ContractChange['level']) => changes.filter((change) => change.level === level).length;
  const parts = [
    [count('breaking'), 'breaking'],
    [count('careful'), 'to check'],
    [count('safe'), 'safe'],
  ] as const;
  return parts
    .filter(([n]) => n > 0)
    .map(([n, word]) => `${n} ${word}`)
    .join(', ');
}

export const levelWord: Record<ContractChange['level'], string> = {
  breaking: 'Breaks clients',
  careful: 'Worth a look',
  safe: 'Safe',
};

/** What each weight means to a client, for a change the core wrote no reason of its own for. */
const levelWhy: Record<ContractChange['level'], string> = {
  breaking: 'A client written against the base may stop working here.',
  careful: 'A client written against the base keeps working unless it leans on this.',
  safe: 'Only more is offered: a client written against the base works as before.',
};

/** Why a change matters, in a sentence: the core's own, else what its weight means. */
export const whyOf = (change: ContractChange) => change.why ?? levelWhy[change.level];

/** "Breaks clients 1 · Worth a look 2 · Safe 1": how many changes there are of each weight, the heaviest first. */
export function levelCounts(changes: ContractChange[]): { level: ContractChange['level']; count: number }[] {
  return (['breaking', 'careful', 'safe'] as const)
    .map((level) => ({ level, count: changes.filter((change) => change.level === level).length }))
    .filter((one) => one.count > 0);
}

/**
 * "2 as in main: GET /health, GET /orders/{id}": the operations the task left as they were. `null`
 * when it touched them all. At most `most` are named; the rest are counted.
 */
export function unchangedWords(
  operations: Pick<ApiOperation, 'id' | 'change'>[],
  against: string,
  most = 8,
): string | null {
  const left = operations.filter((operation) => operation.change === null).map((operation) => operation.id);
  if (left.length === 0) return null;
  const named = left.slice(0, most).join(', ');
  const more = left.length > most ? ` and ${left.length - most} more` : '';
  return `${left.length} as in ${against}: ${named}${more}`;
}

/**
 * What the task changes in the contract as text for the agent: every change with what changed
 * field by field and why it matters. With `only`, the changes given are those of that one operation.
 */
export function contractForAgent(
  contract: { against: string; changes: (ContractChange & { of?: string })[] },
  only: string | null = null,
): { title: string; text: string } {
  const changes = contract.changes;
  const lines = [
    only
      ? `What this task changes in ${only}, against ${contract.against}, from the two descriptions of the API:`
      : `What this task changes in the contract of the API, against ${contract.against}, operation by operation:`,
  ];
  for (const level of ['breaking', 'careful', 'safe'] as const) {
    const these = changes.filter((change) => change.level === level);
    if (these.length === 0) continue;
    lines.push('', `${levelWord[level]}:`);
    for (const change of these) {
      const text = change.text.replaceAll('`', '');
      // Of one operation, a change of a type it takes or gives is said under the type.
      const under = only ? (change.of ? `${change.of}: ` : '') : `${change.operation}: `;
      lines.push(`- ${under}${text}${change.delta ? ` (${change.delta})` : ''}`);
      lines.push(`  ${whyOf(change)}`);
    }
  }
  const title = only
    ? `What the task changed in ${only}`
    : `The contract against ${contract.against}: ${contractWords(changes)}`;
  return { title, text: lines.join('\n') };
}

/** "just now", "4 min ago", "at 14:05": when the contract was last compared, `now` being the time it is. */
export function sinceWords(when: number, now: number): string {
  const minutes = Math.floor((now - when) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const at = new Date(when);
  return `at ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
}

/** ", the last of 10 sendings (median 12 ms, 9.1–31 ms over 10)": said of an answer to a request that was sent many times. */
function sentMany(answer: Pick<ApiAnswer, 'runs' | 'statuses' | 'grpc'>): string {
  const runs = answer.runs ?? [];
  if (runs.length < 2) return '';
  const statuses = (answer.statuses ?? []).length > 1 ? `; the statuses were ${statusesWords(answer, ' and ')}` : '';
  return `, the last of ${runs.length} sendings (${runsWords(runs)}${statuses})`;
}

/** How much of an answer is put before the agent. More than this is cut and said to be cut. */
const MOST_FOR_AGENT = 6000;

/**
 * A request and its answer as text for the agent. The values of the headers kept for the
 * project are left out: one of them is usually a key.
 */
export function answerForAgent(
  answer: ApiAnswer,
  sent: { headers: [string, string][]; body: string },
  kept: [string, string][],
  breakdown: ApiBreakdown | null = null,
  profile: ApiProfile | null = null,
  against: ProfileChange | null = null,
  /** What the request is called when its method and its path do not tell it: `query orders`. */
  called: string | null = null,
): { title: string; text: string } {
  const secret = new Set(kept.map(([name]) => name.toLowerCase()));
  const lines = [`${answer.sent.method} ${answer.sent.url}`];
  if (answer.grpc) lines.push('(gRPC: the message is written here as JSON and went as protobuf)');
  for (const [name] of kept) lines.push(`${name}: (kept for the project, not shown)`);
  for (const [name, value] of sent.headers) if (!secret.has(name.toLowerCase())) lines.push(`${name}: ${value}`);
  if (sent.body.trim() !== '') lines.push('', sent.body.trim());
  const body = answer.kind === 'binary' ? `(${sizeWords(answer.size)} that are not text)` : shownBody(answer);
  const failed = (answer.errors ?? []).length > 0;
  const cut = body.length > MOST_FOR_AGENT;
  // What gRPC says of the answer: why it failed, in the service's words, and how much of a stream this is.
  const said = grpcFailure(answer) ? (answer.grpc?.message.trim() ?? '') : '';
  const refused = said === '' ? '' : ` ("${said}")`;
  const stream = streamWords(answer);
  lines.push(
    '',
    `Answered ${statusWords(answer)}${refused}${failed ? `, with ${errorsWords(answer.errors!)} in the body,` : ''} in ${tookWords(answer.took)}${stream ? `, ${stream}` : ''}${sentMany(answer)}:`,
    cut ? `${body.slice(0, MOST_FOR_AGENT)}\n… (cut: the answer is ${sizeWords(answer.size)})` : body,
  );
  if (breakdown) lines.push('', ...breakdownForAgent(breakdown));
  if (profile) lines.push('', ...profileForAgent(profile));
  if (against) lines.push('', ...profileChangeForAgent(against));
  const where = answer.sent.url.replace(/^https?:\/\/[^/]+/, '');
  const name = called ?? `${answer.sent.method} ${where.split('?')[0]}`;
  const how = failed ? 'with errors' : answer.grpc ? statusWords(answer) : answer.status;
  return { title: `${name} answered ${how}`, text: lines.join('\n') };
}

// ----- a request sent many times, and a set of requests against the base -----

/** Whether sending a request may change what the service keeps. A reading can be sent any number of times. */
export const changesData = (method: string) => !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase());

/** The same of a whole request: a query of GraphQL is a reading though it goes by POST. */
export function requestChangesData(request: Pick<ApiRequest, 'method' | 'body'>): boolean {
  const asked = graphqlOf(request);
  return asked ? asked.kind !== 'query' : changesData(request.method);
}

/** The fastest, the middle and the slowest of some times. `null` when there are none. */
export function spread(times: number[]): { min: number; median: number; max: number } | null {
  if (times.length === 0) return null;
  const sorted = [...times].sort((a, b) => a - b);
  const half = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
  return { min: sorted[0], median, max: sorted[sorted.length - 1] };
}

/** "3.4 ms", "12 ms" or "1.4 s": a measured time. A service on this computer answers in a few milliseconds, so those keep a sign after the point. */
export function msWords(ms: number): string {
  if (ms >= 999.5) return `${(ms / 1000).toFixed(1)} s`;
  return ms >= 9.95 ? `${Math.round(ms)} ms` : `${ms.toFixed(1)} ms`;
}

/** "9.1–31 ms": from the fastest to the slowest. One word when they are the same. */
export function rangeWords(min: number, max: number): string {
  const [low, high] = [msWords(min), msWords(max)];
  if (low === high) return low;
  // The unit is said once when both have the same one.
  const [lowUnit, highUnit] = [low.split(' ')[1], high.split(' ')[1]];
  return lowUnit === highUnit ? `${low.split(' ')[0]}–${high}` : `${low}–${high}`;
}

/** "median 12 ms, 9.1–31 ms over 10": a request that was sent many times. */
export function runsWords(runs: number[]): string {
  const found = spread(runs);
  if (!found) return '';
  return `median ${msWords(found.median)}, ${rangeWords(found.min, found.max)} over ${runs.length}`;
}

/** "p50 12 ms · p95 29 ms over 10": a request sent many times, as the core reckons its times. */
export function timingWords(timing: ApiTiming): string {
  return `p50 ${msWords(timing.p50)} · p95 ${msWords(timing.p95)} over ${timing.count}`;
}

/** The middle time of an answer: of all its sendings when there were many, else the one time. */
export function middleOf(answer: Pick<ApiAnswer, 'took' | 'runs' | 'timing'>): number {
  if (answer.timing) return answer.timing.p50;
  const found = spread(answer.runs ?? []);
  return found ? found.median : answer.took;
}

/** The times of an answer, to set against another's: every sending, or the one. */
export const timesOf = (answer: Pick<ApiAnswer, 'took' | 'runs'>) =>
  (answer.runs ?? []).length > 0 ? answer.runs! : [answer.took];

/** How the same request answered at the base, beside the answer of the task: the time, and whether the two say the same. */
export type ApiAtBase = {
  answer: ApiAnswer;
  compared: ApiCompared | null;
  /** What the base was sent with, so the two are known to be of one request. */
  of: string;
};

/** Two answers to one request compared by the core, field by field. */
export type ApiCompared = {
  answers: 'same' | 'unsteady' | 'differs' | 'unknown';
  differences: ApiDifference[];
  more: number;
  ignored: number;
  note: string | null;
};

/**
 * "was 31.2 s on the base": the time of the same request at the base, beside the task's, and how
 * the two stand. Of many sendings, the middle ones; the word holds as `timeChange` says.
 */
export function atBaseWords(
  base: Pick<ApiAnswer, 'took' | 'runs' | 'timing'>,
  task: Pick<ApiAnswer, 'took' | 'runs' | 'timing'>,
): { was: string; change: TimeChange | null } {
  const many = (base.runs ?? []).length > 1;
  return {
    was: `was ${msWords(middleOf(base))} on the base${many ? ` (p50 of ${base.runs!.length})` : ''}`,
    change: timeChange(timesOf(base), timesOf(task)),
  };
}

// ----- what the service says of its own time, in the Server-Timing header -----

/** One measure a service gave in its Server-Timing header. Its time in milliseconds, when it gave one. */
export type ServerTime = { name: string; ms: number | null; about: string };

/**
 * The measures of the Server-Timing headers of an answer, as the service wrote them: a name, its
 * time (`dur`) and what it is (`desc`). Nothing is added and nothing is guessed: a measure with no
 * time is kept without one. Several headers are read one after another.
 */
export function serverTiming(headers: [string, string][]): ServerTime[] {
  const found: ServerTime[] = [];
  for (const [name, value] of headers) {
    if (name.toLowerCase() !== 'server-timing') continue;
    // Commas part the measures, except inside quotes.
    const parts: string[] = [];
    let [part, quoted] = ['', false];
    for (const sign of value) {
      if (sign === '"') quoted = !quoted;
      if (sign === ',' && !quoted) {
        parts.push(part);
        part = '';
      } else part += sign;
    }
    parts.push(part);
    for (const one of parts) {
      const [named, ...params] = one.split(';');
      const metric = named?.trim() ?? '';
      if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(metric)) continue;
      let [ms, about]: [number | null, string] = [null, ''];
      for (const param of params) {
        const at = param.indexOf('=');
        if (at < 0) continue;
        const key = param.slice(0, at).trim().toLowerCase();
        const said = param
          .slice(at + 1)
          .trim()
          .replace(/^"(.*)"$/, '$1');
        if (key === 'dur' && said !== '' && Number.isFinite(Number(said))) ms ??= Number(said);
        if (key === 'desc') about ||= said;
      }
      found.push({ name: metric, ms, about });
    }
  }
  return found;
}

/** "Database 12.5 ms, app 3.0 ms": the measures of Server-Timing, for those who do not see the bar. */
export function serverTimingWords(found: ServerTime[]): string {
  return found
    .map((one) => `${one.about || one.name} ${one.ms === null ? 'no time given' : msWords(one.ms)}`)
    .join(', ');
}

/** How the time of the task stands against the time of the base. */
export type TimeChange = {
  way: 'faster' | 'slower' | 'same';
  /** "38 % faster", "2.4× slower", "about the same". */
  words: string;
  /** Why the word may not hold: too few rounds, or times of the two that overlap. `null` when it holds. */
  doubt: 'few' | 'overlap' | null;
};

/**
 * The middle time of the task against the middle time of the base. Less than a tenth, or
 * less than half a millisecond, is not a change. The word holds when every time of the one
 * is beyond every time of the other, over three rounds or more.
 */
export function timeChange(base: number[], task: number[]): TimeChange | null {
  const [before, after] = [spread(base), spread(task)];
  if (!before || !after) return null;
  const by = after.median - before.median;
  const share = before.median > 0 ? by / before.median : 0;
  if (Math.abs(by) < 0.5 || Math.abs(share) < 0.1) return { way: 'same', words: 'about the same', doubt: null };
  const way = by < 0 ? 'faster' : 'slower';
  const times = by < 0 ? before.median / after.median : after.median / before.median;
  const words =
    Number.isFinite(times) && times >= 2
      ? `${times.toFixed(1)}× ${way}`
      : `${Math.round(Math.abs(share) * 100)} % ${way}`;
  const apart = by < 0 ? after.max < before.min : after.min > before.max;
  const doubt = Math.min(base.length, task.length) < 3 ? 'few' : apart ? null : 'overlap';
  return { way, words, doubt };
}

export const doubtWords: Record<NonNullable<TimeChange['doubt']>, string> = {
  few: 'too few rounds to be sure',
  overlap: 'the times of the two overlap',
};

/**
 * What stands for the answers of one request: the word, how sure a reader should feel, and
 * what the word leaves out.
 */
export function answersWord(row: Pick<ApiRunRow, 'answers'>): {
  words: string;
  tone: 'good' | 'moved' | 'failed' | null;
  but: string | null;
} {
  switch (row.answers) {
    case 'same':
      return { words: 'the same', tone: 'good', but: null };
    case 'unsteady':
      return { words: 'the same', tone: 'moved', but: 'but for what changes by itself' };
    case 'differs':
      return { words: 'differ', tone: 'failed', but: null };
    case 'unknown':
      return { words: 'not compared', tone: null, but: null };
    default:
      return { words: '', tone: null, but: null };
  }
}

/** One difference in words: "40 in the base, 41 in the task". */
export function differenceWords(one: ApiDifference): string {
  if (one.base === null) return `only in the task: ${one.task ?? ''}`;
  if (one.task === null) return `gone in the task; the base has ${one.base}`;
  return `${one.base} in the base, ${one.task} in the task`;
}

/** The place of a difference as it is shown: the answer as a whole has no path. */
export const differencePlace = (one: ApiDifference) => (one.path === '' ? 'the answer' : one.path);

/** "3 of 4 answers are the same, 1 differs": how the answers of a run compare. `null` for a run without a base. */
export function answersSummary(run: ApiRun): string | null {
  if (!run.against) return null;
  const count = (what: ApiRunRow['answers']) => run.rows.filter((row) => row.answers === what).length;
  const [unsteady, differ, unknown] = [count('unsteady'), count('differs'), count('unknown')];
  const same = count('same') + unsteady;
  const parts = [`${same} of ${run.rows.length} ${run.rows.length === 1 ? 'answer is' : 'answers are'} the same`];
  if (unsteady > 0) parts[0] += ` (${unsteady} but for what changes by itself)`;
  if (differ > 0) parts.push(`${differ} ${differ === 1 ? 'differs' : 'differ'}`);
  if (unknown > 0) parts.push(`${unknown} not compared`);
  return parts.join(', ');
}

/** "2 faster, 1 slower, 1 about the same": how the times of a run compare. `null` for a run without a base. */
export function timesSummary(run: ApiRun): string | null {
  if (!run.against) return null;
  const ways = run.rows.map((row) => (row.base ? timeChange(row.base.times, row.task.times)?.way : undefined));
  const count = (way: TimeChange['way']) => ways.filter((one) => one === way).length;
  const parts = [
    [count('faster'), 'faster'],
    [count('slower'), 'slower'],
    [count('same'), 'about the same'],
  ] as const;
  const said = parts.filter(([n]) => n > 0).map(([n, word]) => `${n} ${word}`);
  return said.length > 0 ? said.join(', ') : null;
}

/**
 * A run of a set in four numbers, as the tiles over its table show it: how many requests the task
 * answered without a failure, the slowest of them, how the times stand against the base, and how
 * the answers do. Each is `null` where the run does not tell it.
 */
export function runSummary(run: ApiRun): {
  answered: { ok: number; of: number; words: string };
  slowest: { ms: number; name: string; label: string } | null;
  against: { head: string; rest: string } | null;
  answers: { head: string; rest: string; tone: 'good' | 'failed' | null } | null;
} {
  const failed = (row: ApiRunRow) =>
    row.task.problem !== null ||
    row.task.statuses.length === 0 ||
    row.task.statuses.some((status) => status >= 400) ||
    (row.errors ?? []).length > 0;
  const ok = run.rows.filter((row) => !failed(row)).length;
  const every = run.rounds > 1 ? ' in every round' : '';
  const unanswered = run.rows.filter((row) => row.task.problem !== null).length;
  const refused = run.rows.length - ok - unanswered;
  const words =
    ok === run.rows.length
      ? run.rows.every((row) => row.task.statuses.every((status) => status >= 200 && status < 300))
        ? `2xx${every}`
        : `no 4xx or 5xx${every}`
      : [
          refused > 0 ? `${refused} answered 4xx, 5xx or errors` : '',
          unanswered > 0 ? `${unanswered} not answered` : '',
        ]
          .filter(Boolean)
          .join(', ');

  // The slowest request by its 95th percentile, when there were rounds enough to have one.
  let slowest: { ms: number; name: string; label: string } | null = null;
  for (const row of run.rows) {
    const timing = row.task.timing;
    const ms = timing ? (timing.count > 1 ? timing.p95 : timing.p50) : spread(row.task.times)?.max;
    if (ms === undefined || (slowest && slowest.ms >= ms)) continue;
    slowest = { ms, name: shownName(rowShown(row)), label: timing && timing.count > 1 ? 'Slowest p95' : 'Slowest' };
  }

  let against: { head: string; rest: string } | null = null;
  let answers: { head: string; rest: string; tone: 'good' | 'failed' | null } | null = null;
  if (run.against) {
    const ways = run.rows.map((row) => (row.base ? timeChange(row.base.times, row.task.times)?.way : undefined));
    const count = (way: TimeChange['way']) => ways.filter((one) => one === way).length;
    const parts = (
      [
        [count('faster'), 'faster'],
        [count('slower'), 'slower'],
        [count('same'), 'about the same'],
      ] as const
    )
      .filter(([n]) => n > 0)
      .map(([n, word]) => `${n} ${word}`);
    const other = run.rows.filter(
      (row) => row.base && row.base.status !== null && row.base.status !== row.task.status,
    ).length;
    if (other > 0) parts.push(`${other} with another status`);
    if (parts.length > 0) against = { head: parts[0]!, rest: parts.slice(1).join(' · ') };

    const differ = run.rows.filter((row) => row.answers === 'differs');
    const same = run.rows.filter((row) => row.answers === 'same' || row.answers === 'unsteady').length;
    const first = differ.find((row) => (row.differences ?? []).length > 0);
    answers =
      differ.length > 0
        ? {
            head: `${differ.length} ${differ.length === 1 ? 'differs' : 'differ'}`,
            rest: first ? `${differencePlace(first.differences![0]!)} in ${shownName(rowShown(first))}` : '',
            tone: 'failed',
          }
        : same === run.rows.length
          ? { head: 'all the same', rest: `${same} of ${run.rows.length}`, tone: 'good' }
          : { head: `${same} of ${run.rows.length} the same`, rest: 'the rest not compared', tone: null };
  }
  return { answered: { ok, of: run.rows.length, words }, slowest, against, answers };
}

/**
 * The field a difference is in, as it is named to be left out: the place in each list left open,
 * `items[3].total` as `items[].total`. `null` for what is no field: the status, a line of text,
 * the answer as a whole.
 */
export function leaveOutPath(one: Pick<ApiDifference, 'path'>): string | null {
  if (one.path === '' || one.path === 'status' || /^line \d+$/.test(one.path)) return null;
  return one.path.replace(/\[\d+\]/g, '[]');
}

/** The set a check of "Done when" is a budget over, from the line it is kept as. `null` for any other check. */
export function budgetSet(command: string): string | null {
  const found = /^requests "(.*)": /.exec(command.trim());
  return found ? found[1]! : null;
}

/** How a run went, in a sentence: the rounds, the warming up, the turns. */
export function runWords(run: ApiRun): string {
  const rounds = `${run.rounds} ${run.rounds === 1 ? 'round' : 'rounds'}`;
  const warmed = run.warmed ? `, after one more to warm ${run.against ? 'both' : 'it'} up` : '';
  const turns = run.against ? ' The task and the base took turns to go first.' : '';
  const short = run.rounds < run.asked ? ` It was asked for ${run.asked}.` : '';
  return `${rounds}${warmed}.${turns}${short}`;
}

/** The fields named to be left out, as typed: one after another, with commas or lines between. */
export function parseIgnore(text: string): string[] {
  const seen = new Set<string>();
  for (const part of text.split(/[,\n]/)) if (part.trim() !== '') seen.add(part.trim());
  return [...seen];
}

const sideWords = (side: ApiSide): string => {
  if (side.problem) return `no answer (${side.problem})`;
  const found = spread(side.times);
  if (!found) return 'not sent';
  const status = side.statuses.length > 1 ? `, statuses ${side.statuses.join(' and ')}` : '';
  const p95 = side.timing && side.timing.count > 1 ? `, p95 ${msWords(side.timing.p95)}` : '';
  return `${msWords(found.median)} (${rangeWords(found.min, found.max)}${p95})${status}`;
};

/**
 * A run of a set as text for the agent: the times of each request and where the answers part.
 * No header of any request is in it: one of them may be a key.
 */
export function runForAgent(run: ApiRun): { title: string; text: string } {
  const lines: string[] = [];
  const where = run.against
    ? `to the task (${run.address}) and to a service that runs the base (${run.against})`
    : `to the task (${run.address})`;
  lines.push(
    `The set of requests "${run.name}" was sent ${where}, one request at a time: ${runWords(run)}`,
    'Times are the middle one of the rounds, with the fastest and the slowest.',
    '',
  );
  for (const row of run.rows) {
    const name = shownName(rowShown(row));
    // An answer of GraphQL that failed says so in its body, under a status that says all is well.
    const failed =
      (row.errors ?? []).length > 0 ? [`  The task's answer says it failed: ${row.errors!.join('; ')}`] : [];
    if (!row.base) {
      const status = row.task.status === null ? '' : `, answered ${row.task.status}`;
      lines.push(`${name}: ${sideWords(row.task)}${status}`, ...failed);
      continue;
    }
    const change = timeChange(row.base.times, row.task.times);
    const doubt = change?.doubt ? ` (${doubtWords[change.doubt]})` : '';
    const said = change ? `, ${change.words}${doubt}` : '';
    lines.push(`${name}: base ${sideWords(row.base)}, task ${sideWords(row.task)}${said}.`, ...failed);
    if (row.base.split && row.task.split)
      lines.push(`  Database: ${splitWords(row.base.split)} in the base; ${splitWords(row.task.split)} in the task.`);
    const moving = (row.unsteady ?? []).length > 0 ? ` (${row.unsteady!.join(', ')})` : '';
    if (row.answers === 'differs') lines.push('  The answers differ:');
    else if (row.answers === 'unsteady')
      lines.push(`  The answers are the same but for what changes from call to call by itself${moving}.`);
    else if (row.answers === 'unknown' && !row.base.problem && !row.task.problem)
      lines.push(`  The answers were not compared. ${row.note ?? ''}`.trimEnd());
    for (const one of row.differences ?? []) lines.push(`    ${differencePlace(one)}: ${differenceWords(one)}`);
    if ((row.more ?? 0) > 0) lines.push(`    and ${row.more} more`);
  }
  if (run.ignore.length > 0 && run.against) lines.push('', `Left out of the comparison: ${run.ignore.join(', ')}.`);
  if (run.skipped.length > 0) lines.push('', `Not sent, because they change data: ${run.skipped.join(', ')}.`);
  if (run.broke) lines.push('', run.broke);
  if (run.stopped) lines.push('', 'The run was stopped before its end.');
  const requests = `${run.rows.length} ${run.rows.length === 1 ? 'request' : 'requests'}`;
  const summary = [answersSummary(run), timesSummary(run)].filter(Boolean).join('; ');
  const title = run.against
    ? `"${run.name}" against the base: ${summary}`
    : `"${run.name}": ${requests}, ${run.rounds} ${run.rounds === 1 ? 'round' : 'rounds'}`;
  return { title, text: lines.join('\n') };
}

// ----- where the time of a request went -----

/** A part of the time of a request, for the bar and the line under it. */
export type TimePart = {
  key: 'own' | 'sql' | 'calls';
  label: string;
  ms: number;
  /** Of the whole request, in percent. */
  share: number;
  /** How many queries or calls it was. `null` for the service's own code. */
  count: number | null;
};

const percent = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : 0);

/** The three parts of a request: its own code, the database, other services. A part of no time is left out. */
export function timeParts(found: ApiBreakdown): TimePart[] {
  const parts: TimePart[] = [
    { key: 'own', label: 'Its own code', ms: found.own, share: percent(found.own, found.total), count: null },
    { key: 'sql', label: 'Database', ms: found.sql, share: percent(found.sql, found.total), count: found.queries },
    {
      key: 'calls',
      label: 'Other services',
      ms: found.calls,
      share: percent(found.calls, found.total),
      count: found.called,
    },
  ];
  return parts.filter((part) => part.ms > 0 || (part.count ?? 0) > 0);
}

/** "12 queries" or "1 call": how many of a part there were. */
export function partCount(part: TimePart): string {
  if (part.count === null) return '';
  const [one, many] = part.key === 'sql' ? ['query', 'queries'] : ['call', 'calls'];
  return `${part.count} ${part.count === 1 ? one : many}`;
}

/** "Its own code 75 %, database 11 %, other services 15 %": the bar, for those who do not see it. */
export function partsWords(parts: TimePart[]): string {
  return parts.map((part) => `${part.label.toLowerCase()} ${part.share} %`).join(', ');
}

/** What a call was answered with: its status, or that nothing came. */
export const callStatus = (call: Pick<ApiCall, 'status'>) => (call.status === null ? 'no answer' : String(call.status));

/** How many queries and calls go to the agent. The rest are counted. */
const MOST_ROWS_FOR_AGENT = 12;

/** The breakdown of a request as lines for the agent: the parts, what the numbers show, the heaviest queries and calls. */
export function breakdownForAgent(found: ApiBreakdown): string[] {
  const lines = [`Where the ${msWords(found.total)} went, as the service itself measured (${found.name}):`];
  for (const part of timeParts(found)) {
    const count = partCount(part);
    lines.push(`- ${part.label}: ${msWords(part.ms)}, ${part.share} %${count ? `, ${count}` : ''}`);
  }
  if (found.findings.length > 0)
    lines.push('', 'What the numbers show:', ...found.findings.map((one) => `- ${one.text}`));
  if (found.byQuery.length > 0) {
    lines.push('', 'Queries, the longest first (their text comes without the values):');
    for (const query of found.byQuery.slice(0, MOST_ROWS_FOR_AGENT)) {
      const rows = query.rows === null ? '' : `, ${query.rows} rows`;
      const same = query.same && query.same > 1 ? `, ${query.same} of them with the same values` : '';
      lines.push(`- ${query.times}× ${msWords(query.took)}${rows}${same}: ${query.text}`);
    }
    const more = found.byQuery.length - MOST_ROWS_FOR_AGENT + found.moreQueries;
    if (more > 0) lines.push(`- and ${more} more`);
  }
  if (found.byCall.length > 0) {
    lines.push('', 'Calls to other services:');
    for (const call of found.byCall.slice(0, MOST_ROWS_FOR_AGENT))
      lines.push(`- ${call.times}× ${msWords(call.took)}: ${call.method} ${call.url} answered ${callStatus(call)}`);
    const more = found.byCall.length - MOST_ROWS_FOR_AGENT + found.moreCalls;
    if (more > 0) lines.push(`- and ${more} more`);
  }
  return lines;
}

/**
 * The address of the editor as a container reaches it: this computer has another name in there.
 * Where Docker runs on this computer itself, as on Linux, the editor has a door for containers
 * on a port of its own, and that port is the one to come in at.
 */
export function inContainer(address: string, door: number | null = null): string {
  return address.replace(/\/\/(127\.0\.0\.1|localhost)(:\d+)?(?=\/|$)/, (_, _host, port: string | undefined) => {
    const at = door === null ? (port ?? '') : `:${door}`;
    return `//host.docker.internal${at}`;
  });
}

/**
 * What a service is started with to send its traces to the editor: the values OpenTelemetry's
 * SDKs read, whatever the language. In a container the address is the one a container reaches.
 */
export function traceEnv(tracesTo: string, container = false, door: number | null = null): string[] {
  const address = container ? inContainer(tracesTo, door) : tracesTo;
  return [
    `OTEL_EXPORTER_OTLP_ENDPOINT=${address}`,
    'OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf',
    'OTEL_TRACES_EXPORTER=otlp',
    'OTEL_METRICS_EXPORTER=none',
    'OTEL_LOGS_EXPORTER=none',
    // A trace is sent half a second after the request, not five: the view waits for it.
    'OTEL_BSP_SCHEDULE_DELAY=500',
  ];
}

/** "14 queries, 21 ms in the database": what a service said it asked its database for one request. */
export function splitWords(split: NonNullable<ApiSide['split']>): string {
  return `${split.queries} ${split.queries === 1 ? 'query' : 'queries'}, ${msWords(split.sql)} in the database`;
}

/** "27 → 20 queries": how the task differs from the base in what it asks the database. `null` when it does not, or nobody said. */
export function queriesChange(row: Pick<ApiRunRow, 'base' | 'task'>): string | null {
  const [before, after] = [row.base?.split, row.task.split];
  if (!before || !after || before.queries === after.queries) return null;
  return `${before.queries} → ${after.queries} queries`;
}

/** The line a budget over a set is kept as: the same words the core writes and reads back. */
export function budgetWords(
  set: string,
  asks: { answers: boolean; queries: boolean; slower: boolean; percent: number },
): string {
  const asked = [
    asks.answers ? 'answers as the base' : '',
    asks.queries ? 'no more queries than the base' : '',
    asks.slower ? `at most ${asks.percent} % slower than the base` : '',
  ].filter(Boolean);
  return `requests "${set}": ${asked.join(', ')}`;
}

/**
 * A set sent as a screen, in sentences: how long the whole screen took, whether the service
 * answers its requests one at a time, and what more workers would do for it. `null` for a set
 * sent one request after another.
 */
export function screenRunWords(
  run: Pick<ApiRun, 'screen' | 'against'>,
): { whole: string; queue: string | null; workers: string | null } | null {
  const screen = run.screen;
  const task = screen ? spread(screen.task) : null;
  if (!screen || !task) return null;
  const base = screen.base ? spread(screen.base) : null;
  const sides = base ? `base ${msWords(base.median)}, task ${msWords(task.median)}` : msWords(task.median);
  const whole = `The screen as a whole, up to ${screen.together} requests at once: ${sides}.`;
  const workers = byWorkersWords(screen.byWorkers ?? null);
  if (screen.alone === null) return { whole, queue: null, workers };
  // Sent at once and still as long as all of them in a row: they were answered one at a time.
  const queued = task.median >= screen.alone * 0.8;
  const queue = queued
    ? `One after another they take ${msWords(screen.alone)} in all, and at once the screen takes as long: the service answers them one at a time. More workers, or less work in each request, is what would make the screen faster.`
    : `One after another they take ${msWords(screen.alone)} in all: the service does answer them side by side.`;
  return { whole, queue, workers };
}

/**
 * What more workers would do for a screen, in sentences. The numbers are floors: the time the
 * requests spend in the service's own code is shared out among the workers, and nothing is
 * faster than the slowest request.
 */
function byWorkersWords(found: NonNullable<ApiRun['screen']>['byWorkers'] | null): string | null {
  if (!found || found.workers.length === 0) return null;
  const own = `Asked alone, the requests spend ${msWords(found.own)} in all in the service's own code`;
  if (found.workers.length === 1)
    return `${own}, less than the slowest of them takes (${msWords(found.longest)}): more workers would not make this screen faster. What it waits for would: the database, other services.`;
  const each = found.workers.map((one) =>
    one.workers === 1 ? `${msWords(one.about)} with one worker` : `${msWords(one.about)} with ${one.workers}`,
  );
  const listed = `${each.slice(0, -1).join(', ')} and ${each[each.length - 1]}`;
  return `${own}, and that is work one worker does one request at a time. So the screen takes at least about ${listed}; never less than its slowest request, ${msWords(found.longest)}. The Run tab says how many workers answer now.`;
}

// ----- which of the project's own code a request spent its time in -----

/** One function of the project, with the time of a request counted for it. Times in milliseconds. */
export type ApiFunction = {
  file: string;
  name: string;
  line: number;
  /** The time it was the innermost function of the project and the processor was at work. */
  took: number;
  /** Of that, its own code alone, not the libraries it called. */
  own: number;
  /** The time it was the innermost function and the processor sat idle. */
  waited: number;
  /** The time it was anywhere on the stack. */
  withCalls: number;
};

/** The profile of one request, or of many sendings of it together. */
export type ApiProfile = {
  window: number;
  looks: number;
  working: number;
  waiting: number;
  processor: number;
  garbage: number;
  collections: number;
  functions: ApiFunction[];
  more: number;
  findings: ApiFinding[];
  /** Why the shares should not be leaned on, when the sampler was held up. */
  coarse: string | null;
  /** Why the shares are only roughly right, when there were few looks. */
  rough: string | null;
};

/** "app/pairs.py:12": where a function is, the way an editor opens it. */
export const functionPlace = (one: Pick<ApiFunction, 'file' | 'line'>) => `${one.file}:${one.line}`;

/** "86 ms at work, 53 ms waiting, 12 ms outside the project's code": the time of a profile, split. */
export function profileWords(profile: ApiProfile): string {
  const outside = Math.max(0, profile.window - profile.working - profile.waiting);
  const parts = [`${msWords(profile.working)} at work in the project's code`];
  if (profile.waiting >= 0.5) parts.push(`${msWords(profile.waiting)} waiting in it`);
  if (outside >= 0.5) parts.push(`${msWords(outside)} outside it`);
  return parts.join(', ');
}

/** How many functions of a profile go to the agent. */
const MOST_FUNCTIONS_FOR_AGENT = 12;

// ----- the profile of the task against the profile of the base -----

/** One function of the project in two profiles. A time is null where the function was not seen at work. */
export type FunctionChange = {
  file: string;
  name: string;
  line: number;
  base: number | null;
  task: number | null;
  /** "gone" is in the base alone, "new" in the task alone; "same" moved by less than is worth a word. */
  way: 'cheaper' | 'dearer' | 'gone' | 'new' | 'same';
};

/** The profile of one request at the task's service against the same request at the base. */
export type ProfileChange = {
  /** The time of the request as a whole at each, in milliseconds. */
  base: number;
  task: number;
  /** The functions whose time moved, the furthest first, then the ones that held still. */
  rows: FunctionChange[];
  /** How many more functions held still than are listed. */
  more: number;
};

/** How many functions of a comparison are listed. */
const MOST_COMPARED = 30;

/**
 * Sets the profile of the task against the profile of the base: which functions of the project
 * became cheaper, which dearer, which are gone and which are new. A function is told by its file
 * and its name: its line moves whenever something above it changes. The time compared is the
 * time it was the innermost function of the project at work, as the profile lists it.
 */
export function profileChange(base: ApiProfile, task: ApiProfile): ProfileChange {
  const key = (one: ApiFunction) => `${one.file}\n${one.name}`;
  const worked = (profile: ApiProfile) => profile.functions.filter((one) => one.took > 0);
  const inBase = new Map(worked(base).map((one) => [key(one), one]));
  const inTask = new Map(worked(task).map((one) => [key(one), one]));
  const rows: FunctionChange[] = [];
  for (const [at, one] of inTask) {
    const before = inBase.get(at);
    const [was, is] = [before?.took ?? null, one.took];
    // Less than a millisecond, or less than a tenth, is what a time moves by itself.
    const still = was !== null && Math.abs(is - was) < Math.max(1, Math.max(is, was) * 0.1);
    const way = was === null ? 'new' : still ? 'same' : is < was ? 'cheaper' : 'dearer';
    rows.push({ file: one.file, name: one.name, line: one.line, base: was, task: is, way });
  }
  for (const [at, one] of inBase)
    if (!inTask.has(at))
      rows.push({ file: one.file, name: one.name, line: one.line, base: one.took, task: null, way: 'gone' });
  const moved = (row: FunctionChange) => Math.abs((row.task ?? 0) - (row.base ?? 0));
  rows.sort(
    (a, b) =>
      Number(a.way === 'same') - Number(b.way === 'same') || moved(b) - moved(a) || a.name.localeCompare(b.name),
  );
  return {
    base: base.window,
    task: task.window,
    rows: rows.slice(0, MOST_COMPARED),
    more: Math.max(0, rows.length - MOST_COMPARED),
  };
}

/** How one function moved, in words: "310 ms → 40 ms, 87 % cheaper", "new: 52 ms", "gone: it took 48 ms". */
export function functionChangeWords(row: FunctionChange): string {
  if (row.way === 'new') return `new: ${msWords(row.task ?? 0)}`;
  if (row.way === 'gone') return `gone: it took ${msWords(row.base ?? 0)}`;
  const [was, is] = [row.base ?? 0, row.task ?? 0];
  const both = `${msWords(was)} → ${msWords(is)}`;
  if (row.way === 'same') return `${both}, about the same`;
  // A time that at least doubled is said in times: "150 % dearer" reads worse than "2.5× dearer".
  if (is > was && is >= was * 2) return `${both}, ${(is / was).toFixed(1)}× dearer`;
  return `${both}, ${percent(Math.abs(is - was), was)} % ${row.way}`;
}

/** The whole of a comparison in a sentence: "The request took 480 ms in the base and 210 ms in the task: 3 functions are cheaper, 1 is new." */
export function profileChangeWords(change: ProfileChange): string {
  const count = (way: FunctionChange['way']) => change.rows.filter((row) => row.way === way).length;
  const said = (
    [
      ['cheaper', 'cheaper'],
      ['dearer', 'dearer'],
      ['gone', 'gone'],
      ['new', 'new'],
    ] as const
  )
    .map(([way, word]) => [count(way), word] as const)
    .filter(([n]) => n > 0)
    .map(([n, word]) => `${n} ${n === 1 ? 'function is' : 'functions are'} ${word}`);
  const whole = `The request took ${msWords(change.base)} in the base and ${msWords(change.task)} in the task`;
  return said.length > 0
    ? `${whole}: ${said.join(', ')}.`
    : `${whole}, and no function of the project moved by more than a time moves by itself.`;
}

/** A comparison as lines for the agent: the whole, then every function that moved. */
export function profileChangeForAgent(change: ProfileChange): string[] {
  const lines = [
    'The functions of the project in this request, the base against the task, by a sampler in each service:',
    `- ${profileChangeWords(change)}`,
  ];
  for (const row of change.rows.filter((one) => one.way !== 'same').slice(0, MOST_FUNCTIONS_FOR_AGENT))
    lines.push(`- ${row.name} (${functionPlace(row)}): ${functionChangeWords(row)}`);
  return lines;
}

/**
 * What a service that is started by hand, such as one that runs the base, is started with to
 * have the sampler in it. `root` is its own folder: the files under it are the project's.
 */
export function samplerEnv(folder: string, postTo: string): string[] {
  return [`PYTHONPATH=${folder}`, `AE_PROFILE_TO=${postTo}`, 'AE_PROFILE_ROOT=<the folder of the base>'];
}

/** A profile as lines for the agent: the split, what it shows, the functions the time is in. */
export function profileForAgent(profile: ApiProfile): string[] {
  const lines = [
    `Which of the project's own code the ${msWords(profile.window)} went to, by a sampler in the service (${profile.looks} looks):`,
    `- ${profileWords(profile)}`,
    `- the processor was at work for ${msWords(profile.processor)}, ${percent(profile.processor, profile.window)} %`,
  ];
  if (profile.garbage >= 0.5)
    lines.push(`- the collector of garbage ran ${profile.collections} times, ${msWords(profile.garbage)} in all`);
  if (profile.findings.length > 0)
    lines.push('', 'What the profile shows:', ...profile.findings.map((one) => `- ${one.text}`));
  const worked = profile.functions.filter((one) => one.took > 0 || one.waited > 0);
  if (worked.length > 0) {
    lines.push('', 'The functions of the project the time was in, the heaviest first:');
    for (const one of worked.slice(0, MOST_FUNCTIONS_FOR_AGENT)) {
      const waited = one.waited >= 0.5 ? `, and ${msWords(one.waited)} waiting` : '';
      lines.push(
        `- ${one.name} (${functionPlace(one)}): ${msWords(one.took)}, ${percent(one.took, profile.window)} %${waited}`,
      );
    }
  }
  const note = profile.coarse ?? profile.rough;
  if (note) lines.push('', note);
  return lines;
}

/**
 * A task for an agent, made of what was measured of one request: every number in it comes from
 * the measurement, and `deployed` is what Sentry says of the same endpoint where the app runs. What "done" means beyond the two lines a machine can check is the person's
 * to add: that is the one thing here no measurement says.
 */
export function taskFromMeasure(
  answer: Pick<ApiAnswer, 'sent' | 'status' | 'took' | 'runs'>,
  breakdown: ApiBreakdown | null,
  profile: ApiProfile | null,
  deployed: string | null = null,
): { title: string; text: string } {
  const where = answer.sent.url.replace(/^https?:\/\/[^/]+/, '').split('?')[0];
  const name = `${answer.sent.method} ${where}`;
  const runs = answer.runs ?? [];
  const time = runs.length > 1 ? `${msWords(spread(runs)!.median)} (${runsWords(runs)})` : tookWords(answer.took);
  // The heaviest thing the numbers name, for the line the task is called by.
  const top = profile?.functions.find((one) => one.took >= (profile.window || 1) * 0.25);
  const title = top
    ? `Make ${name} faster: ${top.name} is ${percent(top.took, profile!.window)} % of it`
    : `Make ${name} faster: it takes ${runs.length > 1 ? msWords(spread(runs)!.median) : tookWords(answer.took)}`;
  const lines = [
    `${name} answers ${answer.status} in ${time}. Make it faster without changing what it answers.`,
    '',
    'Everything below was measured, not guessed.',
  ];
  // The time above is of this computer. What people wait for is the time where the app is deployed.
  if (deployed) lines.push('', deployed);
  if (breakdown) lines.push('', ...breakdownForAgent(breakdown));
  if (profile) lines.push('', ...profileForAgent(profile));
  lines.push(
    '',
    'Done when:',
    `- ${name} answers the same as before the change, field for field`,
    `- it is faster, measured the same way: the same request, sent the same number of times`,
  );
  return { title, text: lines.join('\n') };
}

/** A function that is this much of a request is a thing to work on by itself. */
const OWN_TASK_SHARE = 0.15;
/** How many tasks are written from one measurement at most. */
const MOST_TASKS = 6;
/** What a finding of the breakdown is called as the line of a task. One that names no fault is not a task. */
const FINDING_TASKS: Record<string, string> = {
  'same-values': 'one query is sent again with the same values',
  repeated: 'one query is sent again and again',
  rows: 'far more rows are read than the answer holds',
  'many-calls': 'other services are called many times',
  'failing-call': 'a call to another service fails',
};

/**
 * One task for each thing a measurement found to work on, where it found more than one: each
 * function of the project that is a good part of the request, and each fault the numbers show.
 * Every task says which one thing it is about and to leave the others alone, so that several
 * agents can work at once, each in its own copy of the code, without undoing each other. With
 * fewer than two things there is nothing to split, and the list is empty.
 */
export function tasksFromMeasure(
  answer: Pick<ApiAnswer, 'sent' | 'status' | 'took' | 'runs'>,
  breakdown: ApiBreakdown | null,
  profile: ApiProfile | null,
): { title: string; text: string }[] {
  const whole = taskFromMeasure(answer, breakdown, profile);
  const name = whole.title.slice('Make '.length).split(' faster')[0]!;
  const things: { title: string; about: string; done: string }[] = [];
  for (const one of profile?.functions ?? []) {
    if (one.took < (profile!.window || 1) * OWN_TASK_SHARE) continue;
    const share = percent(one.took, profile!.window);
    things.push({
      title: `Make ${name} faster: ${one.name} is ${share} % of it`,
      about: `the function ${one.name} (${functionPlace(one)}), which is ${msWords(one.took)} of the request, ${share} %`,
      done: `- ${one.name} takes less of the request than the ${msWords(one.took)} it takes now`,
    });
  }
  for (const one of breakdown?.findings ?? []) {
    const called = FINDING_TASKS[one.kind];
    if (!called) continue;
    things.push({
      title: `${name}: ${called}`,
      about: `this, which the numbers show: ${one.text}`,
      done: '- what the numbers showed is no longer there when the request is measured again',
    });
  }
  if (things.length < 2) return [];
  const [first, ...measured] = whole.text.split('\n');
  const closing = measured.lastIndexOf('Done when:');
  return things.slice(0, MOST_TASKS).map((thing) => ({
    title: thing.title,
    text: [
      first!,
      '',
      `This task is about one thing in it: ${thing.about}.`,
      'Other tasks, written from the same measurement, are about the other things: leave those as they are.',
      ...measured.slice(0, closing + 1),
      thing.done,
      ...measured.slice(closing + 1),
    ].join('\n'),
  }));
}
