import {
  autocompletion,
  completeFromList,
  insertCompletionText,
  pickedCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
  type CompletionSource,
} from '@codemirror/autocomplete';
import { indentUnit, syntaxTree } from '@codemirror/language';
import { linter, lintGutter, setDiagnostics, type Diagnostic } from '@codemirror/lint';
import {
  Compartment,
  StateEffect,
  type EditorState,
  type Extension,
  type Text,
  type TransactionSpec,
} from '@codemirror/state';
import { EditorView, hoverTooltip, keymap, type Tooltip } from '@codemirror/view';
import { createSignal, type Accessor } from 'solid-js';
import { createStore } from 'solid-js/store';
import { toHtml } from '../components/Markdown';
import { abbreviationSource } from './abbreviations';
import { blocksOf } from './blocks';
import { snippetSource } from './snippets';
import {
  importDetail,
  importedBy,
  importedNames,
  importLine,
  importOrder,
  importPlace,
  importRank,
  importTitle,
  kindOfName,
  moduleOfPath,
  modulesToOffer,
  nameImport,
  namesToOffer,
  undefinedName,
  type Importable,
  type Served,
} from './pythonImports';
import { colourBlocks, coloured } from './coloured';
import { core, type CoreEvent } from '../core/client';
import { setProblems, type Problem } from '../core/problems';
import {
  carried,
  changesOf,
  completionType,
  couldMean,
  editsOfFile,
  firstLocation,
  fixesOf,
  hoverText,
  offsetAt,
  pathInRoot,
  positionAt,
  pythonWords,
  sameAddress,
  severityOf,
  uriOf,
  type Change,
  type Fix,
  type PythonUse,
} from './lspText';
import { fixesElement, fixMenu, type FixLoader, type OfferedFix } from './quickfix';

/**
 * A small client for language servers, for the editor of one task.
 *
 * The servers run in the core, one per task and language. This side keeps
 * each open file in step with its server and turns what the server knows into
 * what the editor shows: problems under the code and in the Problems tab
 * with the fixes the server knows for them, completions that bring their
 * imports along, hover text, "go to definition" and formatting on save.
 *
 * It is never in the way. Nothing here is waited for while the user types,
 * and a file whose server is missing, slow or gone is edited as before.
 */

/** How long after the last key press the server is given the new text. */
const SYNC_DELAY = 150;
/** How long formatting may take before the file is saved as typed. */
const FORMAT_WITHIN = 1000;
const COMPLETE_WITHIN = 1500;
/** How long the rest of a completion may take: its documentation, and the imports it brings along. */
const RESOLVE_WITHIN = 2000;
const FIXES_WITHIN = 3000;
const HOVER_WITHIN = 2000;
const DEFINITION_WITHIN = 3000;
/** A longer file is edited without a server: sending it whole after every pause would cost more than it gives. */
const LONGEST_FILE = 2_000_000;
/** How often a file whose server is not installed asks whether it is there now. */
const ASK_AGAIN_EVERY = 3000;
/** How long a passing remark stays in the status line. */
const REMARK_FOR = 8000;

const onMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

/** What the editor of a task lets this client reach. `EditorHost` is one. */
export type LspHost = {
  stateOf(path: string): EditorState | undefined;
  change(path: string, spec: TransactionSpec): void;
  /** Gives the keyboard back to the code, after a press on something that took it. */
  focus?(): void;
};

export type LspOptions = {
  taskId: string;
  projectId: string;
  host: () => LspHost | undefined;
  /** Shows a place in a file of the task, opening the file when it is not open. */
  open: (path: string, line: number, column: number) => void;
  /** The text of a file of the task that is not open, for the line a name is defined in. */
  read?: (path: string) => Promise<string>;
};

/** Where a name is defined, for the note over it: the place, and the line that defines it. */
type Defined = {
  /** The file from the task's folder, or `null` for a place outside it, which cannot be opened. */
  path: string | null;
  /** What is written for the place: "app/models.py:4". */
  shown: string;
  line: number;
  column: number;
  /** The line itself, without the white space around it. Empty where it could not be read. */
  text: string;
};

/** The longest line of a definition that is shown whole. */
const DEFINED_LINE_MOST = 200;

/** Where a file stands with its language server, for the few words shown about it. */
export type LspStatus = {
  /** `restarting`: the server stopped to start again at once, with the project's Python as it is now. */
  state: 'running' | 'missing' | 'failed' | 'stopped' | 'restarting';
  /** The language as the user reads it: "TypeScript and JavaScript". */
  name: string;
  /** A word or two more about the server, said next to its state: the Python a server of Python uses. */
  detail?: string;
  /** Whether the server can format the file. */
  formats: boolean;
  /** One more sentence for whoever wants to know: where the help comes from, or how to get it. */
  hint: string;
};

/** One thing said to the user in the status line. */
export type LspNote = { text: string; command?: string };

/** What the core answers when asked for the server of a file. */
type StartAnswer =
  | { state: 'none' }
  | { state: 'missing'; language: string; name: string; command: string | null; install: string }
  | { state: 'failed'; language: string; name: string; message: string }
  | {
      state: 'running';
      language: string;
      name: string;
      languageId: string;
      run: number;
      root: string;
      capabilities: any;
      formatOnSave: boolean;
      /** For a server of Python: which Python it uses. */
      python?: PythonUse;
    };

/** A language server of the task as this window knows it. */
type Server = {
  language: string;
  name: string;
  /** Changes when the core starts the server again. */
  run: number;
  /** The address of the task's folder, as the server knows it. */
  root: string;
  capabilities: any;
  alive: boolean;
  /**
   * The files it had open when it was found gone here. A message to it may fail before the core says
   * why it stopped: what it held is still known when that is heard.
   */
  held?: FileLink[];
  /** The problems of each open file, by its path. */
  problems: Map<string, Problem[]>;
  python?: PythonUse;
};

/** An open file of the task. */
type FileLink = {
  path: string;
  /** The language the core named for the file; `null` when it has no known language. */
  language: string | null;
  /** The server the file is open in. */
  server: Server | null;
  uri: string;
  /** The text the server was last given. */
  synced: Text | null;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Whether the editor's state of this file has a place for what a server adds. */
  armed: boolean;
};

