import { Deploys } from '../components/Deploys';
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Switch,
  untrack,
  type JSX,
} from 'solid-js';
import { createStore, unwrap } from 'solid-js/store';
import { createKept } from '../core/kept';
import { Icon, clock } from '../components/bits';
import { kindsNotThere, type OptionalKind } from '../core/previewKinds';
import { showMenu } from '../menus/show';
import { addPictures, pictureCount } from '../components/Pictures';
import { ApiView } from '../components/PreviewApi';
import { MetricsView } from '../components/PreviewMetrics';
import { DatabaseView } from '../components/PreviewDatabase';
import { DeviceFrame, type DeviceMirror } from '../components/PreviewDeviceFrame';
import { AddDevices, DevicesBar, OrderPanel, SetsBox, type FrameInfo } from '../components/PreviewDevicesBar';
import { createGate, Handle, MoreMenu } from '../components/PreviewFrames';
import { EmailsView } from '../components/PreviewEmails';
import { NotThere } from '../components/PreviewNotThere';
import { InfraView } from '../components/PreviewInfra';
import { PackageView } from '../components/PreviewPackage';
import { JobsView } from '../components/PreviewJobs';
import { PerfView } from '../components/PreviewPerf';
import { createSeo, SeoPanel, type SeoFrame } from '../components/PreviewSeo';
import { createSpeed, SpeedMarks, SpeedPanel, type SpeedFrame } from '../components/PreviewVitals';
import { ScreenRequests } from '../components/ScreenRequests';
import { core, type CoreEvent } from '../core/client';
import { MAX_PICTURES } from '../core/pictures';
import { isFailed, keepSame, readRequests, type PageRequest } from '../core/screen';
import {
  deviceBox,
  frameWidth,
  layoutAll,
  moved,
  movedBy,
  noArrangement,
  placed,
  PLACEHOLDER,
  pollEvery,
  readArrangement,
  readKey,
  readShownDevices,
  shownOf,
  statesLine,
  widthKey,
  widthName,
  type Arrangement,
  type Box,
  type DeviceSet,
  type Fit,
  type FrameKey,
  type ShownDevice,
} from '../core/devices';
import {
  actionWords,
  ANSWER_WITHIN_MS,
  DEVICE_ANSWER_WITHIN_MS,
  HISTORY,
  nativeWords,
  readAction,
  standingLine,
  stepLine,
  type Answer,
  type MirrorStep,
  type MirrorWay,
  type NativeAction,
} from '../core/mirror';
import { seoBadge } from '../core/seo';
import { speedBadge } from '../core/vitals';
import {
  BEZEL,
  cornerRadius,
  deviceName,
  type Device,
  type DeviceKind,
  type Devices,
  type DeviceShows,
  frameLabel,
  FROM_PAGE,
  joinAddress,
  markLabel,
  MAX_SHOT_HEIGHT,
  parseWidth,
  PRESET_WIDTHS,
  readDevices,
  readElement,
  readSettings,
  readShots,
  readThemeReport,
  scaleLabel,
  shotDone,
  shotName,
  shotPlan,
  shotRefusal,
  shotWords,
  splitAddress,
  themeNote,
  themeOf,
  TO_PAGE,
  defaultSettings,
  MAX_WIDTH,
  MIN_WIDTH,
  type PreviewSettings,
  type Theme,
  type ThemeReport,
} from '../core/preview';
import { addDrawing, parentAsked, pointedOf, setLive, setPicked, setShooter } from '../core/previewState';
import { agentOf, isByHand, runStart, runState, type RunState, type Task } from '../core/store';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const two = (n: number) => String(n).padStart(2, '0');
/** "14:32:07": what the Mirror did is told to the second. */
const toTheSecond = (at: number) => {
  const date = new Date(at);
  return `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
};

type Relay = { port: number; target: string };
type Tool = 'none' | 'pick' | 'draw';
type Kind = 'app' | 'api' | 'db' | 'jobs' | 'infra' | 'emails' | 'perf' | 'package' | 'metrics';

/** What is known about the page in one frame. */
type FrameState = {
  /** The page's script has spoken since the page loaded. */
  ready: boolean;
  /** How many pages of this frame have said "ready"; a new one means a new page to set up. */
  loads: number;
  /** A page loaded and its script does not answer: our tools do not work in it. */
  silent: boolean;
  /** How many times a page of this frame answered "here" to being asked after a load. */
  answers: number;
  /** The page keeps itself fresh, so it is not reloaded for it. */
  hot: boolean;
  /** The relay's own page is shown instead of the app, and why. */
  problem: string | null;
  /** The page of the app the frame is on, as the page's script says. `null` until it has. */
  path: string | null;
  report: ThemeReport | null;
  /** Whether the picked element was found in this frame. `null` before the page has said. */
  found: boolean | null;
};

const freshFrame = (): FrameState => ({
  ready: false,
  loads: 0,
  silent: false,
  answers: 0,
  hot: false,
  problem: null,
  path: null,
  report: null,
  found: null,
});

/**
 * The relay listens on 127.0.0.1. A frame is given the name this window itself goes by,
 * so the page in it counts as the same site as the interface and keeps its cookies.
 */
const frameHost = location.hostname === 'localhost' ? 'localhost' : '127.0.0.1';

const Sun = () => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    stroke-linecap="round"
    aria-hidden="true"
  >
    <circle cx="8" cy="8" r="3" />
    <path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1" />
  </svg>
);
const Moon = () => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M13 9.5A5.5 5.5 0 0 1 6.5 3a5.5 5.5 0 1 0 6.5 6.5z" />
  </svg>
);
const ReloadIcon = () => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M13 8a5 5 0 1 1-1.5-3.6" />
    <path d="M13 2.5v3h-3" />
  </svg>
);
/** An icon of the tools on the rail: drawn in lines, as wide as a word under it needs. */
const Glyph = (props: { children: JSX.Element }) => (
  <svg
    width="16"
    height="16"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    {props.children}
  </svg>
);
/** The panels the tools open under the frames, one at a time. */
type Drawer = 'requests' | 'seo' | 'speed';

/**
 * The Preview view of a task: the running app in several frames side by side,
 * one per chosen width, each in the theme it was asked to show. The page comes
 * through a relay of the core, which adds the script that sets the theme, picks
 * elements and draws; this view talks to that script in messages between windows.
 */
export function PreviewView(props: { task: Task }): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- this component is made anew for each task, so the id never changes under it
  const taskId = props.task.info.id;
  const [settings, setSettings] = createStore<PreviewSettings>(defaultSettings());
  /**
   * The settings were read from the core. Nothing is shown and nothing can be chosen before that:
   * a choice made earlier would be overwritten by what was stored.
   */
  const [loaded, setLoaded] = createSignal(false);
  // What ran last time is there at once; it is asked anew behind that. The way to the page is not kept:
  // it is closed when this view goes, and opened anew when it comes.
  const [run, setRun] = createKept<RunState | null>(`task:${taskId}:preview.run`, null);
  /** The way to the page. `leadsTo` is the app it was opened for, as the address names it. */
  const [relay, setRelay] = createSignal<(Relay & { leadsTo: string }) | null>(null);
  const [problem, setProblem] = createSignal<string | null>(null);
  // What was looked at last is what opens next: a task on a service is not looked at as a page.
  const [kind, setKind] = createKept<Kind>(`task:${taskId}:preview.kind`, 'app');
  /** Whether what is on show is data of the task's service or files of its project, not a screen of its app. */
  const isData = () => kind() !== 'app';
  /** Whether a page is on show: the App kind, with a browser width on the screen. */
  const webOn = () => !isData() && settings.widths.length > 0;
  /** The keys of the devices on the screen, in the order they were put there. Strings, so their frames stay. */
  const deviceKeys = createMemo(() => (isData() ? [] : settings.devices.map((device) => device.key)), [] as string[], {
    equals: (a, b) => a.join(' ') === b.join(' '),
  });
  const deviceOf = (key: FrameKey) => settings.devices.find((device) => device.key === key) ?? null;
  /**
   * Whether the project builds something or has a benchmark: Perf is offered only then. It is asked
   * when the view opens and when the core is reached anew: a build script does not come and go.
   */
  const [hasPerf, setHasPerf] = createKept<boolean>(`task:${taskId}:preview.perf`, false);
  onMount(() => {
    const loadPerf = () => {
      core
        .request<{ has: boolean }>('perf.has', { taskId })
        .then((answer) => setHasPerf(answer.has))
        // An older core that measures nothing: the kind is not offered.
        .catch(() => {});
    };
    loadPerf();
    onCleanup(core.onEvent((event) => event.event === 'link.open' && loadPerf()));
  });
  /**
   * Whether the project has infrastructure files: Infra is offered only then. What was true at the
   * last look is there at once; it is asked anew behind that.
   */
  const [hasInfra, setHasInfra] = createKept<boolean>(`task:${taskId}:preview.infra`, false);
  const loadInfra = () => {
    core
      .request<{ has: boolean }>('infra.has', { taskId })
      .then((answer) => setHasInfra(answer.has))
      // An older core that knows no infrastructure: the kind is not offered.
      .catch(() => {});
  };
  /** Whether the project has templates of emails: Emails is offered only then, the same way. */
  const [hasEmails, setHasEmails] = createKept<boolean>(`task:${taskId}:preview.emails`, false);
  const loadEmails = () => {
    core
      .request<{ has: boolean }>('emails.has', { taskId })
      .then((answer) => setHasEmails(answer.has))
      // An older core that knows no emails: the kind is not offered.
      .catch(() => {});
  };
  const [tool, setTool] = createSignal<Tool>('none');
  /**
   * Whether there is a package to look at: the README has examples to run, or the task changed what
   * the code hands out. Asked when the view opens, and again a moment after the task's files change.
   */
  const [hasPackage, setHasPackage] = createKept<boolean>(`task:${taskId}:preview.package`, false);
  onMount(() => {
    const loadPackage = () => {
      core
        .request<{ has: boolean }>('package.has', { taskId })
        .then((answer) => setHasPackage(answer.has))
        // An older core that reads no package: the kind is not offered.
        .catch(() => {});
    };
    loadPackage();
    let soon: ReturnType<typeof setTimeout> | undefined;
    const stop = core.onEvent((event) => {
      if (event.event === 'link.open') loadPackage();
      if (event.data?.taskId !== taskId) return;
      if (event.event === 'files.changed' || event.event === 'git.changed') {
        clearTimeout(soon);
        soon = setTimeout(loadPackage, 1500);
      }
    });
    onCleanup(() => {
      stop();
      clearTimeout(soon);
    });
  });
  /** The kinds this project has nothing for: they are not among the kinds, and are listed in a menu at their end. */
  const missing = () =>
    kindsNotThere({
      metrics: hasMetrics(),
      package: hasPackage(),
      perf: hasPerf(),
      infra: hasInfra(),
      emails: hasEmails(),
    });
  /** The kind on show, when the project has nothing for it: what stands in its place then says why. */
  const absent = () => missing().find((one) => one.kind === kind());
  /** What says that a kind is there now: a command was named for it. */
  const nowThere: Record<OptionalKind, () => void> = {
    metrics: () => setHasMetrics(true),
    package: () => setHasPackage(true),
    perf: () => setHasPerf(true),
    infra: () => setHasInfra(true),
    emails: () => setHasEmails(true),
  };
  /** Opens the list of the kinds that are not there, under its button. Picking one shows what it waits for. */
  const showMissing = (event: MouseEvent & { currentTarget: HTMLButtonElement }) => {
    const box = event.currentTarget.getBoundingClientRect();
    showMenu(
      event,
      missing()
        .filter((one) => one.kind !== kind())
        .map((one) => ({ group: 'open' as const, label: one.name, run: () => setKind(one.kind) })),
      'Kinds of preview this project has nothing for yet',
      { plain: true, at: { x: box.left, y: box.bottom + 4 } },
    );
  };
  const [widthProblem, setWidthProblem] = createSignal<string | null>(null);
  /** Which of the panels of the Devices bar is open: Add devices, Sets, or the Order beside the frames. */
  const [addOpen, setAddOpen] = createSignal(false);
  const [setsOpen, setSetsOpen] = createSignal(false);
  const [orderOpen, setOrderOpen] = createSignal(false);
  /** How the frames are fitted to the stage, and the one shown when they are shown one at a time. */
  const [fit, setFit] = createKept<Fit>(`task:${taskId}:preview.fit`, 'all');
  const [focus, setFocus] = createKept<FrameKey | null>(`task:${taskId}:preview.focus`, null);
  /** Whether a set that is shown takes the place of what is on the screen, or is added to it. */
  const [setMode, setSetMode] = createKept<'replace' | 'add'>(`task:${taskId}:preview.setMode`, 'replace');
  const [starting, setStarting] = createSignal<string | null>(null);
  /**
   * Whether there are numbers to look at: the project keeps a file of metrics, or the task touched a
   * table. Asked when the view opens, and again a moment after the task's files change.
   */
  const [hasMetrics, setHasMetrics] = createKept<boolean>(`task:${taskId}:preview.metrics`, false);
  onMount(() => {
    const loadMetrics = () => {
      core
        .request<{ has: boolean }>('metrics.has', { taskId })
        .then((answer) => setHasMetrics(answer.has))
        // An older core that reads no metrics: the kind is not offered.
        .catch(() => {});
    };
    loadMetrics();
    let soon: ReturnType<typeof setTimeout> | undefined;
    const stop = core.onEvent((event) => {
      if (event.event === 'link.open') loadMetrics();
      if (event.data?.taskId !== taskId) return;
      if (event.event === 'files.changed' || event.event === 'git.changed') {
        clearTimeout(soon);
        soon = setTimeout(loadMetrics, 1500);
      }
    });
    onCleanup(() => {
      stop();
      clearTimeout(soon);
    });
  });
  const [reloadedAt, setReloadedAt] = createSignal<number | null>(null);
  /** What the core said about the browser screenshots are taken with. `null` until it has. */
  const [shotTool, setShotTool] = createSignal<{ browser: string | null; needs: string | null } | null>(null);
  const [shooting, setShooting] = createSignal(false);
  /** What the last screenshot came to, said next to the tools for as long as nothing has changed since (`when`). */
  const [shotSaid, setShotSaid] = createSignal<{ text: string; failed: boolean; when: string } | null>(null);
  /** Goes up with each press of Reload: the address is opened on the devices again. */
  const [deviceReloads, setDeviceReloads] = createSignal(0);
  // What each device shows, by its key: the address of the app that runs here, or an app the task built for it.
  const [deviceShows, setDeviceShows] = createKept<Record<string, DeviceShows>>(
    `task:${taskId}:preview.deviceShows`,
    {},
  );
  const showsOf = (key: FrameKey): DeviceShows => deviceShows()[key] ?? 'address';
  /** Whether a device on show takes the address, and whether one takes a build: Reload does for each what is its. */
  const addressOnDevice = () => deviceKeys().some((key) => showsOf(key) === 'address' && deviceOf(key)?.browser);
  const buildOnDevice = () => deviceKeys().some((key) => showsOf(key) === 'build');
  /** What the core found of each kind of device. `null` until it was asked. */
  const [lists, setLists] = createSignal<{ ios: Devices | null; android: Devices | null }>({
    ios: null,
    android: null,
  });
  /** Devices that were just put on the screen: one of them that is off is started at once. */
  const [justAdded, setJustAdded] = createSignal<FrameKey[]>([]);
  /** The size of each device's screen in its own points, as its last picture said. */
  const [points, setPoints] = createStore<Record<string, [number, number] | null>>({});
  /** How each device on the screen stands as its frame knows it: running once shown, starting while it starts. */
  const [live, setLive_] = createStore<Record<string, 'running' | 'starting' | null>>({});
  /** The frames that are in view, by key: only their devices are asked for pictures. */
  const [inView, setInView] = createStore<Record<string, boolean>>({});
  /** How the frames of the project stand: their order, the one pinned, the hidden ones, the sets. */
  const [arrangement, setArrangement] = createSignal<Arrangement>(noArrangement());
  /** The pictures of all devices pass one gate: only so many are on their way at once. */
  const gate = createGate();
  const [stage, setStage] = createSignal({ width: 0, height: 0 });
  /** Counts the times the core was reached anew, so the relay is asked for again after a restart. */
  const [links, setLinks] = createSignal(0);
  const [frames, setFrames] = createStore<Record<string, FrameState>>({});
  const iframes = new Map<number, HTMLIFrameElement>();
  // The room the page has: the whole stage, or what the devices beside it leave. The page's part of
  // the stage comes and goes with "Web", so it is watched from the moment it is drawn.
  const stageWatch = new ResizeObserver((entries) => {
    const box = entries[entries.length - 1]?.contentRect;
    if (box) setStage({ width: Math.floor(box.width), height: Math.floor(box.height) });
  });
  const watchStage = (el: HTMLDivElement) => {
    stageWatch.disconnect();
    stageWatch.observe(el);
  };
  onCleanup(() => stageWatch.disconnect());
  /** The element of each frame, by key: to find where a dragged one lands, and to bring one into view. */
  const frameEls = new Map<FrameKey, HTMLElement>();
  const viewWatch = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const key = (entry.target as HTMLElement).dataset.key;
      if (key) setInView(key, entry.isIntersecting);
    }
  });
  onCleanup(() => viewWatch.disconnect());
  const frameRef = (key: FrameKey) => (el: HTMLElement) => {
    frameEls.set(key, el);
    viewWatch.observe(el);
    onCleanup(() => {
      viewWatch.unobserve(el);
      if (frameEls.get(key) === el) frameEls.delete(key);
    });
  };

  // ----- what is remembered -----

  // Sent at once, not a moment later: the window may be closed or loaded anew right after a choice.
  const remember = () => {
    void core.request('preview.remember', { taskId, settings: unwrap(settings) }).catch(() => {});
  };
  const update = (change: Partial<PreviewSettings>) => {
    setSettings(change);
    remember();
  };

  // ----- the address -----

  const loadRun = async () => {
    try {
      setRun(await runState(taskId));
    } catch {
      // Without the run state the address can still be typed by hand.
    }
  };
  const commands = () => run()?.services.filter((service) => service.kind === 'command') ?? [];
  /** Where the task's own dev server serves, as the Run tab knows it. */
  const served = () => commands().find((service) => service.state === 'running' && service.address)?.address ?? null;
  /** A dev script that is up and has not yet said where it serves. */
  const waiting = () => commands().find((service) => service.state === 'running' && !service.address) ?? null;
  const address = () => settings.address ?? served();
  /** Every address a service of the task answers at, for the views that ask a service and not a page. */
  const serving = createMemo(
    () =>
      (run()?.services ?? [])
        .filter((service) => service.state === 'running' && service.address && service.web)
        .map((service) => service.address!),
    [] as string[],
    { equals: (a, b) => a.join(' ') === b.join(' ') },
  );
  const parts = createMemo(() => {
    const now = address();
    return now ? splitAddress(now) : null;
  });
  const target = () => parts()?.target ?? null;

  let asked = 0;
  createEffect(
    on([loaded, target, links], ([isLoaded, wanted]) => {
      const mine = ++asked;
      if (!isLoaded) return;
      if (!wanted) {
        setRelay(null);
        setProblem(null);
        return;
      }
      core
        .request<Relay>('preview.open', { taskId, target: wanted, origin: location.origin })
        .then((opened) => {
          if (mine !== asked) return;
          setRelay({ ...opened, leadsTo: wanted });
          setProblem(null);
        })
        .catch((error) => {
          if (mine !== asked) return;
          setRelay(null);
          setProblem(message(error));
        });
    }),
  );

  const origin = () => (relay() ? `http://${frameHost}:${relay()!.port}` : null);
  /**
   * What the frames load. An address of another app is typed at once, and the relay leads there a moment later:
   * until it does the frames stay on what they show, or they would ask the old app for a page of the new one.
   */
  const pageUrl = createMemo<string | null>((before) => {
    const [at, now] = [origin(), parts()];
    if (!at || !now) return null;
    return relay()!.leadsTo === now.target ? at + now.path : before;
  }, null);
  /** The app behind the relay. Each has frames of its own (see `Frame`). */
  const appShown = createMemo(() => (relay() ? `${relay()!.port} ${relay()!.target}` : null));
  /** Whether a page is on the screen to pick in, draw on and measure: a width, and the app's page through the relay. */
  const pagesOn = () => webOn() && pageUrl() !== null;

  const commitAddress = (text: string) => {
    const typed = text.trim().replace(/^http:\/\//i, '');
    // The dev server's own address, or nothing at all, means "follow the dev server".
    update({ address: typed === '' || typed === served() ? null : typed });
  };

  // ----- widths, devices and themes -----

  const shown = createMemo(() => [...settings.widths].sort((a, b) => a - b));
  const isShown = (width: number) => settings.widths.includes(width);
  const toggleWidth = (width: number) => {
    update({ widths: isShown(width) ? settings.widths.filter((one) => one !== width) : [...settings.widths, width] });
  };
  /** Adds a width of the user's own and shows it. Says whether it could. */
  const addWidth = (text: string): boolean => {
    const width = parseWidth(text);
    if (width === null) {
      setWidthProblem(`Type a width from ${MIN_WIDTH} to ${MAX_WIDTH} pixels.`);
      return false;
    }
    const preset = (PRESET_WIDTHS as readonly number[]).includes(width);
    update({
      custom:
        preset || settings.custom.includes(width) ? settings.custom : [...settings.custom, width].sort((a, b) => a - b),
      widths: isShown(width) ? settings.widths : [...settings.widths, width],
    });
    setWidthProblem(null);
    return true;
  };
  const removeCustom = (width: number) => {
    const themes = { ...settings.themes };
    delete themes[String(width)];
    update({
      custom: settings.custom.filter((one) => one !== width),
      widths: settings.widths.filter((one) => one !== width),
      themes,
    });
  };
  const setOwnTheme = (key: string, theme: Theme | null) => {
    const themes = { ...settings.themes };
    if (theme === null) delete themes[key];
    else themes[key] = theme;
    update({ themes });
  };

  /** Asks the core which simulators, emulators and devices on a cable there are, and how each stands. */
  let listing = 0;
  const loadLists = async () => {
    const mine = ++listing;
    const ask = (kind: DeviceKind) =>
      core
        .request('devices.list', { taskId, kind })
        .then(readDevices)
        .catch((error) => ({ needs: message(error), devices: [] }) as Devices);
    const [ios, android] = await Promise.all([ask('ios'), ask('android')]);
    if (mine === listing) setLists({ ios, android });
  };
  /** Asks for the lists again a moment after a device started or stopped: several frames may say so at once. */
  let listTimer: ReturnType<typeof setTimeout> | undefined;
  const listSoon = () => {
    clearTimeout(listTimer);
    listTimer = setTimeout(() => void loadLists(), 300);
  };
  onCleanup(() => clearTimeout(listTimer));
  /** The device as the core listed it last: `undefined` before the list came, `null` when it is not there. */
  const listedOf = (device: ShownDevice): Device | null | undefined => {
    const list = lists()[device.kind];
    if (!list) return undefined;
    return list.devices.find((one) => one.key === device.id) ?? null;
  };
  /** Puts a listed device on the screen, or takes it off. One that is put there and is off starts at once. */
  const toggleDevice = (kind: DeviceKind, device: Device) => {
    const shownDevice = shownOf(kind, device);
    if (deviceOf(shownDevice.key)) {
      removeDevice(shownDevice.key);
      return;
    }
    setJustAdded((now) => [...now, shownDevice.key]);
    update({ devices: [...settings.devices, shownDevice] });
  };
  const removeDevice = (key: FrameKey) => {
    const themes = { ...settings.themes };
    delete themes[key];
    update({ devices: settings.devices.filter((one) => one.key !== key), themes });
  };
  /** Takes a frame off the screen: a width is switched off, a device let go. */
  const removeFrame = (key: FrameKey) => {
    const read = readKey(key);
    if (read && 'width' in read) toggleWidth(read.width);
    else removeDevice(key);
  };

  // ----- how the frames stand -----

  /** Every frame on the screen, by key: the widths that have a page, then the devices. */
  const onScreen = createMemo(() => [...(pageUrl() ? shown().map(widthKey) : []), ...deviceKeys()], [] as string[], {
    equals: (a, b) => a.join(' ') === b.join(' '),
  });
  /** The keys of every frame that can be on the screen, page or not: what a set is made of. */
  const allKeys = () => [...shown().map(widthKey), ...deviceKeys()];
  const order = createMemo(() => placed(onScreen(), arrangement()));
  const isHidden = (key: FrameKey) => arrangement().hidden.includes(key);
  /** The frames that are drawn: not hidden, and in "One at a time" only the one shown. */
  const drawn = createMemo(() => {
    const visible = order().filter((key) => !isHidden(key));
    if (fit() !== 'one') return visible;
    const one = visible.includes(focus() ?? '') ? focus()! : visible[0];
    return one ? [one] : [];
  });
  /** What a frame is called. */
  const nameOf = (key: FrameKey) => {
    const read = readKey(key);
    if (read && 'width' in read) return widthName(read.width);
    return deviceOf(key)?.name ?? key;
  };
  const frameInfo = (key: FrameKey): FrameInfo => {
    const read = readKey(key);
    if (read && 'width' in read) {
      return { key, name: widthName(read.width), sub: 'Browser', type: 'width', state: 'page', width: read.width };
    }
    const device = deviceOf(key)!;
    const listed = device ? listedOf(device) : null;
    return {
      key,
      name: device?.name ?? key,
      sub: device?.system ?? '',
      type: device?.kind ?? 'ios',
      state: live[key] ?? (listed ? listed.state : 'unknown'),
    };
  };
  const frameInfos = createMemo(() => order().map(frameInfo));

  const loadArrangement = () => {
    core
      .request('devices.layout', { taskId })
      .then((answer) => setArrangement(readArrangement(answer)))
      // An older core keeps no order: the frames stand as they came.
      .catch(() => {});
  };
  /** Changes how the frames stand, at once here, and for the project in the core. */
  const arrange = (change: Partial<Pick<Arrangement, 'order' | 'pinned' | 'hidden' | 'byKind'>>) => {
    setArrangement({ ...arrangement(), ...change });
    core
      .request('devices.arrange', { taskId, ...change })
      .then((answer) => setArrangement(readArrangement(answer)))
      .catch((error) => setProblem(message(error)));
  };
  const moveTo = (key: FrameKey, to: number) => {
    const next = moved(order(), key, to);
    // A move takes the frame out of "By kind": the order is as placed from then on.
    arrange({
      order: next,
      byKind: false,
      pinned: arrangement().pinned === key && to > 0 ? null : arrangement().pinned,
    });
    announce(`${nameOf(key)} is now ${next.indexOf(key) + 1} of ${next.length}`);
  };
  const step = (key: FrameKey, by: number) => {
    const next = movedBy(order(), key, by);
    if (next.join(' ') === order().join(' ')) return;
    moveTo(key, next.indexOf(key));
    // The handle keeps the keyboard: it is moved with its frame, not made anew.
    queueMicrotask(() => frameEls.get(key)?.querySelector<HTMLButtonElement>('.frame-handle')?.focus());
  };
  const hide = (key: FrameKey, hidden: boolean) =>
    arrange({ hidden: hidden ? [...arrangement().hidden, key] : arrangement().hidden.filter((one) => one !== key) });

  /** Brings a frame into view: shown again when it was hidden, the one shown when they are shown one at a time. */
  const reveal = (key: FrameKey) => {
    if (isHidden(key)) hide(key, false);
    if (fit() === 'one') setFocus(key);
    queueMicrotask(() => {
      const el = frameEls.get(key);
      el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      el?.classList.add('flash');
      setTimeout(() => el?.classList.remove('flash'), 900);
    });
  };
  const seeBig = (key: FrameKey) => {
    setFocus(key);
    setFit('one');
  };
  /** Moves "One at a time" to the frame before or after. */
  const turn = (by: number) => {
    const visible = order().filter((key) => !isHidden(key));
    if (visible.length === 0) return;
    const at = Math.max(0, visible.indexOf(drawn()[0] ?? ''));
    setFocus(visible[(at + by + visible.length) % visible.length]!);
  };

  /** What is said to a screen reader after a move. */
  const [said, setSaid] = createSignal('');
  const announce = (text: string) => setSaid(text);

  // ----- dragging a frame by its handle -----

  /** The frame being dragged, and where it would land: before or after another, in the order. */
  const [dragging, setDragging] = createSignal<{
    key: FrameKey;
    x: number;
    y: number;
    to: number;
    after: string;
  } | null>(null);
  /**
   * Follows the pointer from a handle until it is let go. `rows` says how the places are told: by the
   * frames on the stage (side by side, in rows), or by the rows of the order's list (one under another).
   */
  const grab = (key: FrameKey, event: PointerEvent, list: 'frames' | 'rows') => {
    const targets = () => {
      if (list === 'frames')
        return order().flatMap((one) => (frameEls.get(one) ? [{ key: one, el: frameEls.get(one)! }] : []));
      const rows = document.querySelectorAll<HTMLElement>('.order-panel .order-row');
      return [...rows].map((el) => ({ key: el.dataset.key!, el }));
    };
    const landing = (x: number, y: number) => {
      const boxes = targets()
        .filter((one) => one.key !== key && one.el.offsetParent !== null)
        .map((one) => ({ key: one.key, box: one.el.getBoundingClientRect() }));
      if (boxes.length === 0) return { to: 0, after: '' };
      let best = boxes[0]!;
      let far = Infinity;
      for (const one of boxes) {
        const cx = one.box.left + one.box.width / 2;
        const cy = one.box.top + one.box.height / 2;
        const distance = list === 'rows' ? Math.abs(y - cy) : Math.hypot((x - cx) / 2, y - cy);
        if (distance < far) [best, far] = [one, distance];
      }
      const after = list === 'rows' ? y > best.box.top + best.box.height / 2 : x > best.box.left + best.box.width / 2;
      const without = order().filter((one) => one !== key);
      const at = without.indexOf(best.key) + (after ? 1 : 0);
      return { to: at, after: at === 0 ? 'first' : nameOf(without[at - 1]!) };
    };
    const first = landing(event.clientX, event.clientY);
    setDragging({ key, x: event.clientX, y: event.clientY, ...first });
    const moveTo_ = (move: PointerEvent) => {
      setDragging({ key, x: move.clientX, y: move.clientY, ...landing(move.clientX, move.clientY) });
    };
    const drop = () => {
      const now = dragging();
      setDragging(null);
      window.removeEventListener('pointermove', moveTo_);
      window.removeEventListener('pointerup', drop);
      window.removeEventListener('keydown', cancel, true);
      if (now && moved(order(), key, now.to).join(' ') !== order().join(' ')) moveTo(key, now.to);
    };
    const cancel = (key_: KeyboardEvent) => {
      if (key_.key !== 'Escape') return;
      key_.stopPropagation();
      setDragging(null);
      window.removeEventListener('pointermove', moveTo_);
      window.removeEventListener('pointerup', drop);
      window.removeEventListener('keydown', cancel, true);
    };
    window.addEventListener('pointermove', moveTo_);
    window.addEventListener('pointerup', drop);
    window.addEventListener('keydown', cancel, true);
  };

  // ----- sets -----

  const saveSet = async (name: string): Promise<string | null> => {
    try {
      const answer = await core.request('devices.saveSet', {
        taskId,
        name,
        items: allKeys().map((key) => ({ key, name: nameOf(key) })),
      });
      setArrangement(readArrangement(answer));
      return null;
    } catch (error) {
      return message(error);
    }
  };
  const dropSet = (name: string) => {
    core
      .request('devices.dropSet', { taskId, name })
      .then((answer) => setArrangement(readArrangement(answer)))
      .catch((error) => setProblem(message(error)));
  };
  /** Shows the widths and devices of a set: in place of what is on the screen, or added to it. */
  const showSet = (set: DeviceSet) => {
    const widths: number[] = [];
    const devices: ShownDevice[] = [];
    for (const item of set.items) {
      const read = readKey(item.key);
      if (!read) continue;
      if ('width' in read) widths.push(read.width);
      else {
        const listed = lists()[read.kind]?.devices.find((one) => one.key === read.id);
        devices.push(
          listed
            ? shownOf(read.kind, listed)
            : readShownDevices([{ kind: read.kind, id: read.id, name: item.name }])[0]!,
        );
      }
    }
    const replace = setMode() === 'replace';
    const nextWidths = replace ? widths : [...new Set([...settings.widths, ...widths])];
    const nextDevices = replace ? devices : [...settings.devices, ...devices.filter((one) => !deviceOf(one.key))];
    const custom = widths.filter(
      (width) => !(PRESET_WIDTHS as readonly number[]).includes(width) && !settings.custom.includes(width),
    );
    update({
      widths: nextWidths,
      devices: nextDevices,
      custom: [...settings.custom, ...custom].sort((a, b) => a - b),
    });
  };

  // ----- the frames -----

  /** What is laid out: the frames that are drawn, each at its own size, pages and devices at one scale. */
  const boxes = createMemo<Box[]>(() =>
    drawn().map((key) => {
      const read = readKey(key);
      return read && 'width' in read ? { key, width: read.width, height: null } : deviceBox(key, points[key] ?? null);
    }),
  );
  const laid = createMemo(() => layoutAll(boxes(), stage(), fit()));
  const scale = () => laid().scale;
  /** The height of a page in its own pixels: as tall as the tallest device beside it, or what the stage has. */
  const pageHeight = () => laid().pageHeight;

  const post = (width: number, body: Record<string, unknown>) => {
    const to = origin();
    const frame = iframes.get(width)?.contentWindow;
    if (to && frame) frame.postMessage({ source: TO_PAGE, ...body }, to);
  };

  /** Loads the page of a frame anew. A page that answers reloads where it is; any other is sent to the address. */
  const reload = (width: number, fromAddress: boolean) => {
    const frame = iframes.get(width);
    const url = pageUrl();
    if (!frame || !url) return;
    if (frames[String(width)]?.ready && !fromAddress) post(width, { type: 'reload' });
    else frame.src = url;
  };
  const reloadAll = () => {
    for (const width of shown()) reload(width, false);
  };

  /** The files of the task changed: frames whose page does not reload itself are reloaded. */
  let changeTimer: ReturnType<typeof setTimeout> | undefined;
  const changedSoon = () => {
    clearTimeout(changeTimer);
    changeTimer = setTimeout(() => {
      let any = false;
      for (const width of shown()) {
        const frame = frames[String(width)];
        if (frame?.hot) continue;
        reload(width, false);
        any = true;
      }
      if (any && pageUrl()) setReloadedAt(Date.now());
    }, 300);
  };

  // ----- what the page asks its services for -----

  /** Whether the list of what the page asked for is open under the frames. */
  const [requestsOpen, setRequestsOpen] = createKept(`task:${taskId}:preview.requests`, false);
  /**
   * The width whose page is asked what it requested: the narrowest one on show that answers. The page
   * notes its requests from the moment it loads, so it is asked whether the list is open or not: the
   * button counts what failed before anyone looks.
   */
  const asking = createMemo(() =>
    webOn() && pageUrl() ? (shown().find((one) => frames[String(one)]?.ready) ?? null) : null,
  );
  const [requested, setRequested] = createSignal<{ list: PageRequest[]; full: boolean }>({
    list: [],
    full: false,
  });
  // Another frame is asked, or none: what the last one said is not of the page that is asked now.
  createEffect(on(asking, () => setRequested({ list: [], full: false }), { defer: true }));
  const askPage = () => {
    const width = asking();
    if (width !== null) post(width, { type: 'requests' });
  };
  // Often while the list is open, now and then while it is closed: a screen goes on asking as it is used.
  let askTicks = 0;
  const askTimer = setInterval(() => {
    askTicks += 1;
    if (requestsOpen() || askTicks % 3 === 0) askPage();
  }, 700);
  onCleanup(() => clearInterval(askTimer));
  // At once when the list opens, and when a page that can be asked loads.
  createEffect(on([asking, requestsOpen, () => frames[String(asking())]?.loads], () => askPage()));
  const failedCount = () => requested().list.filter(isFailed).length;
  /** What the Requests button is called: how many the page sent, and how many of them failed. */
  const requestsLabel = () => {
    const sent = requested().list.length;
    if (asking() === null || sent === 0) return 'Requests';
    // The number shown comes first, as it stands after the word: what failed, else how many were sent.
    return failedCount() > 0 ? `Requests, ${failedCount()} failed of ${sent}` : `Requests, ${sent} sent`;
  };

  // ----- what a search robot makes of the page -----

  /**
   * The frame whose page is checked: the narrowest one on show that answers, as "Requests" has it.
   * What the tags of a page say does not depend on its width, so one frame stands for all.
   */
  const seoFrame = (): SeoFrame | null => {
    if (!webOn() || !pageUrl()) return null;
    const width = shown().find((one) => frames[String(one)]?.ready) ?? shown()[0];
    if (width === undefined) return null;
    const state = frames[String(width)];
    return {
      width,
      window: iframes.get(width)?.contentWindow ?? null,
      ready: state?.ready === true,
      silent: state?.silent === true,
      loads: state?.loads ?? 0,
      // A page that answers says where it is. One that does not is taken to be where the frame was
      // sent: what the frame knew of the page before it says nothing of this one.
      path: state?.silent ? (parts()?.path ?? '/') : (state?.path ?? null),
    };
  };
  /**
   * The frames whose pages are told what to point at on them: the elements a measurement named,
   * the findings of the SEO check. Every width on show.
   */
  const pageFrames = (): SpeedFrame[] =>
    webOn() && pageUrl()
      ? shown().map((width) => ({
          width,
          window: iframes.get(width)?.contentWindow ?? null,
          ready: frames[String(width)]?.ready === true,
          loads: frames[String(width)]?.loads ?? 0,
        }))
      : [];
  const seo = createSeo({ taskId, origin, frame: seoFrame, frames: pageFrames, host: frameHost });

  // ----- how fast the page loads -----

  /** The page that is measured: the one the frame the SEO check reads is on. */
  const speed = createSpeed({ taskId, origin, path: () => seoFrame()?.path ?? null, frames: pageFrames });

  // ----- the mirror: what is done in one frame is done in the others -----

  const [mirror, setMirror] = createStore<{
    on: boolean;
    paused: boolean;
    /** The frame that leads, by key: a width, or a device. */
    lead: FrameKey | null;
    /** The frames that do not follow: kept as they were, to compare with. */
    off: FrameKey[];
    /**
     * The devices that could not repeat what they were asked, and why. They follow no more until
     * Follows is ticked again: a device that missed a step would only guess at the next one.
     */
    outOfStep: Record<FrameKey, string | undefined>;
    /** What the frame that leads did, the latest last. */
    steps: MirrorStep[];
    history: boolean;
  }>({ on: false, paused: false, lead: null, off: [], outOfStep: {}, steps: [], history: false });
  /** How each device on the screen takes part, as its frame says: through the app's page, an app of its own, or not. */
  const [ways, setWays] = createStore<Record<FrameKey, MirrorWay>>({});
  /** The devices whose app's page talks to the core right now. */
  const [pages, setPages] = createStore<Record<FrameKey, boolean>>({});
  let mirrorSeq = 0;
  /** What a frame repeats in: a page (a width, or the app's page on a device), an app of its own, or nothing. */
  const worldOf = (key: FrameKey): 'page' | 'app' | null => {
    if (key.startsWith('w:')) return 'page';
    const way = ways[key];
    return way && way.by !== 'none' ? way.by : null;
  };
  /** Every frame on the screen that can take part in the Mirror, in the order they stand. */
  const takingPart = () =>
    order().filter((key) => (key.startsWith('w:') ? shown().includes(Number(key.slice(2))) : worldOf(key) !== null));
  /** What a frame does in the Mirror: it leads, it follows, or it is left as it is. Pages follow pages, apps apps. */
  const roleOf = (key: FrameKey): 'lead' | 'follow' | 'off' => {
    if (!mirror.on || mirror.paused) return 'off';
    if (mirror.lead === key) return 'lead';
    if (mirror.off.includes(key) || mirror.outOfStep[key] !== undefined) return 'off';
    const world = worldOf(key);
    return world !== null && mirror.lead !== null && world === worldOf(mirror.lead) ? 'follow' : 'off';
  };
  /** Why a frame that is ticked to follow does not, when the reason is not plain from its frame. */
  const whyNot = (key: FrameKey): string | null => {
    if (!mirror.on || mirror.paused || mirror.lead === null || mirror.lead === key) return null;
    if (mirror.off.includes(key) || mirror.outOfStep[key] !== undefined) return null;
    const [world, leads] = [worldOf(key), worldOf(mirror.lead)];
    if (world === null || world === leads) return null;
    return world === 'page'
      ? 'An app on a device leads: a page follows only a page that leads.'
      : 'A page leads: an app on a device follows only an app that leads.';
  };
  const startMirror = () => {
    const first = order().find((key) => !isHidden(key) && takingPart().includes(key));
    setMirror({
      on: true,
      paused: false,
      lead: first ?? takingPart()[0] ?? null,
      outOfStep: {},
      steps: [],
    });
  };
  const stopMirror = () =>
    setMirror({ on: false, paused: false, lead: null, off: [], outOfStep: {}, steps: [], history: false });
  const lastStep = () => mirror.steps[mirror.steps.length - 1] ?? null;
  /** Makes a frame lead: it follows nothing then, and a device that was out of step is in step again. */
  const leadFrom = (key: FrameKey) => {
    setMirror({ lead: key, off: mirror.off.filter((one) => one !== key) });
    setMirror('outOfStep', key, undefined);
  };
  /** Ticks or unticks Follows. Ticked again, a device that was out of step follows again. */
  const follow = (key: FrameKey, yes: boolean) => {
    setMirror('off', (off) => (yes ? off.filter((one) => one !== key) : [...off.filter((one) => one !== key), key]));
    if (yes) setMirror('outOfStep', key, undefined);
  };
  // Each page is told what it does whenever that changes.
  createEffect(() => {
    for (const width of shown()) {
      void frames[String(width)]?.loads;
      post(width, { type: 'mirror', role: roleOf(widthKey(width)) });
    }
  });
  /**
   * Hands a message to the app's page on a device, through the core. Says whether a page was there to
   * take it: one that is still loading, or was never opened, is not.
   */
  const toPage = (key: FrameKey, message: Record<string, unknown>) =>
    core
      .request<{ sent: boolean }>('devices.mirror', { taskId, slot: key, message })
      .then((answer) => {
        setPages(key, answer.sent === true);
        return answer.sent === true;
      })
      .catch(() => false);
  /** The role each device's page was told last: it is told again only when that changes, or the page comes anew. */
  const toldRole = new Map<FrameKey, string>();
  createEffect(() => {
    for (const key of deviceKeys()) {
      if (worldOf(key) !== 'page') continue;
      const role = roleOf(key);
      if ((toldRole.get(key) ?? 'off') === role) continue;
      toldRole.set(key, role);
      void toPage(key, { type: 'mirror', role });
    }
  });
  // A frame that leads and is taken off the screen, or can take part no more, hands the lead to the first that is left.
  createEffect(() => {
    if (mirror.on && mirror.lead !== null && !takingPart().includes(mirror.lead)) {
      setMirror('lead', takingPart()[0] ?? null);
    }
  });
  /** One frame's answer to a step. A device that could not is out of step; one still loading is only that. */
  const answered = (key: FrameKey, seq: number, answer: Answer) => {
    if (!mirror.steps.some((one) => one.seq === seq)) return;
    setMirror('steps', (one) => one.seq === seq, 'answers', key, answer);
    if (key.startsWith('w:')) return;
    if (answer.ok) setMirror('outOfStep', key, undefined);
    else if (answer.why !== 'still loading') setMirror('outOfStep', key, answer.why);
  };
  /** The time to answer is over for these frames: a device that has not answered is out of step. */
  const lateFor = (seq: number, keys: FrameKey[]) => {
    const step = mirror.steps.find((one) => one.seq === seq);
    if (!step) return;
    setMirror(
      'steps',
      (one) => one.seq === seq,
      'late',
      (late) => [...late, ...keys],
    );
    for (const key of keys) {
      if (!key.startsWith('w:') && !step.answers[key]) setMirror('outOfStep', key, 'did not answer');
    }
  };
  /**
   * Notes a step of the frame that leads: which frames that follow are asked to repeat it, and when
   * their time to answer is over. Gives its number and those frames: the caller asks each.
   */
  const newStep = (words: string) => {
    const seq = ++mirrorSeq;
    const asked = takingPart().filter((key) => roleOf(key) === 'follow');
    const next: MirrorStep = { seq, at: Date.now(), words, asked, answers: {}, late: [] };
    setMirror('steps', (steps) => [...steps, next].slice(-HISTORY));
    const widths = asked.filter((key) => key.startsWith('w:'));
    const devices = asked.filter((key) => !key.startsWith('w:'));
    if (widths.length > 0) setTimeout(() => lateFor(seq, widths), ANSWER_WITHIN_MS);
    if (devices.length > 0) setTimeout(() => lateFor(seq, devices), DEVICE_ANSWER_WITHIN_MS);
    return { seq, asked };
  };
  /** The page of the frame that leads did something: every page that follows is asked to do the same. */
  const mirrored = (from: FrameKey, raw: unknown) => {
    if (roleOf(from) !== 'lead') return;
    const action = readAction(raw);
    if (!action) return;
    const { seq, asked } = newStep(actionWords(action));
    for (const key of asked) {
      if (!key.startsWith('w:')) {
        void toPage(key, { type: 'repeat', seq, action }).then((sent) => {
          if (!sent) answered(key, seq, { ok: false, why: 'still loading' });
        });
        continue;
      }
      const width = Number(key.slice(2));
      if (frames[String(width)]?.ready) post(width, { type: 'repeat', seq, action });
      else answered(key, seq, { ok: false, why: 'still loading' });
    }
  };
  /** A tap or text in an app of its own on the device that leads: every app that follows does the same, by the element. */
  const mirroredApp = (from: FrameKey, action: NativeAction) => {
    if (roleOf(from) !== 'lead') return;
    const { seq, asked } = newStep(nativeWords(action));
    for (const key of asked) {
      if (action.kind === 'tap' && !action.target) {
        answered(key, seq, { ok: false, why: 'nothing to find it by' });
        continue;
      }
      core
        .request<{ ok: boolean; why?: string }>('devices.repeat', { taskId, slot: key, action })
        .then((answer) =>
          answered(key, seq, answer.ok ? { ok: true } : { ok: false, why: String(answer.why ?? 'could not') }),
        )
        .catch((error: unknown) => answered(key, seq, { ok: false, why: message(error) }));
    }
  };
  const repeated = (key: FrameKey, data: Record<string, unknown>) => {
    const seq = typeof data.seq === 'number' ? data.seq : -1;
    answered(key, seq, data.ok === true ? { ok: true } : { ok: false, why: String(data.why ?? 'could not') });
  };
  /** What the app's page on a device said, as the core passes it on to every window. */
  const heardFromDevice = (event: CoreEvent) => {
    if (event.event !== 'devices.page') return;
    const data = (event.data ?? {}) as { taskId?: unknown; slot?: unknown; message?: Record<string, unknown> };
    if (data.taskId !== taskId || typeof data.slot !== 'string' || !data.message) return;
    const key = data.slot;
    if (!deviceKeys().includes(key)) return;
    switch (data.message.type) {
      case 'ready': {
        // A page that came anew knows nothing yet: it is told what it does.
        setPages(key, true);
        const role = roleOf(key);
        toldRole.set(key, role);
        void toPage(key, { type: 'mirror', role });
        break;
      }
      case 'gone':
        setPages(key, false);
        break;
      case 'mirrored':
        mirrored(key, data.message.action);
        break;
      case 'repeated':
        repeated(key, data.message);
        break;
    }
  };
  onMount(() => onCleanup(core.onEvent(heardFromDevice)));
  /**
   * The devices that do not take part, and those out of step, each with why in a sentence: a frame
   * is too narrow to say it whole, so the Mirror's strip says it.
   */
  const standingApart = () =>
    deviceKeys().flatMap((key) => {
      const way = ways[key];
      if (way?.by === 'none') return [{ key, name: nameOf(key), words: `is not in the Mirror: ${way.why}` }];
      const why = mirror.outOfStep[key];
      if (why === undefined) return [];
      const words = `is out of step: ${why}. Bring it to the same screen by hand, then tick Follows on its frame.`;
      return [{ key, name: nameOf(key), words }];
    });
  /** What a device's frame is told of the Mirror, or `null` while it is off. */
  const mirrorOf = (key: FrameKey): DeviceMirror | null =>
    mirror.on
      ? {
          role: roleOf(key),
          off: mirror.off.includes(key),
          outOfStep: mirror.outOfStep[key] ?? null,
          why: whyNot(key),
          page: pages[key] === true,
        }
      : null;

  // ----- the panels under the frames -----

  /** The panel open under the frames. The tools on the rail open one each; another closes it. */
  const drawer = (): Drawer | null =>
    requestsOpen() ? 'requests' : seo.open() ? 'seo' : speed.open() ? 'speed' : null;
  const showDrawer = (which: Drawer | null) => {
    setRequestsOpen(which === 'requests');
    seo.setOpen(which === 'seo');
    speed.setOpen(which === 'speed');
  };
  const toggleDrawer = (which: Drawer) => showDrawer(drawer() === which ? null : which);
  // Panels that were open side by side before there was one place for them: the first one stays.
  showDrawer(drawer());
  const seoLabel = () => {
    const found = seo.result();
    if (!found) return 'SEO';
    const { count } = seoBadge(found);
    return count > 0 ? `SEO, ${count} to fix` : 'SEO, nothing to fix';
  };
  const speedLabel = () => {
    const badge = speedBadge(speed.result());
    const said = !badge
      ? 'Speed'
      : badge.count > 0
        ? `Speed, ${badge.count} of ${badge.of} ${badge.of === 1 ? 'number' : 'numbers'} not good`
        : `Speed, ${badge.of === 1 ? 'the number' : `all ${badge.of} numbers`} good`;
    return speed.going() ? `${said}, measuring` : said;
  };

  const onMessage = (event: MessageEvent) => {
    const data = event.data as { source?: string; type?: string; [key: string]: unknown } | null;
    if (!data || data.source !== FROM_PAGE || event.origin !== origin()) return;
    let width: number | undefined;
    for (const [one, frame] of iframes) if (frame.contentWindow === event.source) width = one;
    if (width === undefined) return;
    const key = String(width);
    switch (data.type) {
      case 'ready':
        setFrames(key, (before) => ({
          ...freshFrame(),
          ready: true,
          loads: (before?.loads ?? 0) + 1,
          answers: before?.answers ?? 0,
        }));
        break;
      case 'here':
        setFrames(key, (before) => ({ answers: (before?.answers ?? 0) + 1, silent: false }));
        break;
      case 'info':
        setFrames(key, {
          hot: data.hot === true,
          problem: typeof data.problem === 'string' ? data.problem : null,
          path: typeof data.path === 'string' && data.path.startsWith('/') ? data.path : null,
        });
        break;
      case 'theme':
        setFrames(key, 'report', readThemeReport(data));
        break;
      case 'marked':
        setFrames(key, 'found', data.found === true);
        break;
      case 'picked': {
        const element = readElement(data.element);
        if (!element) break;
        setPicked(taskId, { element, width });
        document.getElementById(`msg-${taskId}`)?.focus();
        break;
      }
      case 'drawn': {
        if (typeof data.d !== 'string' || data.d.length > 200_000) break;
        addDrawing(taskId, width, data.d, readElement(data.element));
        break;
      }
      case 'escape':
        setTool('none');
        break;
      case 'requests':
        // Only the frame that was asked is listened to: every width asks its services for the same.
        if (width === asking()) {
          const full = data.full === true;
          setRequested((before) => {
            const list = keepSame(before.list, readRequests(data.list));
            return list === before.list && full === before.full ? before : { list, full };
          });
        }
        break;
      case 'mirrored':
        mirrored(widthKey(width), data.action);
        break;
      case 'repeated':
        repeated(widthKey(width), data);
        break;
      case 'problem':
        // Our script failed at something inside the page. Worth a line for whoever looks into it.
        console.warn(`Preview, ${frameLabel(width)}: ${String(data.text).slice(0, 300)}`);
        break;
    }
  };

  /** What one frame's page is told to show: everything at once, so a page that just loaded is set up in one go. */
  const setupOf = (width: number) => {
    const pointed = pointedOf(taskId);
    const picked = pointed.picked;
    return {
      type: 'setup',
      theme: themeOf(settings, width),
      tool: tool(),
      mark: picked
        ? { selector: picked.element.selector, own: picked.width === width, label: markLabel(picked.element) }
        : null,
      ink: pointed.drawings
        .filter((drawing) => drawing.width === width)
        .map((drawing) => ({ n: drawing.n, d: drawing.d })),
      mirror: roleOf(widthKey(width)),
    };
  };

  // ----- screenshots -----

  const loadShotTool = () => {
    core
      .request<{ browser: string | null; needs: string | null }>('shots.state', { taskId })
      .then(setShotTool)
      // An older core that knows no screenshots: the tool stays off, with the reason.
      .catch(() => setShotTool({ browser: null, needs: null }));
  };
  const shotRefused = () =>
    shotRefusal({
      tool: shotTool(),
      takesPictures: props.task.info.config?.images !== false,
      agentName: agentOf(props.task)?.name ?? props.task.info.agentId,
    });
  /** How many more pictures the unsent message takes. */
  const shotRoom = () => MAX_PICTURES - pictureCount(taskId);
  /** The frames on show and the pictures that wait: when either changes, what was said about the last screenshot is old. */
  const shotMoment = () => `${shown().join(' ')}|${pictureCount(taskId)}`;
  /** What the last screenshot came to, while that still describes what is on screen. */
  const lastShot = () => (shotSaid()?.when === shotMoment() ? shotSaid() : null);

  /**
   * Has the core take a picture of the page at each width shown and puts the pictures into the unsent
   * message. The core loads the page anew for it: each frame's own page, in each frame's own theme.
   */
  const takeShots = async (of: number[] = shown()): Promise<string> => {
    const plan = shotPlan(of, shotRoom());
    const typed = parts()?.path ?? '/';
    if (plan.take.length === 0) throw new Error(shotWords(of, shotRoom(), MAX_PICTURES));
    const answer = await core.request<{ browser: string; shots: unknown }>('shots.take', {
      taskId,
      shots: plan.take.map((width) => ({
        width,
        height: Math.min(pageHeight(), MAX_SHOT_HEIGHT),
        theme: themeOf(settings, width),
        // A frame may have gone on to another page of the app than the one that was typed.
        path: frames[String(width)]?.path ?? typed,
      })),
    });
    const shots = readShots(answer.shots);
    const files = shots.map((shot) => {
      const bytes = Uint8Array.from(atob(shot.data), (letter) => letter.charCodeAt(0));
      return new File([bytes], shotName(shot.width), { type: 'image/png' });
    });
    await addPictures(taskId, files);
    return shotDone(
      shots.map((shot) => shot.width),
      plan.left,
      shots.filter((shot) => shot.stillLoading).map((shot) => shot.width),
      answer.browser,
      MAX_PICTURES,
    );
  };

  /** The Screenshot tool: the pictures wait above the message box, where each can be left out. */
  const shoot = async (of: number[] = shown()) => {
    if (shooting() || shotRefused() !== null) return;
    setShooting(true);
    setShotSaid(null);
    try {
      const text = await takeShots(of);
      setShotSaid({ text, failed: false, when: shotMoment() });
    } catch (error) {
      setShotSaid({ text: message(error), failed: true, when: shotMoment() });
    } finally {
      setShooting(false);
    }
  };

  // ----- starting the project -----

  const start = async (service: string) => {
    if (starting()) return;
    setStarting(service);
    setProblem(null);
    try {
      setRun(await runStart(taskId, service));
    } catch (error) {
      setProblem(message(error));
    } finally {
      setStarting(null);
    }
  };

  onMount(() => {
    void (async () => {
      try {
        const stored = await core.request<{ relay: Relay | null; settings: unknown }>('preview.state', { taskId });
        const devices = readShownDevices((stored.settings as Record<string, unknown> | null)?.devices);
        setSettings({ ...readSettings(stored.settings), devices });
        if (devices.length > 0) void loadLists();
      } catch (error) {
        setProblem(message(error));
      }
      await loadRun();
      setLoaded(true);
    })();
    loadShotTool();
    loadInfra();
    loadEmails();
    loadArrangement();

    let infraTimer: ReturnType<typeof setTimeout> | undefined;
    // eslint-disable-next-line solid/reactivity -- what is on the screen is read when the event comes, which is the point
    const stopEvents = core.onEvent((event) => {
      if (event.event === 'link.open') {
        void loadRun();
        loadShotTool();
        loadInfra();
        loadEmails();
        loadArrangement();
        if (deviceKeys().length > 0) void loadLists();
        setLinks((n) => n + 1);
        return;
      }
      if (event.data?.taskId !== taskId) return;
      if (event.event === 'run.changed') void loadRun();
      if (event.event === 'review.changed' || event.event === 'files.changed') changedSoon();
      // The task may have written the project's first Dockerfile, or removed its last.
      if (event.event === 'files.changed' || event.event === 'git.changed') {
        clearTimeout(infraTimer);
        infraTimer = setTimeout(() => {
          loadInfra();
          // Or its first template of an email.
          loadEmails();
        }, 1500);
      }
    });
    // A dev script says where it serves a moment after it starts; the app answers a moment after that.
    // How the devices on the screen stand is asked again now and then: one may start or stop elsewhere.
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
      if (ticks % 10 === 0 && deviceKeys().length > 0 && !document.hidden) void loadLists();
      if (waiting() || starting()) void loadRun();
      for (const width of shown()) {
        if (frames[String(width)]?.problem === 'unreachable' && settings.address === null && served())
          reload(width, true);
      }
    }, 1500);
    window.addEventListener('message', onMessage);
    // Escape puts the tool down, wherever the keyboard is: here, or in a page (which passes it on).
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && tool() !== 'none') setTool('none');
    };
    // What a device frame says goes stale with the list: it is asked for when the picker opens.
    createEffect(
      on(
        addOpen,
        (open) => {
          if (open) void loadLists();
        },
        { defer: true },
      ),
    );
    window.addEventListener('keydown', onKey);

    onCleanup(() => {
      stopEvents();
      clearInterval(timer);
      clearTimeout(changeTimer);
      clearTimeout(infraTimer);
      window.removeEventListener('message', onMessage);
      window.removeEventListener('keydown', onKey);
      setLive(taskId, null);
      setShooter(taskId, null);
    });
  });

  // The pane's "Pick its parent" goes to the frame the element was picked in.
  createEffect(
    on(
      parentAsked,
      (request) => {
        const picked = pointedOf(taskId).picked;
        if (request?.taskId === taskId && picked) post(picked.width, { type: 'parent' });
      },
      { defer: true },
    ),
  );

  // The pane says "The preview is live" while a page is on show, and how it is kept fresh.
  createEffect(() => {
    const widths = shown();
    const showing = webOn() && pageUrl() !== null && widths.length > 0;
    const allHot = widths.every((width) => frames[String(width)]?.hot);
    setLive(taskId, showing ? (allHot ? 'itself' : 'reloaded') : null);
  });

  // While a page is on show, the conversation can ask for its picture at the moment a message is sent.
  createEffect(() => {
    const showing = webOn() && pageUrl() !== null && shown().length > 0;
    setShooter(
      taskId,
      showing
        ? {
            refusal: shotRefused,
            words: () => shotWords(shown(), shotRoom(), MAX_PICTURES),
            take: async () => {
              await takeShots();
            },
          }
        : null,
    );
  });

  /** What is said about the screenshot next to its tool: why there is none, what the last one came to, or what one is. */
  const shotLine = () => {
    if (shotRefused()) return shotRefused()!;
    if (shooting()) return 'Loading the page anew at each width to take its picture.';
    return lastShot()?.text ?? shotWords(shown(), shotRoom(), MAX_PICTURES);
  };

  /** How to use the tool that is taken up, said while it is. The rail names the tools otherwise. */
  const hint = () => {
    if (tool() === 'pick') return 'Click anything in the page. The pick is marked on every width. Esc puts it down.';
    if (tool() === 'draw')
      return 'Draw on the page of one width. The drawing goes along with your next message. Esc puts it down.';
    return null;
  };

  /** What stands in the place of the page when no app is running: how to start one. */
  const NothingRuns = (): JSX.Element => (
    <div class="center-note">
      <Show
        when={waiting()}
        fallback={
          <>
            <h2>Nothing is running</h2>
            <Show
              when={commands().length > 0}
              fallback={
                <p>
                  This project has no dev script in package.json. Start the app in the terminal, then type its address
                  above.
                </p>
              }
            >
              <p>Start the project here, or type the address of an app that runs already.</p>
              <div class="actions">
                <For each={commands().slice(0, 3)}>
                  {(service, index) => (
                    <button
                      type="button"
                      class="btn tall"
                      classList={{ primary: index() === 0 }}
                      title={service.runs}
                      disabled={starting() !== null}
                      onClick={() => void start(service.name)}
                    >
                      {starting() === service.name ? `Starting ${service.name}` : `Start ${service.name}`}
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </>
        }
      >
        {(service) => (
          <>
            <h2>{service().name} is starting</h2>
            <p>The page shows as soon as it says where it serves. Its output is in the Run tab.</p>
          </>
        )}
      </Show>
    </div>
  );

  function Frame(frameProps: { width: number }): JSX.Element {
    // eslint-disable-next-line solid/reactivity -- a frame is made anew for another width, so the width never changes under it
    const width = frameProps.width;
    const key = String(width);
    const frameKey = widthKey(width);
    const name = widthName(width);
    const theme = () => themeOf(settings, width);
    const own = () => settings.themes[key] ?? null;
    const state = () => frames[key];

    if (!frames[key]) setFrames(key, freshFrame());
    onCleanup(() => {
      iframes.delete(width);
      setFrames(key, freshFrame());
    });

    // Whatever this frame should show is sent whole whenever any of it changes, and to every page that loads.
    createEffect(() => {
      const now = state();
      if (!now?.ready) return;
      void now.loads;
      post(width, setupOf(width));
    });

    // Whatever loaded is asked whether our script is in it. A page that does not answer
    // (a file that is not a page, a page of another site) cannot be themed, picked in or drawn on.
    const onLoad = () => {
      const answers = state()?.answers ?? 0;
      post(width, { type: 'hello' });
      setTimeout(() => {
        if ((state()?.answers ?? 0) === answers) setFrames(key, { ready: false, silent: true });
      }, 1200);
    };

    const note = () => {
      const now = state();
      if (!now) return null;
      if (now.silent) return 'This page did not load our script, so themes, picking and drawing do not work in it.';
      if (now.problem) return null;
      const picked = pointedOf(taskId).picked;
      if (picked && picked.width !== width && now.found === false) return 'The picked element is not on this width.';
      return themeNote(theme(), now.ready, now.report);
    };
    /** "Browser · loaded": how the page in it stands. */
    const stateWord = () => {
      const now = state();
      if (!now) return 'loading';
      if (now.problem === 'unreachable') return 'nothing answers';
      if (now.silent) return 'loaded, without our script';
      return now.ready ? 'loaded' : 'loading';
    };
    const role = () => roleOf(frameKey);

    return (
      <section
        ref={frameRef(frameKey)}
        class="preview-frame"
        classList={{ dragging: dragging()?.key === frameKey, leads: role() === 'lead' }}
        aria-label={name}
        data-key={frameKey}
        hidden={!drawn().includes(frameKey)}
        style={{ order: order().indexOf(frameKey), width: `${frameWidth(width, scale())}px` }}
      >
        <div class="preview-frame-top">
          <div class="preview-frame-head">
            <Handle
              name={name}
              onStep={(by) => step(frameKey, by)}
              onGrab={(event) => grab(frameKey, event, 'frames')}
            />
            <h3 class="grow">
              {deviceName(width)} <span class="mono">{width}</span>
            </h3>
            <MoreMenu name={name}>
              {(close) => (
                <div class="frame-menu-body">
                  <p class="frame-menu-title">
                    <strong>{name}</strong> <span class="fine">Browser, {width} pixels wide</span>
                  </p>
                  <div class="frame-menu-actions">
                    <button
                      type="button"
                      class="btn small ghost"
                      onClick={() => {
                        close();
                        seeBig(frameKey);
                      }}
                    >
                      See it big
                    </button>
                    <button type="button" class="btn small ghost" onClick={() => reload(width, false)}>
                      Reload this frame
                    </button>
                    <button
                      type="button"
                      class="btn small ghost"
                      disabled={shotRefused() !== null || shooting()}
                      title={shotRefused() ?? shotWords([width], shotRoom(), MAX_PICTURES)}
                      onClick={() => {
                        close();
                        void shoot([width]);
                      }}
                    >
                      Screenshot
                    </button>
                  </div>
                  <div class="frame-menu-row">
                    <span class="fine">Looks</span>
                    <div class="switcher" role="group" aria-label={`How ${name} looks`}>
                      <button type="button" aria-pressed={own() === null} onClick={() => setOwnTheme(key, null)}>
                        As all
                      </button>
                      <button type="button" aria-pressed={own() === 'light'} onClick={() => setOwnTheme(key, 'light')}>
                        Light
                      </button>
                      <button type="button" aria-pressed={own() === 'dark'} onClick={() => setOwnTheme(key, 'dark')}>
                        Dark
                      </button>
                    </div>
                  </div>
                  <div class="frame-menu-foot">
                    <button
                      type="button"
                      class="btn small ghost"
                      onClick={() => {
                        close();
                        hide(frameKey, true);
                      }}
                    >
                      Hide from the screen
                    </button>
                    <button type="button" class="btn small ghost" onClick={() => removeFrame(frameKey)}>
                      Remove from the screen
                    </button>
                  </div>
                </div>
              )}
            </MoreMenu>
          </div>
          <div class="fine preview-frame-sub">
            <Show
              when={mirror.on}
              fallback={
                <span>
                  Browser · {stateWord()}
                  {own() ? ` · ${own() === 'dark' ? 'Dark' : 'Light'} here` : ''}
                </span>
              }
            >
              <Show
                when={role() !== 'lead'}
                fallback={
                  <span class="mirror-leads">
                    Leads · <span class="fine">what you do here repeats</span>
                  </span>
                }
              >
                <label class="mirror-follows">
                  <input
                    type="checkbox"
                    aria-label={`${name} follows`}
                    checked={!mirror.off.includes(frameKey)}
                    onChange={(event) => follow(frameKey, event.currentTarget.checked)}
                  />
                  Follows
                </label>
                <button
                  type="button"
                  class="btn tiny ghost"
                  aria-label={`Lead from ${name}`}
                  onClick={() => leadFrom(frameKey)}
                >
                  Lead
                </button>
                <Show when={mirror.off.includes(frameKey)}>
                  <span> · kept as it was</span>
                </Show>
              </Show>
            </Show>
          </div>
          <SpeedMarks speed={speed} width={width} />
          <Show when={whyNot(frameKey)}>{(why) => <p class="fine preview-frame-note">{why()}</p>}</Show>
          <Show when={note()}>
            <p class="fine preview-frame-note">{note()}</p>
          </Show>
        </div>
        <div
          class="preview-device-box"
          style={{
            width: `${Math.floor((width + 2 * BEZEL) * scale())}px`,
            height: `${Math.floor((pageHeight() + 2 * BEZEL) * scale())}px`,
          }}
        >
          <div
            class="preview-device"
            style={{
              width: `${width + 2 * BEZEL}px`,
              height: `${pageHeight() + 2 * BEZEL}px`,
              'border-radius': `${cornerRadius(width)}px`,
              transform: `scale(${scale()})`,
            }}
          >
            {/* Another app gets a frame of its own. The relay keeps its port, so the address of a page may well be
                the one the frame is still loading from the old app, and Chromium drops a second loading of the
                same address while the first is under way: the frame would stay on the old app. */}
            <Show when={appShown()} keyed>
              {(_app) => {
                // A frame is named after its theme when it is made, so the page's script knows the theme before
                // the page's first script runs. Later changes travel as messages, and the script renames the frame.
                const firstName = untrack(() => `ae-preview:${theme()}`);
                // Nothing of the page before is true of this one. What was counted goes on.
                setFrames(key, (before) => ({
                  ...freshFrame(),
                  loads: before?.loads ?? 0,
                  answers: before?.answers ?? 0,
                }));
                return (
                  <iframe
                    ref={(el) => iframes.set(width, el)}
                    title={`${name}: the page`}
                    name={firstName}
                    src={pageUrl() ?? 'about:blank'}
                    // The page may do what an app does, except take the whole window away from the interface.
                    sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads"
                    allow="clipboard-read; clipboard-write; fullscreen"
                    style={{ width: `${width}px`, height: `${pageHeight()}px`, 'color-scheme': theme() }}
                    onLoad={onLoad}
                  />
                );
              }}
            </Show>
          </div>
        </div>
      </section>
    );
  }

  /** Whether the app answers at its address, as the frames found: a dot beside the address says so. */
  const answers = (): 'up' | 'down' | null => {
    if (!webOn() || !pageUrl()) return null;
    const states = shown().map((width) => frames[String(width)]);
    if (states.some((one) => one?.problem === 'unreachable')) return 'down';
    return states.some((one) => one?.ready) ? 'up' : null;
  };
  /** What Reload does: the pages load anew, the address opens on the devices again, a build is installed again. */
  const reloadWords = () => {
    if (webOn() && pageUrl()) {
      return {
        label: 'Reload the preview',
        title:
          deviceKeys().length === 0
            ? 'Load every frame anew'
            : 'Load every frame anew, and open the address or install the build on the devices again',
      };
    }
    if (address() && addressOnDevice()) {
      return { label: 'Open the address again', title: 'Open the address on the devices again' };
    }
    if (buildOnDevice()) return { label: 'Install the app again', title: 'Install the build on the devices again' };
    return { label: 'Reload the preview', title: 'Load every frame anew' };
  };
  const agentName = () => (isByHand(props.task) ? null : (agentOf(props.task)?.name ?? 'the agent'));
  const canAsk = () => props.task.info.state === 'idle' || props.task.info.state === 'asleep';

  return (
    <section class="center preview" aria-label="Preview">
      <Deploys taskId={taskId} />
      <div class="preview-bar">
        <div class="switcher" role="group" aria-label="What to preview on">
          <button
            type="button"
            aria-pressed={!isData()}
            title="The running app: as a page, on the iOS simulator and on the Android emulator, side by side"
            onClick={() => setKind('app')}
          >
            App
          </button>
          <button type="button" aria-pressed={kind() === 'api'} onClick={() => setKind('api')}>
            API
          </button>
          <Show when={hasMetrics() || kind() === 'metrics'}>
            <button type="button" aria-pressed={kind() === 'metrics'} onClick={() => setKind('metrics')}>
              Metrics
            </button>
          </Show>
          <button type="button" aria-pressed={kind() === 'db'} onClick={() => setKind('db')}>
            Database
          </button>
          <Show when={hasPackage() || kind() === 'package'}>
            <button type="button" aria-pressed={kind() === 'package'} onClick={() => setKind('package')}>
              Package
            </button>
          </Show>
          <button type="button" aria-pressed={kind() === 'jobs'} onClick={() => setKind('jobs')}>
            Jobs
          </button>
          <Show when={hasPerf() || kind() === 'perf'}>
            <button type="button" aria-pressed={kind() === 'perf'} onClick={() => setKind('perf')}>
              Perf
            </button>
          </Show>
          <Show when={hasInfra() || kind() === 'infra'}>
            <button type="button" aria-pressed={kind() === 'infra'} onClick={() => setKind('infra')}>
              Infra
            </button>
          </Show>
          <Show when={hasEmails() || kind() === 'emails'}>
            <button type="button" aria-pressed={kind() === 'emails'} onClick={() => setKind('emails')}>
              Emails
            </button>
          </Show>
          {/* A kind the project has nothing for cannot say that it exists: these can be asked about here. */}
          <Show when={missing().some((one) => one.kind !== kind())}>
            <button
              type="button"
              class="more-kinds"
              aria-haspopup="menu"
              title="Kinds of preview this project has nothing for yet, and what each waits for"
              onClick={showMissing}
            >
              More
              <span class="more-caret" aria-hidden="true" />
            </button>
          </Show>
        </div>
        <Show when={loaded() && !isData()}>
          <span class="grow" />
          <span class="preview-address">
            <Show when={answers()}>
              {(state) => (
                <span
                  class="preview-answers"
                  data-state={state()}
                  role="img"
                  aria-label={state() === 'up' ? 'The app answers' : 'Nothing answers at this address'}
                  title={state() === 'up' ? 'The app answers at this address' : 'Nothing answers at this address'}
                />
              )}
            </Show>
            <input
              class="mono"
              type="text"
              aria-label="Address of the running app"
              placeholder="localhost:3000"
              spellcheck={false}
              value={address() ?? ''}
              onChange={(event) => commitAddress(event.currentTarget.value)}
            />
            {/* One press for all that is on show: the frames are loaded anew, a device opens the address again. */}
            <button
              type="button"
              aria-label={reloadWords().label}
              title={reloadWords().title}
              disabled={webOn() && deviceKeys().length === 0 ? !pageUrl() : !address() && !buildOnDevice()}
              onClick={() => {
                if (webOn() && pageUrl()) reloadAll();
                if (deviceKeys().length > 0) setDeviceReloads((n) => n + 1);
              }}
            >
              <ReloadIcon />
            </button>
          </span>
          <span class="fine preview-every">Every frame opens this page</span>
          <span class="grow" />
          <span class="fine">Looks for all</span>
          <div class="switcher preview-theme-all" role="group" aria-label="Theme for all">
            <button
              type="button"
              aria-pressed={settings.theme === 'light'}
              aria-label="Light"
              title="Light, in every frame and device that does not look its own way"
              onClick={() => update({ theme: 'light' })}
            >
              <Sun />
              Light
            </button>
            <button
              type="button"
              aria-pressed={settings.theme === 'dark'}
              aria-label="Dark"
              title="Dark, in every frame and device that does not look its own way"
              onClick={() => update({ theme: 'dark' })}
            >
              <Moon />
              Dark
            </button>
          </div>
        </Show>
      </div>
      <Show when={loaded() && !isData()}>
        <DevicesBar
          frames={frameInfos()}
          hidden={arrangement().hidden}
          onReveal={reveal}
          addOpen={addOpen()}
          onAdd={() => {
            setSetsOpen(false);
            setAddOpen(!addOpen());
          }}
          setsOpen={setsOpen()}
          onSets={() => {
            setAddOpen(false);
            setSetsOpen(!setsOpen());
          }}
          orderOpen={orderOpen()}
          onOrder={() => setOrderOpen(!orderOpen())}
          mirrorOn={mirror.on}
          onMirror={() => (mirror.on ? stopMirror() : startMirror())}
        />
        <Show when={mirror.on}>
          <section class="mirror-strip" aria-label="Mirror">
            <div class="mirror-line">
              <span class="mirror-name">Mirror</span>
              <strong>{mirror.lead !== null ? `${nameOf(mirror.lead)} leads` : 'No frame leads'}</strong>
              <span class="grow mirror-said" role="status">
                <Show
                  when={lastStep()}
                  fallback={
                    <span class="fine">
                      {mirror.paused
                        ? 'Paused: nothing is repeated until you go on.'
                        : 'Do something in the frame that leads: the frames that follow do the same.'}
                    </span>
                  }
                >
                  {(last) => (
                    <>
                      <span class="mono fine">{toTheSecond(last().at)}</span> {last().words}
                      <span class="fine"> · {stepLine(last(), nameOf).repeated}</span>
                      <For each={stepLine(last(), nameOf).problems}>
                        {(problem) => <span class="mirror-problem">{problem}</span>}
                      </For>
                    </>
                  )}
                </Show>
              </span>
              <button
                type="button"
                class="btn small"
                aria-pressed={mirror.paused}
                onClick={() => setMirror('paused', !mirror.paused)}
              >
                {mirror.paused ? 'Go on' : 'Pause'}
              </button>
              <button
                type="button"
                class="btn small ghost"
                aria-expanded={mirror.history}
                disabled={mirror.steps.length === 0}
                onClick={() => setMirror('history', !mirror.history)}
              >
                History <span class="mono">{mirror.steps.length}</span>
              </button>
              <button type="button" class="btn small ghost" onClick={stopMirror}>
                Stop
              </button>
            </div>
            <p class="fine">
              <strong>How it works:</strong> it repeats by the element, not by the point on the screen: the same button
              or field, found by its name, so it works across sizes. Hover and drawing are not repeated. A simulator or
              an emulator opens the app through the preview and follows like a frame; what is done on it, also in the
              Simulator's own window, is repeated too. In an app of its own, a tap and text on its picture here are
              repeated by the element's id (testID, accessibilityIdentifier); its own window gives nothing to repeat. A
              device that cannot find the element is out of step and stops following until you tick Follows again.
            </p>
            <Show when={standingApart().length > 0}>
              <ul class="mirror-apart" aria-label="Devices that do not follow">
                <For each={standingApart()}>
                  {(one) => (
                    <li>
                      <strong>{one.name}</strong> {one.words}
                    </li>
                  )}
                </For>
              </ul>
            </Show>
            <Show when={mirror.history && mirror.steps.length > 0}>
              <ol class="mirror-history" aria-label="What was repeated">
                <For each={[...mirror.steps].reverse()}>
                  {(one) => (
                    <li>
                      <span class="mono fine">{toTheSecond(one.at)}</span> {one.words}
                      <span class="fine">
                        {' '}
                        · {stepLine(one, nameOf).repeated}
                        {stepLine(one, nameOf).problems.length > 0
                          ? ` · ${stepLine(one, nameOf).problems.join(' · ')}`
                          : ''}
                      </span>
                    </li>
                  )}
                </For>
              </ol>
            </Show>
          </section>
        </Show>
      </Show>
      <Show when={!isData() && (widthProblem() ?? problem())}>
        <p class="banner danger flush" role="alert">
          <span class="grow">{widthProblem() ?? problem()}</span>
        </p>
      </Show>
      <Show when={kind() === 'api'}>
        <ApiView taskId={taskId} guess={serving()} />
      </Show>
      <Show when={kind() === 'metrics' && !absent()}>
        <MetricsView taskId={taskId} />
      </Show>
      <Show when={kind() === 'db'}>
        <DatabaseView taskId={taskId} />
      </Show>
      <Show when={kind() === 'package' && !absent()}>
        <PackageView taskId={taskId} />
      </Show>
      <Show when={kind() === 'jobs'}>
        <JobsView taskId={taskId} services={run()?.services ?? []} />
      </Show>
      <Show when={kind() === 'perf' && !absent()}>
        <PerfView taskId={taskId} />
      </Show>
      <Show when={kind() === 'infra' && !absent()}>
        <InfraView taskId={taskId} />
      </Show>
      <Show when={kind() === 'emails' && !absent()}>
        <EmailsView taskId={taskId} />
      </Show>

      <Show when={absent()}>
        {(about) => <NotThere taskId={taskId} about={about()} onThere={nowThere[about().kind]} />}
      </Show>

      <Show when={webOn() && pageUrl()}>
        {/* The same page of the base, while there is a base to set this one against. Nobody sees it. */}
        <seo.BaseFrame />
      </Show>
      <div class="preview-app" hidden={isData()}>
        <Show when={!isData() && loaded()}>
          {/* The tools of the page, down the left: each says what it knows in a number. */}
          <div class="preview-rail" role="group" aria-label="Tools">
            <button
              type="button"
              class="rail-tool"
              aria-pressed={tool() === 'pick'}
              aria-label="Pick an element"
              title="Pick an element of the page to talk about it"
              disabled={!pagesOn()}
              onClick={() => setTool(tool() === 'pick' ? 'none' : 'pick')}
            >
              <Glyph>
                <path d="M3.5 2.5l8.5 4.2-3.8 1.3-1.3 3.8z" />
              </Glyph>
              Pick
            </button>
            <button
              type="button"
              class="rail-tool"
              aria-pressed={tool() === 'draw'}
              aria-label="Draw on the page"
              title="Draw on the page of one width: the drawing goes along with your next message"
              disabled={!pagesOn()}
              onClick={() => setTool(tool() === 'draw' ? 'none' : 'draw')}
            >
              <Glyph>
                <path d="M10.5 2.5l3 3L6 13H3v-3z" />
              </Glyph>
              Draw
            </button>
            <span class="rail-gap" aria-hidden="true" />
            <button
              type="button"
              class="rail-tool"
              aria-pressed={drawer() === 'requests'}
              aria-label={requestsLabel()}
              title="What the page asks its services for: every request it makes, on one line of time"
              disabled={!pagesOn()}
              onClick={() => toggleDrawer('requests')}
            >
              <Glyph>
                <path d="M5 13V3M2.5 5.5L5 3l2.5 2.5M11 3v10M8.5 10.5L11 13l2.5-2.5" />
              </Glyph>
              Requests{' '}
              <Show when={asking() !== null && requested().list.length > 0}>
                <span class="tool-count" classList={{ bad: failedCount() > 0 }} aria-hidden="true">
                  {failedCount() > 0 ? failedCount() : requested().list.length}
                </span>
              </Show>
            </button>
            {/* The number of SEO is always there, hidden at none: it is read the same way whether shown or not. */}
            <button
              type="button"
              class="rail-tool"
              aria-pressed={drawer() === 'seo'}
              aria-label={seoLabel()}
              title="What a search robot finds wrong with the page on show, and what it does not get of it without JavaScript"
              disabled={!pagesOn()}
              onClick={() => toggleDrawer('seo')}
            >
              <Glyph>
                <circle cx="7" cy="7" r="4.5" />
                <path d="M10.5 10.5L14 14" />
              </Glyph>
              SEO{' '}
              <span
                class="tool-count count"
                classList={{
                  warn: !seoBadge(seo.result()).bad,
                  bad: seoBadge(seo.result()).bad,
                  none: seoBadge(seo.result()).count === 0,
                }}
                aria-hidden="true"
              >
                {seo.result() ? seoBadge(seo.result()).count : '–'}
              </span>
            </button>
            <button
              type="button"
              class="rail-tool"
              aria-pressed={drawer() === 'speed'}
              aria-busy={speed.going() !== null}
              aria-label={speedLabel()}
              title="How fast the page on show loads in a real browser: when its largest thing is drawn, what moves, how long scripts hold it up"
              disabled={!pagesOn()}
              onClick={() => toggleDrawer('speed')}
            >
              <Glyph>
                <path d="M2.5 11.5a5.5 5.5 0 1 1 11 0" />
                <path d="M8 11.5l2.5-3" />
              </Glyph>
              Speed{' '}
              <Show when={speed.going()}>
                <span class="rail-busy" aria-hidden="true" />
              </Show>
              <Show when={!speed.going() && (speedBadge(speed.result())?.count ?? 0) > 0}>
                <span
                  class="tool-count"
                  classList={{ warn: !speedBadge(speed.result())!.poor, bad: speedBadge(speed.result())!.poor }}
                  aria-hidden="true"
                >
                  {speedBadge(speed.result())!.count}
                </span>
              </Show>
            </button>
            <span class="rail-gap" aria-hidden="true" />
            <button
              type="button"
              class="rail-tool"
              disabled={
                !pagesOn() || shotRefused() !== null || shooting() || shotPlan(shown(), shotRoom()).take.length === 0
              }
              aria-busy={shooting()}
              title={shotRefused() ?? shotWords(shown(), shotRoom(), MAX_PICTURES)}
              onClick={() => void shoot()}
            >
              <Glyph>
                <rect x="2" y="4.5" width="12" height="9" rx="1.5" />
                <circle cx="8" cy="9" r="2.3" />
                <path d="M5.5 4.5l1-2h3l1 2" />
              </Glyph>
              Screenshot
            </button>
          </div>
        </Show>
        <div class="preview-main">
          <Show when={!isData() && loaded() && (hint() || webOn())}>
            <div class="preview-tool-line">
              <Show when={hint()}>{(said) => <span class="fine on">{said()}</span>}</Show>
              <span
                class="fine preview-shot-line"
                classList={{ failed: lastShot()?.failed === true && !shooting() && !shotRefused() }}
                role="status"
                aria-label="About the screenshot"
              >
                {shotLine()}
              </span>
            </div>
          </Show>
          <div class="preview-work">
            <div class="preview-stage" ref={watchStage} data-fit={fit()} classList={{ dragging: dragging() !== null }}>
              <Show when={loaded()} fallback={<p class="bottom-note">Reading the preview of this task</p>}>
                <Show when={!isData()}>
                  <Show when={webOn() || deviceKeys().length === 0}>
                    <Switch>
                      <Match when={!address()}>
                        <NothingRuns />
                      </Match>
                      <Match when={!pageUrl()}>
                        <Show when={!problem()}>
                          <p class="bottom-note">Opening the preview</p>
                        </Show>
                      </Match>
                    </Switch>
                  </Show>
                  <Show when={settings.widths.length === 0 && deviceKeys().length === 0}>
                    <div class="center-note">
                      <h2>Nothing is on the screen</h2>
                      <p>Add a browser width, a simulator or an emulator to see the app.</p>
                      <div class="actions">
                        <button type="button" class="btn small" onClick={() => setAddOpen(true)}>
                          Add devices
                        </button>
                      </div>
                    </div>
                  </Show>
                  {/* Every frame stays where it was made: moving a page's frame would load it anew. Where each
                      stands is its CSS order, so a frame that is moved, hidden or shown alone keeps its page. */}
                  <div class="preview-frames" data-fit={fit()}>
                    <Show when={pageUrl()}>
                      <For each={shown()}>{(width) => <Frame width={width} />}</For>
                    </Show>
                    <For each={deviceKeys()}>
                      {(key) => {
                        const device = deviceOf(key)!;
                        return (
                          <DeviceFrame
                            taskId={taskId}
                            device={device}
                            listed={listedOf(device)}
                            address={address()}
                            reloads={deviceReloads()}
                            startNow={justAdded().includes(key)}
                            onStarted={() => setJustAdded((now) => now.filter((one) => one !== key))}
                            shows={showsOf(key)}
                            onShows={(shows) => setDeviceShows({ ...deviceShows(), [key]: shows })}
                            themeForAll={settings.theme}
                            own={settings.themes[key] ?? null}
                            onOwn={(theme) => setOwnTheme(key, theme)}
                            scale={scale()}
                            box={{
                              width: points[key]?.[0] ?? PLACEHOLDER.width,
                              height: points[key]?.[1] ?? PLACEHOLDER.height,
                            }}
                            onPoints={(now) => {
                              const before = points[key];
                              if (now?.[0] !== before?.[0] || now?.[1] !== before?.[1]) setPoints(key, now);
                            }}
                            onLive={(state) => setLive_(key, state)}
                            onChanged={listSoon}
                            onView={drawn().includes(key) && inView[key] !== false}
                            every={pollEvery(
                              drawn().filter((one) => !one.startsWith('w:') && inView[one] !== false).length,
                            )}
                            gate={gate}
                            order={order().indexOf(key)}
                            hidden={!drawn().includes(key)}
                            mirror={mirrorOf(key)}
                            onWay={(way) => setWays(key, way)}
                            onLead={() => leadFrom(key)}
                            onFollow={(yes) => follow(key, yes)}
                            onApp={(action) => mirroredApp(key, action)}
                            pictureRefusal={() =>
                              props.task.info.config?.images === false
                                ? `${agentOf(props.task)?.name ?? props.task.info.agentId} does not take pictures`
                                : shotRoom() <= 0
                                  ? `A message takes ${MAX_PICTURES} pictures at most. Leave one out to make room.`
                                  : null
                            }
                            onSeeBig={() => seeBig(key)}
                            onHide={() => hide(key, true)}
                            onRemove={() => removeDevice(key)}
                            onStep={(by) => step(key, by)}
                            onGrab={(event) => grab(key, event, 'frames')}
                            ref={frameRef(key)}
                          />
                        );
                      }}
                    </For>
                  </div>
                  <Show when={dragging()}>
                    {(now) => (
                      <span class="drag-label" style={{ left: `${now().x + 14}px`, top: `${now().y + 14}px` }}>
                        {now().after === 'first' ? 'Put first' : `Put after ${now().after}`}
                      </span>
                    )}
                  </Show>
                </Show>
              </Show>
            </div>
            <Show when={orderOpen() && !isData()}>
              <OrderPanel
                frames={frameInfos()}
                pinned={arrangement().pinned}
                hidden={arrangement().hidden}
                byKind={arrangement().byKind}
                moving={dragging()?.key ?? null}
                onPin={(key) => arrange({ pinned: key })}
                onHide={hide}
                onStep={step}
                onGrab={(key, event) => grab(key, event, 'rows')}
                onByKind={(byKind) => arrange({ byKind })}
                onSaveSet={() => {
                  setAddOpen(false);
                  setSetsOpen(true);
                }}
                onClose={() => setOrderOpen(false)}
              />
            </Show>
            <Show when={addOpen() && !isData()}>
              <AddDevices
                presets={PRESET_WIDTHS}
                custom={settings.custom}
                widths={settings.widths}
                onToggleWidth={toggleWidth}
                onAddWidth={addWidth}
                onRemoveCustom={removeCustom}
                lists={lists()}
                onLookAgain={() => void loadLists()}
                onScreen={allKeys()}
                onToggleDevice={toggleDevice}
                onClose={() => setAddOpen(false)}
              >
                <SetsBox
                  sets={arrangement().sets}
                  onScreen={allKeys()}
                  onSave={saveSet}
                  onShow={showSet}
                  onDrop={dropSet}
                  mode={setMode()}
                  onMode={setSetMode}
                />
              </AddDevices>
            </Show>
            <Show when={setsOpen() && !isData()}>
              <div
                class="sets-pop"
                role="dialog"
                aria-label="Sets of devices"
                onKeyDown={(event) => {
                  if (event.key === 'Escape') setSetsOpen(false);
                }}
              >
                <button
                  type="button"
                  class="icon-button sets-close"
                  aria-label="Close the sets"
                  onClick={() => setSetsOpen(false)}
                >
                  <Icon.Close />
                </button>
                <SetsBox
                  sets={arrangement().sets}
                  onScreen={allKeys()}
                  onSave={saveSet}
                  onShow={showSet}
                  onDrop={dropSet}
                  mode={setMode()}
                  onMode={setSetMode}
                />
              </div>
            </Show>
          </div>
          <Show when={webOn() && loaded() && pageUrl() && drawer()}>
            <div class="preview-drawer">
              {/* One cross for the panel on show, in the corner of its head: the panels keep their own heads. */}
              <button
                type="button"
                class="icon-button preview-drawer-close"
                aria-label={`Close ${drawer() === 'requests' ? 'requests' : drawer() === 'seo' ? 'SEO' : 'Speed'}`}
                onClick={() => showDrawer(null)}
              >
                <Icon.Close />
              </button>
              <Switch>
                <Match when={drawer() === 'requests'}>
                  <ScreenRequests
                    taskId={taskId}
                    list={requested().list}
                    full={requested().full}
                    relay={origin()}
                    app={address()}
                    page={asking() === null ? '/' : (frames[String(asking())]?.path ?? '/')}
                    agentName={agentName()}
                    canAsk={canAsk()}
                    onAnew={() => {
                      const width = asking();
                      if (width === null) return;
                      setRequested({ list: [], full: false });
                      reload(width, false);
                    }}
                  />
                </Match>
                <Match when={drawer() === 'seo'}>
                  <SeoPanel
                    seo={seo}
                    taskId={taskId}
                    cwd={props.task.info.cwd}
                    origin={origin()}
                    app={address()}
                    agentName={agentName()}
                    canAsk={canAsk()}
                  />
                </Match>
                <Match when={drawer() === 'speed'}>
                  <SpeedPanel
                    speed={speed}
                    taskId={taskId}
                    cwd={props.task.info.cwd}
                    agentName={agentName()}
                    canAsk={canAsk()}
                  />
                </Match>
              </Switch>
            </div>
          </Show>
        </div>
      </div>
      <Show when={loaded() && !isData() && onScreen().length > 0}>
        <div class="statusline">
          <Show when={webOn() && pageUrl()}>
            <span class="mono">
              {joinAddress(relay()!.target, parts()!.path)}
              {settings.address === null ? ', the dev server of this task' : ''}
            </span>
            <span>
              {shown().every((width) => frames[String(width)]?.hot)
                ? 'The page reloads itself when the code changes.'
                : 'Reloads when the code changes.'}
            </span>
            <Show when={reloadedAt()}>{(at) => <span>Reloaded at {clock(at())} after a change.</span>}</Show>
          </Show>
          <Show
            when={statesLine(
              frameInfos()
                .filter((one) => one.type !== 'width')
                .map((one) => (one.state === 'page' ? 'unknown' : one.state)),
            )}
          >
            {(line) => <span>{line()}</span>}
          </Show>
          <Show when={mirror.on}>
            <span>
              {standingLine(
                mirror.lead !== null ? nameOf(mirror.lead) : null,
                takingPart()
                  .filter((key) => roleOf(key) === 'follow')
                  .map(nameOf),
                onScreen()
                  .filter((key) => key !== mirror.lead && roleOf(key) !== 'follow')
                  .map(nameOf),
              )}
            </span>
          </Show>
          <span class="grow" />
          <span class="sr-only" role="status">
            {said()}
          </span>
          <span class="preview-fit-row">
            <Show when={fit() === 'one'}>
              <button type="button" class="btn tiny ghost" aria-label="The frame before" onClick={() => turn(-1)}>
                ‹
              </button>
              <span class="mono">
                {Math.max(
                  1,
                  order()
                    .filter((key) => !isHidden(key))
                    .indexOf(drawn()[0] ?? '') + 1,
                )}{' '}
                of {order().filter((key) => !isHidden(key)).length}
              </span>
              <button type="button" class="btn tiny ghost" aria-label="The frame after" onClick={() => turn(1)}>
                ›
              </button>
            </Show>
            <span class="fine">Fit</span>
            <div class="switcher preview-fit" role="group" aria-label="Fit">
              <button type="button" aria-pressed={fit() === 'all'} onClick={() => setFit('all')}>
                All on screen
              </button>
              <button type="button" aria-pressed={fit() === 'row'} onClick={() => setFit('row')}>
                One row, scroll sideways
              </button>
              <button type="button" aria-pressed={fit() === 'one'} onClick={() => setFit('one')}>
                One at a time
              </button>
            </div>
            <span class="mono">{scaleLabel(scale())}</span>
          </span>
        </div>
      </Show>
    </section>
  );
}
