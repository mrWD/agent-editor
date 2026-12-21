import {
  createEffect,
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
import { core } from '../core/client';
import { createKept } from '../core/kept';
import { BEZEL, buildLine, buildWords, deviceKeys, readBuilds, touchOn } from '../core/preview';
import type { Device, DeviceBuild, DeviceShows, DeviceTouch, InstalledApp, Theme } from '../core/preview';
import { frameWidth, type ShownDevice } from '../core/devices';
import { mirrorWay, readNativeTarget, type MirrorWay, type NativeAction, type NativeTarget } from '../core/mirror';
import { addPictures } from './Pictures';
import { Handle, MoreMenu, type Gate } from './PreviewFrames';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const two = (n: number) => String(n).padStart(2, '0');
/** "14:02:07": the picture changes every second, so the second is told. */
const toTheSecond = (at: number) => {
  const date = new Date(at);
  return `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
};

/** A device that gave no picture this many times in a row is no longer on show. One slow answer is not the end of it. */
const GIVES_UP_AFTER = 3;
/** How soon after a touch the screen is asked for again: the device needs a moment to draw what the touch did. */
const AFTER_TOUCH_MS = 250;
/** The choice "another build, by its path" among the builds that were found. */
const TYPED = 'typed';
/** Device Hub's own places of the fold: closed, half open as a book, open flat. */
const FOLDS = [
  { angle: 180, label: 'Open' },
  { angle: 130, label: 'Half open' },
  { angle: 0, label: 'Closed' },
] as const;

/** The device a frame shows, as the core said when it opened the address on it, installed a build or started it. */
type Shown = {
  id: string;
  name: string;
  /** What is on it: the address as it was typed, the name of the build, or "its own screen". */
  address: string;
  app?: InstalledApp;
  startedHere: boolean;
  touch?: boolean;
  touchNeeds?: string | null;
  /** Whether it can be turned from here. */
  rotate?: boolean;
};

/** How a device stands in the Mirror while it is on, as the Preview tells its frame. */
export type DeviceMirror = {
  role: 'lead' | 'follow' | 'off';
  /** Follows is unticked: it is kept as it was. */
  off: boolean;
  /** Why it could not repeat the last thing it was asked, when it could not: it follows no more until ticked again. */
  outOfStep: string | null;
  /** Why it does not follow although it is ticked to, when that is not plain: another kind of thing leads. */
  why: string | null;
  /** The app's page on it talks to the core. */
  page: boolean;
};

/** What the Preview hands a device's frame. */
export type DeviceFrameProps = {
  taskId: string;
  device: ShownDevice;
  /** The device as the core listed it last: `undefined` before the list came, `null` when it is not there. */
  listed: Device | null | undefined;
  /** The address of the running app. `null` when nothing runs. */
  address: string | null;
  /** Goes up by one each time Reload is pressed. */
  reloads: number;
  /** It was just put on the screen: one that is off is started at once. */
  startNow: boolean;
  onStarted: () => void;
  shows: DeviceShows;
  onShows: (shows: DeviceShows) => void;
  /** How the frames look when they follow the theme for all, and this device's own look when it has one. */
  themeForAll: Theme;
  own: Theme | null;
  onOwn: (theme: Theme | null) => void;
  /** How much smaller than life the frames are drawn, and the size this one is laid out at, in its points. */
  scale: number;
  box: { width: number; height: number };
  onPoints: (points: [number, number] | null) => void;
  /** Whether its picture is wanted: on the screen, not hidden, the window looked at. */
  onView: boolean;
  /** How often a picture is asked for now. */
  every: number;
  gate: Gate;
  /** How it stands, told as it changes: running once its screen is shown, starting while it starts. */
  onLive: (state: 'running' | 'starting' | null) => void;
  /** It was started, or stopped answering: the list of devices is asked again. */
  onChanged: () => void;
  /** Where it stands among the frames, for CSS: the frames are never moved in the page, or they would load anew. */
  order: number;
  hidden: boolean;
  /** How it stands in the Mirror, or `null` while the Mirror is off. */
  mirror: DeviceMirror | null;
  /** How it can take part in the Mirror, told whenever that changes. */
  onWay: (way: MirrorWay) => void;
  onLead: () => void;
  onFollow: (yes: boolean) => void;
  /** A tap or text in an app of its own on it, while it leads: the Preview has the others do the same. */
  onApp: (action: NativeAction) => void;
  /** Why no picture can go with a message, when none can. */
  pictureRefusal: () => string | null;
  onSeeBig: () => void;
  onHide: () => void;
  onRemove: () => void;
  onStep: (by: number) => void;
  onGrab: (event: PointerEvent) => void;
  ref: (el: HTMLElement) => void;
};

/**
 * One simulator or emulator among the frames of the Preview.
 *
 * A device cannot be put into a page. What is shown is a picture of its screen, asked of the
 * core again and again for as long as the frame is in view; with many devices each is asked
 * less often. A press on the picture is a tap on the device and a drag a swipe; its buttons,
 * typing, how it looks and what it shows are behind its "⋯". Taking it off the screen, or
 * leaving the Preview, lets it go: the core shuts down a device it started for it.
 */
export function DeviceFrame(props: DeviceFrameProps): JSX.Element {
  // eslint-disable-next-line solid/reactivity -- a frame is made anew for another device, so neither changes under it
  const { taskId, device } = props;
  const slot = device.key;
  const words = device.kind === 'ios' ? 'simulator' : device.usb ? 'device' : 'emulator';
  const [shown, setShown] = createSignal<Shown | null>(null);
  const [opening, setOpening] = createSignal(false);
  const [problem, setProblem] = createSignal<string | null>(null);
  const [picture, setPicture] = createSignal<string | null>(null);
  const [takenAt, setTakenAt] = createSignal<number | null>(null);
  const [builds, setBuilds] = createSignal<DeviceBuild[] | null>(null);
  const [lookedAt, setLookedAt] = createSignal(Date.now());
  const [choice, setChoice] = createKept<string | null>(`task:${taskId}:preview.${slot}.build`, null);
  const [typedPath, setTypedPath] = createKept(`task:${taskId}:preview.${slot}.buildPath`, '');
  const buildSays = buildWords(device.kind);
  const [typed, setTyped] = createSignal('');
  /** How far it is open, for a simulator that folds; `null` while that is not known. */
  const [fold, setFold] = createSignal<number | null>(null);
  const [said, setSaid] = createSignal<string | null>(null);
  let pressed: { x: number; y: number } | null = null;
  /** What was under the last tap while it led in an app of its own: text typed next goes into that field. */
  let lastTapped: NativeTarget | null = null;
  let asked = false;
  let gone = false;
  let mark: string | null = null;
  let failures = 0;
  let asking = false;
  let held: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reloadsSeen = untrack(() => props.reloads);

  const state = () => (shown() ? 'running' : (props.listed?.state ?? 'unknown'));
  const stateWord = () => {
    if (opening()) return props.listed?.state === 'off' ? 'starting' : 'opening';
    if (props.listed === null) return 'not found';
    return state() === 'unknown' ? 'looking' : state();
  };
  const show = (next: string | null) => {
    const before = held;
    held = next;
    setPicture(next);
    if (before) URL.revokeObjectURL(before);
  };
  const forgetPicture = () => {
    show(null);
    setTakenAt(null);
    mark = null;
  };

  const lookForBuilds = async () => {
    try {
      const found = readBuilds(await core.request('devices.builds', { taskId, kind: device.kind }));
      if (gone) return;
      setLookedAt(Date.now());
      setBuilds(found);
    } catch (error) {
      if (gone) return;
      setBuilds([]);
      setProblem(message(error));
    }
  };
  const chosen = () => {
    const made = choice();
    const listed = builds() ?? [];
    if (made === TYPED || listed.some((build) => build.path === made)) return made;
    return listed[0]?.path ?? TYPED;
  };
  const buildPath = () => (chosen() === TYPED ? typedPath().trim() : (chosen() ?? ''));

  /** Whether there is something to put on the device: the app's address, a build, or (for a watch) its own screen. */
  const canOpen = () => {
    if (props.shows === 'build') return buildPath() !== '';
    return device.browser ? props.address !== null : true;
  };

  createEffect(() =>
    props.onLive(shown() ? 'running' : opening() && props.listed?.state === 'off' ? 'starting' : null),
  );

  /** Asks for the screen and shows it, then asks again after a while. Only one asking is ever on its way. */
  const watch = async () => {
    clearTimeout(timer);
    if (gone || !shown() || asking) return;
    // A frame out of view, hidden, or in a window nobody looks at needs no pictures. It asks again when it is seen.
    if (!props.onView || document.hidden) {
      timer = setTimeout(() => void watch(), 1000);
      return;
    }
    const started = Date.now();
    const of = shown()!.id;
    const wanted = () => !gone && shown()?.id === of;
    asking = true;
    try {
      const screen = await props.gate.run(() =>
        core.request<{ at: number; mark: string; png?: string; points?: [number, number] | null }>('devices.screen', {
          taskId,
          slot,
          have: mark,
        }),
      );
      if (wanted()) {
        if (screen.png) {
          const bytes = Uint8Array.from(atob(screen.png), (letter) => letter.charCodeAt(0));
          show(URL.createObjectURL(new Blob([bytes], { type: 'image/png' })));
          mark = screen.mark;
        }
        props.onPoints(Array.isArray(screen.points) ? screen.points : null);
        setTakenAt(screen.at);
        if (failures > 0) setProblem(null);
        failures = 0;
      }
    } catch (error) {
      if (wanted()) {
        failures += 1;
        setProblem(message(error));
        forgetPicture();
        if (failures >= GIVES_UP_AFTER) {
          // It stopped answering: it is let go, and the list says how it stands now.
          await leave();
          props.onChanged();
        }
      }
    } finally {
      asking = false;
    }
    if (!gone && shown()) timer = setTimeout(() => void watch(), Math.max(0, props.every - (Date.now() - started)));
  };

  /** Starts the device when it is off, puts on it what it shows, and starts asking for its screen. */
  const open = async () => {
    if (opening() || gone || !canOpen()) return;
    asked = true;
    failures = 0;
    setOpening(true);
    setProblem(null);
    props.onStarted();
    try {
      const base = { taskId, slot, kind: device.kind, id: device.id };
      const opened =
        props.shows === 'build'
          ? await core.request<Shown>('devices.install', { ...base, path: buildPath() })
          : device.browser
            ? await core.request<Shown>('devices.open', { ...base, address: props.address })
            : await core.request<Shown>('devices.start', base);
      if (gone) return;
      if (shown()?.id !== opened.id) forgetPicture();
      setShown(opened);
      void watch();
    } catch (error) {
      if (!gone) setProblem(message(error));
    } finally {
      setOpening(false);
      if (!gone) props.onChanged();
    }
  };

  const leave = async () => {
    clearTimeout(timer);
    setShown(null);
    forgetPicture();
    setTyped('');
    setFold(null);
    foldAsked = false;
    if (asked) await core.request('devices.close', { taskId, slot }).catch(() => {});
  };

  const ask = (method: string, more: Record<string, unknown> = {}) => {
    setProblem(null);
    return core.request(method, { taskId, slot, ...more }).catch((error) => {
      setProblem(message(error));
      throw error;
    });
  };
  const soon = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void watch(), AFTER_TOUCH_MS);
  };
  const touch = async (what: DeviceTouch) => {
    try {
      await ask('devices.input', what);
      soon();
      return true;
    } catch {
      return false;
    }
  };
  const setScheme = (theme: Theme) => ask('devices.scheme', { scheme: theme }).then(soon, () => {});
  const rotate = () => ask('devices.rotate').then(soon, () => {});
  const front = () => void ask('devices.front').catch(() => {});
  const setFolded = (angle: number) =>
    ask('devices.fold', { angle })
      .then((answer) => {
        setFold((answer as { angle: number }).angle);
        soon();
      })
      .catch(() => {});
  /** Whether the simulator on show was asked how far it is open: once is enough. */
  let foldAsked = false;
  /** Asks a simulator how far it is open: only one that folds, with idb here, answers. */
  const lookAtFold = () => {
    if (device.kind !== 'ios' || !shown()?.touch || fold() !== null || foldAsked) return;
    foldAsked = true;
    core
      .request<{ angle: number }>('devices.fold', { taskId, slot })
      .then((answer) => setFold(answer.angle))
      .catch(() => {});
  };

  /** Puts the picture on show into the next message. */
  const screenshot = async () => {
    const now = picture();
    if (!now) return;
    try {
      const blob = await (await fetch(now)).blob();
      await addPictures(taskId, [new File([blob], `screenshot, ${device.name}.png`, { type: 'image/png' })]);
      setSaid(`A picture of ${device.name} is in your message.`);
    } catch (error) {
      setProblem(message(error));
    }
  };

  /** Where the picture is drawn inside its element: it keeps its own shape, so there may be room beside it. */
  const screenBox = (image: HTMLImageElement) => {
    const box = image.getBoundingClientRect();
    const [width, height] = [image.naturalWidth, image.naturalHeight];
    if (!width || !height) return { left: box.left, top: box.top, width: box.width, height: box.height };
    const fit = Math.min(box.width / width, box.height / height);
    const [drawnWidth, drawnHeight] = [width * fit, height * fit];
    return {
      left: box.left + (box.width - drawnWidth) / 2,
      top: box.top + (box.height - drawnHeight) / 2,
      width: drawnWidth,
      height: drawnHeight,
    };
  };
  const onPress = (event: PointerEvent & { currentTarget: HTMLImageElement }) => {
    if (event.button !== 0) return;
    pressed = { x: event.clientX, y: event.clientY };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  };
  /** How it takes part in the Mirror: through the app's page on it, through an app of its own, or not, and why. */
  const way = (): MirrorWay =>
    mirrorWay({
      family: device.family,
      browser: device.browser,
      kind: device.kind,
      shows: props.shows,
      app: Boolean(shown()?.app),
      touch: Boolean(shown()?.touch),
    });
  createEffect(() => props.onWay(way()));
  /** It leads in an app of its own: what is tapped on its picture is described, so the others find the same element. */
  const leadsApp = () => props.mirror?.role === 'lead' && way().by === 'app';
  const tapAndTell = async (what: DeviceTouch) => {
    try {
      const answer = (await ask('devices.input', { ...what, describe: true })) as { element?: unknown };
      soon();
      lastTapped = readNativeTarget(answer.element);
      props.onApp({ kind: 'tap', target: lastTapped });
    } catch {
      // Said under the frame already.
    }
  };
  const onRelease = (event: PointerEvent & { currentTarget: HTMLImageElement }) => {
    const began = pressed;
    pressed = null;
    if (!began) return;
    const what = touchOn(screenBox(event.currentTarget), began, { x: event.clientX, y: event.clientY });
    if (what) void (what.what === 'tap' && leadsApp() ? tapAndTell(what) : touch(what));
  };
  const type = async (event: SubmitEvent) => {
    event.preventDefault();
    const text = typed();
    if (!text || !(await touch({ what: 'text', text }))) return;
    setTyped('');
    if (leadsApp()) props.onApp({ kind: 'text', target: lastTapped?.kind === 'field' ? lastTapped : null, text });
  };

  onMount(() => {
    if (props.shows === 'build') void lookForBuilds();
    const stopEvents = core.onEvent((event) => {
      // The core was reached anew: it may be another core, which shows no device.
      if (event.event !== 'link.open') return;
      clearTimeout(timer);
      setShown(null);
      forgetPicture();
    });
    const onVisible = () => {
      if (!document.hidden && shown()) void watch();
    };
    document.addEventListener('visibilitychange', onVisible);
    onCleanup(() => {
      gone = true;
      stopEvents();
      document.removeEventListener('visibilitychange', onVisible);
      clearTimeout(timer);
      if (held) URL.revokeObjectURL(held);
      // Taken off the screen, or the Preview left: the device is let go.
      if (asked) void core.request('devices.close', { taskId, slot }).catch(() => {});
    });
  });

  // A device that runs is shown at once; one that is off waits for Start, unless it was just put on the screen.
  // A build is installed only when asked: the frame lists what there is to choose from first.
  createEffect(() => {
    const listed = props.listed;
    if (shown() || opening() || problem() || !listed || props.shows !== 'address') return;
    if ((listed.state === 'running' || (props.startNow && listed.state === 'off')) && canOpen()) void untrack(open);
  });

  // Back in view: a picture at once, not after the wait.
  createEffect(
    on(
      () => props.onView,
      (now) => {
        if (now && shown()) void watch();
      },
      { defer: true },
    ),
  );

  // Reload, or another address: the address is opened again on the device.
  createEffect(
    on(
      () => [props.reloads, props.address] as const,
      (now, before) => {
        if (before && now[0] === before[0] && now[1] === before[1]) return;
        const pressedReload = now[0] !== reloadsSeen;
        reloadsSeen = now[0];
        if (!shown()) return;
        if (shown()!.app || !device.browser) {
          if (pressedReload) void open();
          return;
        }
        if (!props.address) void leave();
        else void open();
      },
      { defer: true },
    ),
  );

  // The other of the two was picked: what is on the device was the first one's. What another device
  // shows is kept beside this one's: a change there must not take this one's app off its screen.
  createEffect(
    on(
      () => props.shows,
      (shows, before) => {
        if (shows === before) return;
        setProblem(null);
        if (shown()) void leave();
        if (shows === 'build') void lookForBuilds();
      },
      { defer: true },
    ),
  );

  // A device that follows the theme for all is told when that changes.
  createEffect(
    on(
      () => props.themeForAll,
      (theme) => {
        if (shown() && props.own === null) void setScheme(theme);
      },
      { defer: true },
    ),
  );

  /** The look it is shown in: "As all", or its own. */
  const setLook = (theme: Theme | null) => {
    props.onOwn(theme);
    if (shown()) void setScheme(theme ?? props.themeForAll);
  };

  const stateLine = () => [device.system || null, stateWord()].filter(Boolean).join(' · ');
  /** What the frame says of the Mirror beyond its role: why it is left out, or what it waits for. */
  const mirrorNote = () => {
    const now = props.mirror;
    if (!now) return null;
    const how = way();
    if (how.by === 'none') return how.why;
    if (now.why) return now.why;
    if (now.outOfStep !== null) {
      return `Out of step: ${now.outOfStep}. Bring it to the same screen by hand, then tick Follows.`;
    }
    if (how.by === 'page' && shown() && !now.page) return 'Waiting for the app’s page on it to talk to the preview.';
    if (how.by === 'app' && now.role === 'lead')
      return 'Taps and text on its picture here repeat; swipes and buttons do not.';
    return null;
  };
  const screenStyle = () => ({
    width: `${Math.floor((props.box.width + 2 * BEZEL) * props.scale)}px`,
    height: `${Math.floor((props.box.height + 2 * BEZEL) * props.scale)}px`,
  });

  return (
    <section
      ref={props.ref}
      class="preview-frame device-frame"
      classList={{ leads: props.mirror?.role === 'lead' }}
      aria-label={`${device.name}, ${words}`}
      data-key={slot}
      hidden={props.hidden}
      style={{ order: props.order, width: `${frameWidth(props.box.width, props.scale)}px` }}
    >
      <div class="preview-frame-top">
        <div class="preview-frame-head">
          <Handle name={device.name} onStep={(by) => props.onStep(by)} onGrab={(event) => props.onGrab(event)} />
          <span class="frame-dot" data-state={state()} aria-hidden="true" />
          <h3 class="grow" title={`${device.name}, ${device.system}`}>
            {device.name}
          </h3>
          <MoreMenu name={device.name}>
            {(close) => (
              <div class="frame-menu-body" ref={() => lookAtFold()}>
                <p class="frame-menu-title">
                  <strong>{device.name}</strong> <span class="fine">{device.system}</span>
                </p>
                <p class="fine">
                  <Show when={shown()} fallback={`It is ${stateWord()}. One that is off starts when you press Start.`}>
                    {(now) => (
                      <>
                        {now().startedHere
                          ? 'Started here: it shuts down when you leave Preview.'
                          : 'It was running already, so it stays on when you leave Preview.'}{' '}
                        {now().touch
                          ? 'Press on its picture to tap, drag to swipe.'
                          : (now().touchNeeds ?? 'Tap and type in its own window.')}
                        <Show when={now().app}>{(app) => ` ${app().name} stays installed on it.`}</Show>
                      </>
                    )}
                  </Show>
                </p>
                <Show when={shown()}>
                  {(now) => (
                    <p class="fine frame-menu-shows">
                      {now().address} on {now().name}
                      <Show when={now().app?.id}>{(id) => <span class="mono"> {id()}</span>}</Show>
                      <Show when={takenAt()}>{(at) => <span>. Picture taken at {toTheSecond(at())}.</span>}</Show>
                    </p>
                  )}
                </Show>
                <div class="frame-menu-actions">
                  <button
                    type="button"
                    class="btn small ghost"
                    onClick={() => {
                      close();
                      props.onSeeBig();
                    }}
                  >
                    See it big
                  </button>
                  <Show when={shown()?.rotate}>
                    <button type="button" class="btn small ghost" onClick={() => void rotate()}>
                      Rotate
                    </button>
                  </Show>
                  <Show when={picture()}>
                    <button
                      type="button"
                      class="btn small ghost"
                      disabled={props.pictureRefusal() !== null}
                      title={props.pictureRefusal() ?? 'Puts the picture of its screen into your message'}
                      onClick={() => void screenshot()}
                    >
                      Screenshot
                    </button>
                  </Show>
                  <Show when={device.kind === 'ios' && shown()}>
                    <button type="button" class="btn small ghost" onClick={front}>
                      Bring the Simulator forward
                    </button>
                  </Show>
                </div>
                <Show when={shown()?.touch}>
                  <div class="device-keys" role="group" aria-label={`The buttons of ${device.name}`}>
                    <For each={deviceKeys(device.kind)}>
                      {(one) => (
                        <button
                          type="button"
                          class="btn small"
                          onClick={() => void touch({ what: 'key', key: one.key })}
                        >
                          {one.label}
                        </button>
                      )}
                    </For>
                    <form class="device-type" onSubmit={(event) => void type(event)}>
                      <input
                        type="text"
                        aria-label={`Type on ${device.name}`}
                        placeholder="Type on the device"
                        autocomplete="off"
                        spellcheck={false}
                        value={typed()}
                        onInput={(event) => setTyped(event.currentTarget.value)}
                      />
                      <button type="submit" class="btn small" disabled={!typed()}>
                        Type
                      </button>
                    </form>
                    <button
                      type="button"
                      class="btn small ghost"
                      onClick={() => void touch({ what: 'key', key: 'enter' })}
                    >
                      Enter
                    </button>
                    <button
                      type="button"
                      class="btn small ghost"
                      aria-label="Delete the letter before the cursor"
                      onClick={() => void touch({ what: 'key', key: 'delete' })}
                    >
                      Delete
                    </button>
                  </div>
                </Show>
                <Show when={fold() !== null}>
                  <div class="frame-menu-row">
                    <span class="fine">Fold</span>
                    <div class="switcher" role="group" aria-label={`How far ${device.name} is open`}>
                      <For each={FOLDS}>
                        {(one) => (
                          <button
                            type="button"
                            aria-pressed={Math.abs((fold() ?? -99) - one.angle) < 10}
                            onClick={() => void setFolded(one.angle)}
                          >
                            {one.label}
                          </button>
                        )}
                      </For>
                    </div>
                  </div>
                </Show>
                <Show when={fold() === null && /\bDuo\b|Fold/.test(device.name) && device.kind === 'ios'}>
                  <p class="fine">Fold it in Device Hub. Folding it from here needs idb on this Mac.</p>
                </Show>
                <div class="frame-menu-row">
                  <span class="fine">Looks</span>
                  <div class="switcher" role="group" aria-label={`How ${device.name} looks`}>
                    <button type="button" aria-pressed={props.own === null} onClick={() => setLook(null)}>
                      As all
                    </button>
                    <button type="button" aria-pressed={props.own === 'light'} onClick={() => setLook('light')}>
                      Light
                    </button>
                    <button type="button" aria-pressed={props.own === 'dark'} onClick={() => setLook('dark')}>
                      Dark
                    </button>
                  </div>
                </div>
                <div class="frame-menu-row">
                  <span class="fine">Shows</span>
                  <div class="switcher" role="group" aria-label={`What ${device.name} shows`}>
                    <button
                      type="button"
                      aria-pressed={props.shows === 'address'}
                      onClick={() => props.onShows('address')}
                    >
                      {device.browser ? 'Running app' : 'Its own screen'}
                    </button>
                    <button type="button" aria-pressed={props.shows === 'build'} onClick={() => props.onShows('build')}>
                      Built app
                    </button>
                  </div>
                </div>
                <div class="frame-menu-foot">
                  <button
                    type="button"
                    class="btn small ghost"
                    onClick={() => {
                      close();
                      props.onHide();
                    }}
                  >
                    Hide from the screen
                  </button>
                  <button type="button" class="btn small ghost" onClick={() => props.onRemove()}>
                    Remove from the screen
                  </button>
                </div>
              </div>
            )}
          </MoreMenu>
        </div>
        <Show when={props.mirror} fallback={<p class="fine preview-frame-sub">{stateLine()}</p>}>
          {(now) => (
            <div class="fine preview-frame-sub">
              <Switch>
                <Match when={way().by === 'none'}>
                  <span>Not in the Mirror</span>
                </Match>
                <Match when={now().role === 'lead'}>
                  <span class="mirror-leads">
                    Leads · <span class="fine">what you do here repeats</span>
                  </span>
                </Match>
                <Match when={true}>
                  <label class="mirror-follows">
                    <input
                      type="checkbox"
                      aria-label={`${device.name} follows`}
                      checked={!now().off && now().outOfStep === null}
                      onChange={(event) => props.onFollow(event.currentTarget.checked)}
                    />
                    Follows
                  </label>
                  <button
                    type="button"
                    class="btn tiny ghost"
                    aria-label={`Lead from ${device.name}`}
                    onClick={() => props.onLead()}
                  >
                    Lead
                  </button>
                  <Show when={now().outOfStep !== null}>
                    <span class="mirror-out">Out of step</span>
                  </Show>
                  <Show when={now().off && now().outOfStep === null}>
                    <span> · kept as it was</span>
                  </Show>
                </Match>
              </Switch>
            </div>
          )}
        </Show>
        <Show when={mirrorNote()}>
          {(note) => (
            <p class="fine preview-frame-note" title={note()}>
              {note()}
            </p>
          )}
        </Show>
        <Show when={said() ?? (shown()?.app?.note || null)}>
          {(note) => <p class="fine preview-frame-note">{note()}</p>}
        </Show>
      </div>
      <div class="device-face" style={screenStyle()}>
        <Switch>
          <Match when={shown() && picture()}>
            <img
              src={picture()!}
              alt={`The screen of ${device.name}`}
              classList={{ touchable: Boolean(shown()!.touch) }}
              draggable={false}
              onPointerDown={(event) => shown()?.touch && onPress(event)}
              onPointerUp={(event) => shown()?.touch && onRelease(event)}
              onPointerCancel={() => (pressed = null)}
            />
          </Match>
          <Match when={opening()}>
            <div class="device-face-note" role="status">
              <strong>{props.listed?.state === 'off' ? `Starting ${device.name}` : `Opening on ${device.name}`}</strong>
              <span>
                {props.listed?.state === 'off'
                  ? 'One that is off takes a while to start, and one that never ran takes longer.'
                  : props.shows === 'build'
                    ? 'The build is copied to it, installed and started.'
                    : 'It opens the app.'}
              </span>
            </div>
          </Match>
          <Match when={shown()}>
            <p class="device-face-note">
              {problem() ? 'No picture of its screen right now' : 'Waiting for the first picture'}
            </p>
          </Match>
          <Match when={props.listed === null}>
            <div class="device-face-note">
              <strong>Not on this computer now</strong>
              <span>The {words} is not listed any more.</span>
            </div>
          </Match>
          <Match when={props.shows === 'build'}>
            <div class="device-face-note device-builds-box">
              <Show when={builds()} fallback={<span>Looking for what the task built</span>}>
                {(found) => (
                  <fieldset class="device-builds">
                    <legend>What to install</legend>
                    <Show when={found().length === 0}>
                      <p class="fine">{buildSays.none}</p>
                    </Show>
                    <For each={found()}>
                      {(build) => (
                        <label class="device-build">
                          <input
                            type="radio"
                            name={`build-${slot}`}
                            checked={chosen() === build.path}
                            onChange={() => setChoice(build.path)}
                          />
                          <span class="device-name">{build.name}</span>
                          <span class="fine">{buildLine(build, lookedAt())}</span>
                        </label>
                      )}
                    </For>
                    <div class="device-build">
                      <label>
                        <input
                          type="radio"
                          name={`build-${slot}`}
                          checked={chosen() === TYPED}
                          onChange={() => setChoice(TYPED)}
                        />
                        <span>Another, by its path</span>
                      </label>
                      <input
                        class="mono"
                        type="text"
                        aria-label={`The path of ${buildSays.one}`}
                        placeholder={buildSays.path}
                        autocomplete="off"
                        spellcheck={false}
                        value={typedPath()}
                        onFocus={() => setChoice(TYPED)}
                        onInput={(event) => setTypedPath(event.currentTarget.value)}
                      />
                    </div>
                  </fieldset>
                )}
              </Show>
              <div class="device-builds-actions">
                <button
                  type="button"
                  class="btn small"
                  disabled={!buildPath() || props.listed?.state === 'starting'}
                  aria-label={`Install on ${device.name}`}
                  onClick={() => void open()}
                >
                  {props.listed?.state === 'off' ? 'Start, install and show' : 'Install and show'}
                </button>
                <button
                  type="button"
                  class="btn small ghost"
                  aria-label={`Look again for builds for ${device.name}`}
                  onClick={() => void lookForBuilds()}
                >
                  Look again
                </button>
              </div>
              <p class="fine">Nothing is built here: the task, or you, build it first.</p>
            </div>
          </Match>
          <Match when={device.browser && !props.address}>
            <div class="device-face-note">
              <strong>{device.name}</strong>
              <span>Nothing is running yet. It opens the app here once one runs.</span>
            </div>
          </Match>
          <Match when={true}>
            <div class="device-face-note">
              <strong>
                {props.listed?.state === 'starting'
                  ? `${device.name} is starting`
                  : props.listed?.state === 'running'
                    ? device.name
                    : `${device.name} is off`}
              </strong>
              <Show when={!device.browser}>
                <span>
                  No browser on a {device.family === 'Apple Watch' ? 'watch' : 'device like this'}: it shows its own
                  screen, or a built app.
                </span>
              </Show>
              <Show when={props.listed?.note}>{(note) => <span>{note()}</span>}</Show>
              <Show when={props.listed?.state !== 'starting'}>
                <button
                  type="button"
                  class="btn small"
                  aria-label={`${props.listed?.state === 'off' ? 'Start' : 'Show'} ${device.name}`}
                  disabled={!canOpen()}
                  onClick={() => void open()}
                >
                  {props.listed?.state === 'off' ? 'Start' : 'Show'}
                </button>
              </Show>
            </div>
          </Match>
        </Switch>
      </div>
      <Show when={problem()}>
        <p class="device-frame-problem" role="alert" title={problem() ?? undefined}>
          {problem()}
        </p>
      </Show>
    </section>
  );
}