type Waiting = {
  server: Server;
  resolve: (value: any) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

/**
 * What the core answers when asked for the names of Python a task can import (`lsp.pythonNames`).
 * `ready` is false while the list is still being made; `more`: there were more names than it gave;
 * `used`: what the project uses, by the first part of a module's name.
 */
type NamesAnswer = { ready: boolean; names: Importable[]; more: boolean; used: string[] };

/** The answer when there is none: the core is away, or was not asked. */
const NO_NAMES: NamesAnswer = { ready: false, names: [], more: false, used: [] };
/** How long the core may take to say the names. It answers from a list it keeps, so this is long. */
const NAMES_WITHIN = 500;
/** How often, and how long apart, the names are asked for again by a fix while their list is being made. */
const NAMES_TRIES = 5;
const NAMES_WAIT = 400;

/** The rest of a completion, once the server was asked for it, and the text the server had then. */
type Resolved = { item: any; base: Text } | null;

/** Why a fix that reaches other files is shown and cannot be pressed. */
const ELSEWHERE =
  'This fix would change other files too. The editor applies a fix to the open file only, so this one cannot be applied here.';

/** What was said once already in this browser, so it is not said at every visit. */
const TOLD_KEY = 'ae.lsp.told';

function alreadyTold(key: string): boolean {
  try {
    return (JSON.parse(localStorage.getItem(TOLD_KEY) ?? '[]') as string[]).includes(key);
  } catch {
    return false;
  }
}

function rememberTold(key: string) {
  try {
    const told = JSON.parse(localStorage.getItem(TOLD_KEY) ?? '[]') as string[];
    if (!told.includes(key)) localStorage.setItem(TOLD_KEY, JSON.stringify([...told, key]));
  } catch {
    // Storage may be refused; the note is then shown again next time.
  }
}

/** The documentation of a completion or a hover as an element. What a server writes is not trusted. */
function proseElement(text: string, markdown: boolean, className: string): HTMLElement {
  const element = document.createElement('div');
  element.className = className;
  if (markdown) {
    // `toHtml` takes out everything that could run.
    element.innerHTML = toHtml(text);
    element.addEventListener('click', (event) => {
      const link = (event.target as HTMLElement).closest('a');
      // A link that is not an address of its own would take the whole app somewhere else.
      if (link && !/^[a-z][a-z0-9+.-]*:/i.test(link.getAttribute('href') ?? '')) event.preventDefault();
    });
  } else {
    element.textContent = text;
    element.style.whiteSpace = 'pre-wrap';
  }
  return element;
}

/** A word no other window has. The browser's own source of chance is asked first; it is there on localhost. */
function ownTag(): string {
  try {
    const bytes = new Uint8Array(4);
    crypto.getRandomValues(bytes);
    return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  } catch {
    // Older browsers, and pages that are not served from a safe address.
    return Date.now().toString(36).slice(-6);
  }
}

export class LspSession {
  private files = new Map<string, FileLink>();
  private servers = new Map<string, Server>();
  private waiting = new Map<string, Waiting>();
  /** The one place in a file's editor state for everything a server adds. */
  private part = new Compartment();
  /** Servers the core said have ended. An answer that names one of them comes too late. */
  private endedRuns = new Set<number>();
  /** Every window has ids of its own, so an answer meant for another window is told apart. */
  private tag = ownTag();
  private nextId = 1;
  /** Each problem shown in the code, as the server sent it: the server wants it back when asked for fixes. */
  private reported = new WeakMap<Diagnostic, unknown>();
  /** The fixes of each problem, asked for once. */
  private fixes = new WeakMap<Diagnostic, Promise<OfferedFix[]>>();
  /** The module a completion of a server of Python would import from, for the ones that import. */
  private importsFrom = new WeakMap<Completion, string>();
  private saidHere = new Set<string>();
  private noteTimer: ReturnType<typeof setTimeout> | undefined;
  /** What the note on screen is about, so it can be taken away when that is no longer so. */
  private noteKey: string | null = null;
  /** Runs while a file waits for a server that is not installed: the user may install it meanwhile. */
  private askAgain: ReturnType<typeof setInterval> | undefined;
  private disposed = false;
  /** Whether the connection to the core has been made at least once. */
  private connected = core.status() === 'open';
  private stopEvents: () => void;

  private statuses;
  private setStatuses;
  /** The one thing being said in the status line, if any. */
  readonly note: Accessor<LspNote | null>;
  private setNote;
  /** Whether files of the task's project are formatted when they are saved. */
  readonly formatOnSave: Accessor<boolean>;
  private setFormat;

  constructor(private options: LspOptions) {
    const [statuses, setStatuses] = createStore<Record<string, LspStatus | undefined>>({});
    this.statuses = statuses;
    this.setStatuses = setStatuses;
    const [note, setNote] = createSignal<LspNote | null>(null);
    this.note = note;
    this.setNote = setNote;
    const [formatOnSave, setFormat] = createSignal(true);
    this.formatOnSave = formatOnSave;
    this.setFormat = setFormat;
    this.stopEvents = core.onEvent((event) => this.onEvent(event));
  }

  /** Where a file stands with its server. Reactive. */
  statusOf(path: string): LspStatus | undefined {
    return this.statuses[path];
  }

  hideNote() {
    clearTimeout(this.noteTimer);
    this.noteKey = null;
    this.setNote(null);
  }

  /** Turns formatting on save on or off for the task's project, in every window. */
  async setFormatOnSave(on: boolean): Promise<void> {
    this.setFormat(on);
    try {
      await core.request('lsp.setFormatOnSave', { projectId: this.options.projectId, on });
    } catch {
      // The core did not take it: show what is still true.
      this.setFormat(!on);
    }
  }

  // ----- the life of a file -----

  /** The editor started holding a file. */
  opened(path: string) {
    const file: FileLink = {
      path,
      language: null,
      server: null,
      uri: '',
      synced: null,
      timer: undefined,
      armed: false,
    };
    this.files.set(path, file);
    void this.attach(file);
  }

  /** The text of a file may have changed. Called often; the server hears of it after a pause. */
  changed(path: string) {
    const file = this.files.get(path);
    if (!file?.server?.alive) return;
    if (this.options.host()?.stateOf(path)?.doc === file.synced) return;
    clearTimeout(file.timer);
    file.timer = setTimeout(() => this.flush(file), SYNC_DELAY);
  }

  /** The file was written to disk. */
  saved(path: string) {
    const file = this.files.get(path);
    if (!file?.server?.alive) return;
    this.flush(file);
    this.send(file.server, { method: 'textDocument/didSave', params: { textDocument: { uri: file.uri } } });
  }

  /** The editor stopped holding a file. */
  closed(path: string) {
    const file = this.files.get(path);
    if (!file) return;
    this.files.delete(path);
    clearTimeout(file.timer);
    this.setStatuses(path, undefined);
    const server = file.server;
    file.server = null;
    if (!server?.alive) return;
    this.send(server, { method: 'textDocument/didClose', params: { textDocument: { uri: file.uri } } });
    // The problems of a file that is not open are nobody's business any more.
    server.problems.delete(path);
    this.publish(server);
  }

  /** The task's editor is going away: every file is closed in its server. */
  dispose() {
    for (const path of [...this.files.keys()]) this.closed(path);
    this.disposed = true;
    this.stopEvents();
    clearTimeout(this.noteTimer);
    clearInterval(this.askAgain);
    for (const waiter of this.waiting.values()) clearTimeout(waiter.timer);
    this.waiting.clear();
    for (const server of this.servers.values()) setProblems(this.options.taskId, `lsp:${server.language}`, []);
    this.servers.clear();
  }

  /**
   * Lets the server tidy a file before it is saved. Never fails and never
   * takes long: when the server cannot do it in about a second, or the text
   * changed meanwhile, the file is left as typed.
   */
  async format(path: string): Promise<void> {
    const file = this.files.get(path);
    const server = file?.server;
    const before = this.options.host()?.stateOf(path);
    if (!file || !server?.alive || !before || !this.formatOnSave()) return;
    if (!server.capabilities?.documentFormattingProvider) return;
    this.flush(file);
    let edits: unknown;
    try {
      edits = await this.request(
        server,
        'textDocument/formatting',
        {
          textDocument: { uri: file.uri },
          options: { tabSize: before.tabSize, insertSpaces: !before.facet(indentUnit).includes('\t') },
        },
        FORMAT_WITHIN,
      );
    } catch {
      return;
    }
    const host = this.options.host();
    const now = host?.stateOf(path);
    // The edits were made for the text as it was when the server was asked.
    if (!host || !now || now.doc !== before.doc || this.files.get(path) !== file) return;
    const changes = changesOf(now.doc, edits);
    if (changes.length > 0) host.change(path, { changes, userEvent: 'format' });
  }

  // ----- servers -----

  private async attach(file: FileLink) {
    const { taskId } = this.options;
    const state = this.options.host()?.stateOf(file.path);
    if (!state || state.doc.length > LONGEST_FILE) return;
    let answer: StartAnswer;
    try {
      answer = await core.request<StartAnswer>('lsp.start', { taskId, path: file.path });
    } catch {
      // Without a server the file is edited as it always was.
      return;
    }
    if (this.disposed || this.files.get(file.path) !== file || answer.state === 'none') return;
    file.language = answer.language;
    // The server was missing and is there now: what was said about it is no longer true.
    if (answer.state !== 'missing' && this.noteKey === `missing:${answer.language}`) this.hideNote();

    if (answer.state === 'missing') {
      this.setStatuses(file.path, {
        state: 'missing',
        name: answer.name,
        formats: false,
        hint: `Errors and completions for ${answer.name} need ${answer.command ?? 'a language server'}. To install it: ${answer.install}`,
      });
      this.sayOnce(`missing:${answer.language}`, true, {
        text: `Errors and completions for ${answer.name} are off: ${answer.command ?? 'its language server'} is not installed. To install it:`,
        command: answer.install,
      });
      this.askAgainLater();
      return;
    }
    if (answer.state === 'failed') {
      this.setStatuses(file.path, { state: 'failed', name: answer.name, formats: false, hint: answer.message });
      this.sayOnce(`failed:${answer.language}`, false, {
        text: `The ${answer.name} language server did not start, so errors and completions are off. ${answer.message}`,
      });
      return;
    }

    this.setFormat(answer.formatOnSave !== false);
    let server = this.servers.get(answer.language);
    if (!server || server.run !== answer.run) {
      if (this.endedRuns.has(answer.run)) return;
      // The core started the server anew without this window hearing that the old one ended.
      if (server) this.ended(server);
      server = {
        language: answer.language,
        name: answer.name,
        run: answer.run,
        root: answer.root,
        capabilities: answer.capabilities ?? {},
        alive: true,
        problems: new Map(),
        python: answer.python,
      };
      this.servers.set(answer.language, server);
      // A server that was started again knows none of the files: the other open ones of its language are given to it too.
      for (const other of this.files.values()) {
        if (other !== file && other.language === answer.language) void this.attach(other);
      }
    }
    if (server.alive) this.link(file, server, answer.languageId);
  }

  /** Opens a file in a server and gives the file's editor what the server can do. */
  private link(file: FileLink, server: Server, languageId: string) {
    if (file.server === server) return;
    const host = this.options.host();
    const state = host?.stateOf(file.path);
    if (!host || !state) return;
    file.server = server;
    file.uri = uriOf(server.root, file.path);
    file.synced = state.doc;
    this.send(server, {
      method: 'textDocument/didOpen',
      params: { textDocument: { uri: file.uri, languageId, version: 1, text: state.doc.toString() } },
    });
    const added = this.extensionsFor(file, server);
    host.change(file.path, {
      effects: file.armed ? this.part.reconfigure(added) : StateEffect.appendConfig.of(this.part.of(added)),
    });
    file.armed = true;
    const python = server.python ? pythonWords(server.python) : null;
    this.setStatuses(file.path, {
      state: 'running',
      name: server.name,
      detail: python?.short,
      formats: Boolean(server.capabilities?.documentFormattingProvider),
      hint: `Errors and completions come from the ${server.name} language server.${python ? ` ${python.sentence}` : ''}`,
    });
  }

  /**
   * A server is gone: its files are edited as files without a server. One that
   * stopped to start again (`restarting`) is said to be on its way back.
   */
  private ended(server: Server, restarting = false) {
    if (!server.alive) return;
    server.alive = false;
    server.held = [...this.files.values()].filter((file) => file.server === server);
    const host = this.options.host();
    for (const file of server.held) {
      clearTimeout(file.timer);
      file.server = null;
      file.synced = null;
      // Taking the server's part out of the editor takes its marks and popups with it.
      if (file.armed && host?.stateOf(file.path)) host.change(file.path, { effects: this.part.reconfigure([]) });
      this.setStatuses(
        file.path,
        restarting
          ? {
              state: 'restarting',
              name: server.name,
              formats: false,
              hint: `The project’s Python changed, so the ${server.name} language server starts again with it.`,
            }
          : {
              state: 'stopped',
              name: server.name,
              formats: false,
              hint: `The ${server.name} language server stopped. It starts again with the next file you open.`,
            },
      );
    }
    for (const [id, waiter] of this.waiting) {
      if (waiter.server !== server) continue;
      clearTimeout(waiter.timer);
      this.waiting.delete(id);
      waiter.reject(new Error('The language server stopped'));
    }
    server.problems.clear();
    this.publish(server);
  }

  private onEvent(event: CoreEvent) {
    const { taskId, projectId } = this.options;
    switch (event.event) {
      case 'lsp.message': {
        if (event.data.taskId !== taskId) return;
        const server = this.servers.get(event.data.language);
        if (server?.alive) this.took(server, event.data.message);
        return;
      }
      case 'lsp.stopped': {
        if (event.data.taskId !== taskId) return;
        this.endedRuns.add(Number(event.data.run));
        const server = this.servers.get(event.data.language);
        if (!server || server.run !== event.data.run) return;
        // A message to the server may have failed first and ended it here already, without a word: what it
        // had open then is what it held. A file closed since is not given to anyone again.
        const held = server.alive
          ? [...this.files.values()].filter((file) => file.server === server)
          : (server.held ?? []).filter((file) => this.files.get(file.path) === file && file.server === null);
        // The core stopped it because the project's Python changed (a venv made or taken away,
        // packages installed): its files go to a new one at once, which uses the Python as it is now.
        if (event.data.reason === 'environment') {
          this.ended(server, true);
          for (const file of held) void this.attach(file);
          return;
        }
        this.ended(server);
        if (event.data.reason === 'crashed' && held.length > 0) {
          this.sayOnce(`stopped:${server.language}:${server.run}`, false, {
            text: `The ${server.name} language server stopped. It starts again with the next file you open.`,
          });
        }
        return;
      }
      case 'lsp.settings':
        if (event.data.projectId === projectId) this.setFormat(event.data.formatOnSave !== false);
        return;
      case 'link.open':
        // The first time is the connection being made. Later it was lost and found again:
        // the core closed this window's files, or is a new core with no servers at all.
        if (this.connected) this.startOver();
        this.connected = true;
        return;
    }
  }

  private startOver() {
    for (const server of this.servers.values()) this.ended(server);
    this.servers.clear();
    for (const file of this.files.values()) void this.attach(file);
  }

  /** One message from a server: an answer to a request of this window, or news about a file. */
  private took(server: Server, message: any) {
    if (typeof message?.method === 'string') {
      if (message.method === 'textDocument/publishDiagnostics') this.gotProblems(server, message.params);
      return;
    }
    const waiter = this.waiting.get(String(message?.id));
    if (!waiter || waiter.server !== server) return;
    this.waiting.delete(String(message.id));
    clearTimeout(waiter.timer);
    if (message.error) waiter.reject(new Error(String(message.error.message ?? 'The language server refused')));
    else waiter.resolve(message.result ?? null);
  }

  private send(server: Server, message: Record<string, unknown>) {
    const { taskId } = this.options;
    core.request('lsp.send', { taskId, language: server.language, message }).catch(() => {
      // The core has no such server any more, or cannot be reached.
      this.ended(server);
    });
  }

  /** Asks a server something and waits for its answer, but not for long. */
  private request(server: Server, method: string, params: unknown, within: number): Promise<any> {
    const id = `${this.tag}:${this.nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        // The server may stop working on what nobody waits for.
        if (server.alive) this.send(server, { method: '$/cancelRequest', params: { id } });
        reject(new Error('The language server took too long'));
      }, within);
      this.waiting.set(id, { server, resolve, reject, timer });
      this.send(server, { id, method, params });
    });
  }

  /** Gives the server the text of a file as it is now, if it does not have it yet. */
  private flush(file: FileLink) {
    clearTimeout(file.timer);
    const server = file.server;
    const doc = this.options.host()?.stateOf(file.path)?.doc;
    if (!server?.alive || !doc || doc === file.synced) return;
    file.synced = doc;
    this.send(server, {
      method: 'textDocument/didChange',
      // The whole text every time: simple, and right whatever happened to the text in between.
      params: { textDocument: { uri: file.uri, version: 0 }, contentChanges: [{ text: doc.toString() }] },
    });
  }

  // ----- problems -----

  private gotProblems(server: Server, params: any) {
    const path = pathInRoot(server.root, String(params?.uri ?? ''));
    const file = path === null ? undefined : this.files.get(path);
    const host = this.options.host();
    const state = file ? host?.stateOf(file.path) : undefined;
    // Servers also speak of files nobody has open here; those are not shown.
    if (!file || file.server !== server || !host || !state) return;
    const found: any[] = Array.isArray(params.diagnostics) ? params.diagnostics : [];
    const doc = state.doc;
    const marks: Diagnostic[] = [];
    const problems: Problem[] = [];
    for (const one of found) {
      const from = offsetAt(doc, one?.range?.start);
      const to = Math.max(from, offsetAt(doc, one?.range?.end));
      const severity = severityOf(one?.severity);
      const message = String(one?.message ?? '');
      const source = typeof one?.source === 'string' && one.source ? one.source : server.name;
      const mark: Diagnostic = { from, to, severity, message, source };
      if (this.mayHaveFixes(file, server)) {
        this.reported.set(mark, one);
        // Under the message, the fixes the server knows for it. They are asked for when the message is shown.
        mark.renderMessage = () => {
          const shown = document.createDocumentFragment();
          shown.append(message, fixesElement(this.fixLoader(file, server, mark)!));
          return shown;
        };
      }
      marks.push(mark);
      // A hint is a suggestion, not a problem: it shows in the code and stays out of the list.
      if (severity === 'hint') continue;
      const line = doc.lineAt(from);
      problems.push({
        path: file.path,
        line: line.number,
        column: from - line.from + 1,
        severity,
        message,
        from: source,
      });
    }
    host.change(file.path, setDiagnostics(state, marks));
    server.problems.set(file.path, problems);
    this.publish(server);
  }

  /** Says what this server knows of the task's problems now. */
  private publish(server: Server) {
    if (this.disposed) return;
    setProblems(this.options.taskId, `lsp:${server.language}`, [...server.problems.values()].flat());
  }

  // ----- what a server adds to the editor of a file -----

  private extensionsFor(file: FileLink, server: Server): Extension {
    const can = server.capabilities ?? {};
    const added: Extension[] = [
      linter(null),
      lintGutter({ markerFilter: (found) => found.filter((one) => one.severity !== 'hint') }),
    ];
    if (can.completionProvider) {
      // The server's completions come first; what the editor offered before is what is left when it has none.
      // An abbreviation is a row of its own before both: the letters of one are seldom a name the server knows.
      // A snippet the user wrote or the project brings stands before the editor's own.
      added.push(
        autocompletion({
          override: [snippetSource, abbreviationSource, (context) => this.complete(file, server, context)],
        }),
      );
    }
    if (can.hoverProvider) {
      added.push(
        hoverTooltip((view, pos) => this.hover(file, server, view, pos), { hoverTime: 350, hideOnChange: true }),
      );
    }
    if (this.mayHaveFixes(file, server)) {
      added.push(
        fixMenu(
          (diagnostic) => this.fixLoader(file, server, diagnostic),
          (text) => this.say({ text }, REMARK_FOR),
        ),
      );
    }
    if (can.definitionProvider) {
      added.push(
        keymap.of([
          {
            key: 'F12',
            run: (view) => {
              void this.goToDefinition(file, server, view.state.selection.main.head);
              return true;
            },
          },
        ]),
        EditorView.domEventHandlers({
          mousedown: (event, view) => {
            if (event.button !== 0 || !(onMac ? event.metaKey : event.ctrlKey)) return false;
            const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
            if (pos === null) return false;
            event.preventDefault();
            void this.goToDefinition(file, server, pos);
            return true;
          },
        }),
      );
    }
    return added;
  }

  /**
   * Whether the problems of a file may have fixes: its server knows some, or the editor does,
   * which fixes an unknown name of Python by importing it.
   */
  private mayHaveFixes(file: FileLink, server: Server): boolean {
    return Boolean(server.capabilities?.codeActionProvider) || file.language === 'python';
  }

  private async complete(file: FileLink, server: Server, context: CompletionContext): Promise<CompletionResult | null> {
    const word = context.matchBefore(/[\w$]+/);
    const alone = word && (word.from === 0 || !/[.\w$]/.test(context.state.sliceDoc(word.from - 1, word.from)));
    // Modules of Python the file does not import yet, and names in them: the server offers one only
    // after it has read its module. The core is asked beside the server, so nobody waits twice.
    const imports = Boolean(alone) && file.language === 'python' && this.mayImport(context, word!.from);
    const [fromServer, modules, names] = await Promise.all([
      this.completeFromServer(file, server, context).catch(() => null),
      imports ? this.modulesToImport(context, word!.from) : [],
      imports ? this.importableNames({ typed: context.state.sliceDoc(word!.from, context.pos) }) : NO_NAMES,
    ]);
    if (context.aborted) return null;
    const used = new Set(names.used);
    const served: Served[] = [];
    for (const option of fromServer?.options ?? []) {
      const module = this.importsFrom.get(option) ?? null;
      served.push({ label: option.label, module });
      if (module === null) continue;
      // The module is said beside the name, so one name from two modules is two rows that can be told
      // apart; and what the project uses stands before the rest.
      option.detail = importDetail(module);
      option.boost = importRank(module, false, used);
      option.sortText = importOrder(option.label, module);
    }
    const rows = imports ? this.namesToImport(file, context, names, served) : [];
    if (!fromServer) {
      if (rows.length + modules.length === 0) return completeAsBefore(context);
      // A list that is whole stays good while the word grows. One that is not (still being made,
      // or cut short) is asked for again at the next letter.
      const whole = names.ready && !names.more;
      return { from: word!.from, options: [...rows, ...modules], validFor: whole ? /^\w*$/ : undefined };
    }
    // Whole blocks (`try` with its `except`) stand beside what the server suggests for a word of its own.
    if (!alone || word.from !== fromServer.from) return fromServer;
    const offered = new Set(fromServer.options.map((option) => option.label));
    return {
      ...fromServer,
      options: [
        ...fromServer.options,
        ...rows,
        ...modules.filter((module) => !offered.has(module.label)),
        ...blocksOf(context.state, true),
      ],
    };
  }

  /**
   * Whether the word being typed may be something to import: at least two letters (one names too
   * much), not in a statement that is itself an import (the server names modules there), and not
   * inside a text or a comment.
   */
  private mayImport(context: CompletionContext, from: number): boolean {
    const { state, pos } = context;
    if (pos - from < 2 || /^\s*(import|from)\s/.test(state.doc.lineAt(pos).text)) return false;
    const inner = syntaxTree(state).resolveInner(pos, -1);
    if (/String|Comment/.test(inner.name)) return false;
    // An import in brackets runs over several lines, and only the first of them begins with `from`.
    for (let node: typeof inner | null = inner; node; node = node.parent) {
      if (node.name === 'ImportStatement') return false;
    }
    return true;
  }

  /** Asks the core for names the task can import: those that begin with what was typed, or one exact name. */
  private importableNames(wanted: { typed: string } | { name: string }): Promise<NamesAnswer> {
    const asked = core
      .request<NamesAnswer>('lsp.pythonNames', { taskId: this.options.taskId, ...wanted })
      .catch(() => NO_NAMES);
    // The core answers at once, from the list it keeps. When it does not (it is away, or busy),
    // the suggestions of the server are not held back for it.
    const late = new Promise<NamesAnswer>((resolve) => setTimeout(() => resolve(NO_NAMES), NAMES_WITHIN));
    return Promise.race([asked, late]);
  }

  /**
   * The names to offer for the word being typed, each with the module it comes from beside it.
   * Taking one writes the name and its import: into the `from … import` the file has for that
   * module, or else on a line of its own under the imports.
   */
  private namesToImport(
    file: FileLink,
    context: CompletionContext,
    names: NamesAnswer,
    served: Served[],
  ): Completion[] {
    const taken = importedNames(context.state.doc.toString());
    const used = new Set(names.used);
    return namesToOffer(names.names, taken, moduleOfPath(file.path), served).map(
      ({ name, module, own }): Completion => ({
        label: name,
        detail: importDetail(module),
        type: kindOfName(name),
        boost: importRank(module, own, used),
        sortText: importOrder(name, module),
        apply: (view, completion, start, end) => {
          const changes = view.state.changes([
            ...nameImport(view.state.doc.toString(), module, name),
            { from: start, to: end, insert: name },
          ]);
          view.dispatch({
            changes,
            selection: { anchor: changes.mapPos(end, 1) },
            userEvent: 'input.complete',
            annotations: pickedCompletion.of(completion),
          });
        },
      }),
    );
  }

  /** What the task can import by name, as the core last listed it. Asked for anew after a while: packages get installed. */
  private importable: { at: number; names: string[]; asking: Promise<string[]> | null } = {
    at: 0,
    names: [],
    asking: null,
  };

  private importableModules(): Promise<string[]> {
    if (Date.now() - this.importable.at < 30_000) return Promise.resolve(this.importable.names);
    this.importable.asking ??= core
      .request<{ modules: string[] }>('lsp.pythonModules', { taskId: this.options.taskId })
      .then(
        (answer) => {
          this.importable = { at: Date.now(), names: answer.modules, asking: null };
          return answer.modules;
        },
        () => {
          // The core is away: what was known still stands, and the next key asks again.
          this.importable.asking = null;
          return this.importable.names;
        },
      );
    return this.importable.asking;
  }

  /** The modules to offer for the word being typed, each with the `import` line it needs. */
  private async modulesToImport(context: CompletionContext, from: number): Promise<Completion[]> {
    const { state, pos } = context;
    const typed = state.sliceDoc(from, pos);
    const names = await this.importableModules();
    const taken = importedNames(state.doc.toString());
    return modulesToOffer(typed, names, taken).map((name): Completion => ({
      label: name,
      detail: 'Auto-import',
      type: 'namespace',
      // After what the server knows of the file itself.
      boost: -10,
      apply: (view, completion, start, end) => {
        const text = view.state.doc.toString();
        const place = importPlace(text);
        const changes = view.state.changes([
          { from: place, insert: importLine(text, place, name) },
          { from: start, to: end, insert: name },
        ]);
        view.dispatch({
          changes,
          selection: { anchor: changes.mapPos(end, 1) },
          userEvent: 'input.complete',
          annotations: pickedCompletion.of(completion),
        });
      },
    }));
  }

  private async completeFromServer(
    file: FileLink,
    server: Server,
    context: CompletionContext,
  ): Promise<CompletionResult | null> {
    if (!server.alive || file.server !== server) return null;
    const { state, pos } = context;
    const word = context.matchBefore(/[\w$]+/);
    const typed = pos > 0 ? state.sliceDoc(pos - 1, pos) : '';
    const triggers: string[] = server.capabilities?.completionProvider?.triggerCharacters ?? [];
    const triggered = triggers.includes(typed);
    if (!context.explicit && !word && !triggered) return null;

    this.flush(file);
    const answer = await this.request(
      server,
      'textDocument/completion',
      {
        textDocument: { uri: file.uri },
        position: positionAt(state.doc, pos),
        context: triggered && !word ? { triggerKind: 2, triggerCharacter: typed } : { triggerKind: 1 },
      },
      COMPLETE_WITHIN,
    );
    const items: any[] = Array.isArray(answer) ? answer : Array.isArray(answer?.items) ? answer.items : [];
    if (items.length === 0) return null;

    const from = word ? word.from : pos;
    const prefix = state.sliceDoc(from, pos);
    // A server that fills a completion in later is asked when the completion is looked at or taken.
    const fillsIn = Boolean(server.capabilities?.completionProvider?.resolveProvider);
    const options: Completion[] = [];
    for (const item of items) {
      const label = String(item?.label ?? '');
      if (label === '') continue;
      const filter = typeof item.filterText === 'string' && item.filterText ? item.filterText : label;
      if (!couldMean(filter, prefix)) continue;
      const edit = item.textEdit;
      const text = String(edit?.newText ?? item.insertText ?? label);
      const editRange = edit?.range ?? edit?.replace;
      const editFrom = editRange ? offsetAt(state.doc, editRange.start) : from;
      const option: Completion = {
        label: filter,
        displayLabel: filter === label ? undefined : label,
        detail: item.labelDetails?.detail ?? (typeof item.detail === 'string' ? item.detail : undefined),
        type: completionType(item.kind),
        sortText: typeof item.sortText === 'string' ? item.sortText : undefined,
        boost: item.preselect ? 10 : undefined,
      };
      // A completion of Python that brings an import: where from is kept, to say it and to tell it from the editor's own.
      const imports = file.language === 'python' ? importedBy(item) : null;
      if (imports) this.importsFrom.set(option, imports);
      const rest = fillsIn ? this.resolver(file, server, item) : null;
      // An edit that starts somewhere else than the typed word replaces from its own start.
      option.apply = (view, completion, _from, to) =>
        this.take(file, view, completion, { text, from: editFrom, to }, { item, base: state.doc }, rest);
      const about = hoverText(item.documentation);
      if (about) option.info = () => proseElement(about.text, about.markdown, 'cm-lsp-info md');
      else if (rest) {
        option.info = async () => {
          const more = hoverText((await rest())?.item?.documentation);
          return more ? proseElement(more.text, more.markdown, 'cm-lsp-info md') : null;
        };
      }
      options.push(option);
    }
    // Nothing of the server's fits what was typed: the editor's own completions get their turn.
    if (options.length === 0) return null;
    return { from, options, validFor: answer?.isIncomplete ? undefined : /^[\w$]*$/ };
  }

  /**
   * Asks the server for the rest of a completion: its documentation, and the
   * edits it makes elsewhere in the file, such as the import of what it names.
   * Asked once, however often it is wanted. The server is given the text as it
   * is first, so what it answers is known to be about that text.
   */
  private resolver(file: FileLink, server: Server, item: unknown): () => Promise<Resolved> {
    let asked: Promise<Resolved> | undefined;
    return () =>
      (asked ??= (async () => {
        if (!server.alive || file.server !== server) return null;
        this.flush(file);
        const base = this.options.host()?.stateOf(file.path)?.doc;
        if (!base) return null;
        try {
          const more = await this.request(server, 'completionItem/resolve', item, RESOLVE_WITHIN);
          return more ? { item: more, base } : null;
        } catch {
          return null;
        }
      })());
  }

  /**
   * Takes a completion: writes its text, and with it what the completion
   * changes elsewhere in the file. That is how a name that is not imported
   * yet gets its import. Edits the server sent along go in with the text, as
   * one step to undo; edits it has to be asked for follow as soon as it answers.
   */
  private take(
    file: FileLink,
    view: EditorView,
    completion: Completion,
    insert: { text: string; from: number; to: number },
    sent: { item: any; base: Text },
    rest: (() => Promise<Resolved>) | null,
  ) {
    const written = { from: insert.from, to: insert.to };
    const elsewhere = (edits: unknown, base: Text, now: Text): Change[] =>
      // An edit that reaches into the word being written is the completion itself, said twice.
      carried(base, now, changesOf(base, edits)).filter((one) => one.to <= written.from || one.from >= written.to);
    const doc = view.state.doc;
    const along = elsewhere(sent.item?.additionalTextEdits, sent.base, doc);
    // Asked before the text is written, so the answer is about the text as it is now.
    const later = along.length === 0 && rest ? rest() : null;
    view.dispatch(
      // The other edits first: where one of them meets the completion, as an import on the first
      // line of a file does with a name typed there, it goes in front of the completion.
      // Marked as part of the completion: a fold these edits land in, such as folded imports, opens for them.
      ...(along.length > 0 ? [{ changes: along, userEvent: 'input.complete' }] : []),
      {
        ...insertCompletionText(view.state, insert.text, insert.from, insert.to),
        annotations: pickedCompletion.of(completion),
      },
    );
    if (!later) return;
    // Where the completion stands once it is written, to keep the server's other edits out of it.
    written.to = insert.from + insert.text.length;
    void later.then((resolved) => {
      const host = this.options.host();
      const now = host?.stateOf(file.path);
      if (!resolved || !host || !now || this.files.get(file.path) !== file) return;
      const changes = elsewhere(resolved.item?.additionalTextEdits, resolved.base, now.doc);
      if (changes.length > 0) host.change(file.path, { changes, userEvent: 'input.complete' });
    });
  }

  /**
   * The way to load the fixes of a problem shown in the code, or `null` when
   * the server was not the one that reported it. The server is asked once per
   * problem; a problem is reported anew whenever the text changes.
   */
  private fixLoader(file: FileLink, server: Server, diagnostic: Diagnostic): FixLoader | null {
    const reported = this.reported.get(diagnostic);
    if (!reported) return null;
    return () => {
      let asked = this.fixes.get(diagnostic);
      if (!asked) {
        asked = this.findFixes(file, server, reported).catch(() => []);
        this.fixes.set(diagnostic, asked);
      }
      return asked;
    };
  }

  private async findFixes(file: FileLink, server: Server, reported: any): Promise<OfferedFix[]> {
    if (!server.alive || file.server !== server) return [];
    this.flush(file);
    const base = this.options.host()?.stateOf(file.path)?.doc;
    if (!base) return [];
    const [fromServer, imports] = await Promise.all([
      // A server that fails to answer does not take the editor's own fixes with it.
      this.serverFixes(file, server, reported, base).catch(() => []),
      file.language === 'python' ? this.importFixes(file, reported) : [],
    ]);
    return [...fromServer, ...imports];
  }

  /** The fixes the server knows for a problem it reported. None from a server that knows no fixes. */
  private async serverFixes(file: FileLink, server: Server, reported: any, base: Text): Promise<OfferedFix[]> {
    if (!server.capabilities?.codeActionProvider) return [];
    const answer = await this.request(
      server,
      'textDocument/codeAction',
      {
        textDocument: { uri: file.uri },
        range: reported.range,
        // The problem goes back as it came: servers find their fixes by what they wrote into it.
        context: { diagnostics: [reported], only: ['quickfix'], triggerKind: 1 },
      },
      FIXES_WITHIN,
    );
    return fixesOf(answer, (uri) => sameAddress(uri, file.uri)).map((fix) => ({
      title: fix.title,
      blocked: fix.elsewhere ? ELSEWHERE : null,
      apply: () => void this.applyFix(file, server, fix, base),
    }));
  }

  /**
   * The fixes of a name of Python the server calls unknown: one for every module the core lists
   * the name in. Pyright itself knows no fix for such a name.
   */
  private async importFixes(file: FileLink, reported: any): Promise<OfferedFix[]> {
    const name = undefinedName(String(reported?.message ?? ''));
    if (!name) return [];
    let answer = await this.importableNames({ name });
    // The list is still being made. That takes a moment, and the fixes of a problem are asked for only once.
    for (let tries = 1; !answer.ready && tries < NAMES_TRIES && !this.disposed; tries++) {
      await new Promise((resolve) => setTimeout(resolve, NAMES_WAIT));
      answer = await this.importableNames({ name });
    }
    const text = this.options.host()?.stateOf(file.path)?.doc.toString() ?? '';
    return namesToOffer(answer.names, importedNames(text), moduleOfPath(file.path), []).map(({ module }) => ({
      title: importTitle(name, module),
      blocked: null,
      apply: () => this.applyImport(file, module, name),
    }));
  }

  /** Carries the import of a name out, in the text as it is now. */
  private applyImport(file: FileLink, module: string, name: string) {
    const host = this.options.host();
    const now = host?.stateOf(file.path);
    if (!host || !now || this.files.get(file.path) !== file) return;
    const changes = nameImport(now.doc.toString(), module, name);
    if (changes.length === 0) {
      this.say(
        { text: `“${importTitle(name, module)}” changes nothing in this file, so nothing was done.` },
        REMARK_FOR,
      );
      return;
    }
    host.change(file.path, { changes, userEvent: 'input.fix' });
    // The press on the fix took the keyboard; typing goes on in the code.
    host.focus?.();
  }

  /** Carries a fix out: its edits go into the open file, as if they were typed. `base` is the text it was made for. */
  private async applyFix(file: FileLink, server: Server, fix: Fix, base: Text): Promise<void> {
    let edits = fix.edits;
    if (edits === null) {
      // The server said what the fix is called and kept the edits until somebody wants them.
      let filled: any;
      try {
        filled = await this.request(server, 'codeAction/resolve', fix.raw, FIXES_WITHIN);
      } catch {
        filled = null;
      }
      const found = editsOfFile(filled?.edit, (uri) => sameAddress(uri, file.uri));
      if (found.elsewhere) return this.say({ text: ELSEWHERE }, REMARK_FOR);
      edits = found.edits;
    }
    const host = this.options.host();
    const now = host?.stateOf(file.path);
    if (!host || !now || this.files.get(file.path) !== file) return;
    const changes = now.doc === base ? changesOf(base, edits) : [];
    if (changes.length === 0) {
      this.say(
        {
          text:
            now.doc === base
              ? `“${fix.title}” changes nothing in this file, so nothing was done.`
              : 'The file changed since this fix was offered, so it was not applied. Point at the problem again.',
        },
        REMARK_FOR,
      );
      return;
    }
    host.change(file.path, { changes, userEvent: 'input.fix' });
    // The press on the fix took the keyboard; typing goes on in the code.
    host.focus?.();
  }

  private async hover(file: FileLink, server: Server, view: EditorView, pos: number): Promise<Tooltip | null> {
    if (!server.alive || file.server !== server) return null;
    const doc = view.state.doc;
    this.flush(file);
    let answer: any;
    try {
      answer = await this.request(
        server,
        'textDocument/hover',
        { textDocument: { uri: file.uri }, position: positionAt(doc, pos) },
        HOVER_WITHIN,
      );
    } catch {
      return null;
    }
    const about = hoverText(answer?.contents);
    // An answer for a text that has changed since would point at the wrong place.
    if (!about || view.state.doc !== doc) return null;
    const from = answer.range ? offsetAt(doc, answer.range.start) : pos;
    const to = answer.range ? Math.max(from, offsetAt(doc, answer.range.end)) : pos;
    // Where the name is defined is asked for beside the note, and joins it when the answer is there.
    const defined = this.definedAt(file, server, view.state, pos);
    return {
      pos: from,
      end: to,
      // Under the name: the lines above it, which lead up to it, stay in view.
      above: false,
      create: (shown) => {
        const dom = proseElement(about.text, about.markdown, 'cm-lsp-hover md');
        // The signature in the colours of the code it is about.
        colourBlocks(dom, shown.state);
        void defined.then((place) => {
          if (place && !this.disposed) dom.append(this.definedElement(place, file, shown));
        });
        return { dom };
      },
    };
  }

  /**
   * Where the name at `pos` is defined and what that line says, for the note over the name. `null`
   * where the server does not know, and for a name that is pointed at in the very line that defines it:
   * that line is before the reader's eyes already.
   */
  private async definedAt(file: FileLink, server: Server, state: EditorState, pos: number): Promise<Defined | null> {
    // A server that does not say where things are defined is not asked.
    if (!server.capabilities?.definitionProvider) return null;
    let answer: unknown;
    try {
      answer = await this.request(
        server,
        'textDocument/definition',
        { textDocument: { uri: file.uri }, position: positionAt(state.doc, pos) },
        DEFINITION_WITHIN,
      );
    } catch {
      return null;
    }
    const place = firstLocation(answer);
    if (!place || this.disposed) return null;
    const path = pathInRoot(server.root, place.uri);
    if (path === null) {
      // Outside the task's folder: said, by the end of its address, and not offered to be opened.
      const parts = decodeURIComponent(place.uri.replace(/^[a-z]+:\/\//i, ''))
        .split('/')
        .filter(Boolean);
      return { path: null, shown: parts.slice(-3).join('/'), line: place.line, column: place.character, text: '' };
    }
    if (path === file.path && place.line === state.doc.lineAt(pos).number - 1) return null;
    let text = '';
    try {
      const open = this.options.host()?.stateOf(path);
      const lines = open ? null : ((await this.options.read?.(path)) ?? '').split(/\r\n?|\n/);
      text = (
        open ? (place.line < open.doc.lines ? open.doc.line(place.line + 1).text : '') : (lines?.[place.line] ?? '')
      ).trim();
    } catch {
      // The file could not be read: the place alone is shown.
    }
    if (text.length > DEFINED_LINE_MOST) text = `${text.slice(0, DEFINED_LINE_MOST)}…`;
    return { path, shown: `${path}:${place.line + 1}`, line: place.line, column: place.character, text };
  }

  /** The part of the note that says where a name is defined: the place, to press, and the line that defines it. */
  private definedElement(place: Defined, file: FileLink, view: EditorView): HTMLElement {
    const part = document.createElement('div');
    part.className = 'cm-lsp-defined';
    if (place.path === null) {
      const where = document.createElement('span');
      where.className = 'cm-lsp-place';
      where.textContent = `Defined outside this task’s folder, in ${place.shown}`;
      part.append(where);
      return part;
    }
    const path = place.path;
    const where = document.createElement('a');
    where.className = 'cm-lsp-place';
    where.href = '#';
    where.textContent = place.shown;
    where.title = 'Go to where it is defined';
    where.setAttribute('aria-label', `Go to where it is defined: ${place.shown}`);
    where.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.options.open(path, place.line + 1, place.column + 1);
    });
    part.append(where);
    if (place.text !== '') {
      const line = document.createElement('code');
      line.className = 'cm-lsp-line';
      // In the colours of the code, where the line is in the language of the file the note is over.
      const ending = (name: string) => name.slice(name.lastIndexOf('.') + 1);
      if (ending(path) === ending(file.path)) line.append(coloured(place.text, view.state));
      else line.textContent = place.text;
      part.append(line);
    }
    return part;
  }

  private async goToDefinition(file: FileLink, server: Server, pos: number): Promise<void> {
    const state = this.options.host()?.stateOf(file.path);
    if (!state || !server.alive || file.server !== server) return;
    this.flush(file);
    let answer: unknown;
    try {
      answer = await this.request(
        server,
        'textDocument/definition',
        { textDocument: { uri: file.uri }, position: positionAt(state.doc, pos) },
        DEFINITION_WITHIN,
      );
    } catch {
      return;
    }
    const place = firstLocation(answer);
    if (!place || this.disposed) return;
    const path = pathInRoot(server.root, place.uri);
    if (path === null) {
      this.say({ text: 'That is defined outside this task’s folder, so it is not opened here.' }, REMARK_FOR);
      return;
    }
    this.options.open(path, place.line + 1, place.character + 1);
  }

  // ----- talking to the user -----

  /**
   * Asks the core again, now and then, for every file whose server is not
   * installed. Installing it is something the user does elsewhere, in a
   * terminal; nothing tells the editor when it is done.
   */
  private askAgainLater() {
    if (this.askAgain !== undefined) return;
    this.askAgain = setInterval(() => {
      const waiting = [...this.files.values()].filter((file) => this.statuses[file.path]?.state === 'missing');
      if (this.disposed || waiting.length === 0) {
        clearInterval(this.askAgain);
        this.askAgain = undefined;
        return;
      }
      // Nobody is looking: the question can wait until they are.
      if (document.hidden) return;
      for (const file of waiting) void this.attach(file);
    }, ASK_AGAIN_EVERY);
  }

  private say(note: LspNote, forMs?: number, key: string | null = null) {
    clearTimeout(this.noteTimer);
    this.noteKey = key;
    this.setNote(note);
    if (forMs) this.noteTimer = setTimeout(() => this.setNote(null), forMs);
  }

  /** Says something once. `everywhere` keeps it to once in this browser, not just in this visit. */
  private sayOnce(key: string, everywhere: boolean, note: LspNote) {
    if (this.saidHere.has(key) || (everywhere && alreadyTold(key))) return;
    this.saidHere.add(key);
    if (everywhere) rememberTold(key);
    this.say(note, undefined, key);
  }
}

/**
 * The completions the editor offered before a server was there: what the
 * file's language pack knows, such as the words of the file itself. They are
 * asked when the server has nothing for what was typed.
 */
async function completeAsBefore(context: CompletionContext): Promise<CompletionResult | null> {
  const known = context.state.languageDataAt<CompletionSource | readonly (string | Completion)[]>(
    'autocomplete',
    context.pos,
  );
  const sources = known
    // Abbreviations and snippets are asked beside the server already: asked here again, one would be offered twice.
    .filter((one) => one !== abbreviationSource && one !== snippetSource)
    .map((one) => (typeof one === 'function' ? one : completeFromList(one)));
  const results = (
    await Promise.all(sources.map((source) => Promise.resolve(source(context)).catch(() => null)))
  ).filter((result) => result !== null);
  const first = results[0];
  if (!first || results.length === 1) return first ?? null;
  // Several lists that start at the same place are shown as one, as the editor does by itself.
  const together = results.filter((result) => result.from === first.from);
  return { from: first.from, options: together.flatMap((result) => [...result.options]) };
}
