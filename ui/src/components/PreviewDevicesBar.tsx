import { createMemo, createSignal, createUniqueId, For, Show, type JSX } from 'solid-js';
import { Icon } from './bits';
import { Grip } from './PreviewFrames';
import { bySystem, setIsShown, setLine, setSummary, type DeviceSet, type FrameKey } from '../core/devices';
import { deviceName, deviceSetup, type Device, type DeviceKind, type Devices } from '../core/preview';

/** A frame on the screen as the bar, the picker and the order name it. */
export type FrameInfo = {
  key: FrameKey;
  /** "Phone 320", "iPhone 16". */
  name: string;
  /** "Browser", "iOS 18.6". */
  sub: string;
  type: 'width' | 'ios' | 'android';
  /** How a device stands; a page is "page". */
  state: 'running' | 'starting' | 'off' | 'unknown' | 'page';
  width?: number;
};

const Plus = () => <Icon.Plus />;
const Stack = () => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    aria-hidden="true"
  >
    <path d="M8 2l6 3-6 3-6-3z" />
    <path d="M2 8l6 3 6-3M2 11l6 3 6-3" stroke-linejoin="round" />
  </svg>
);
const Lines = () => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    aria-hidden="true"
  >
    <path d="M5 4h9M5 8h9M5 12h9" stroke-linecap="round" />
    <circle cx="2" cy="4" r="0.8" fill="currentColor" />
    <circle cx="2" cy="8" r="0.8" fill="currentColor" />
    <circle cx="2" cy="12" r="0.8" fill="currentColor" />
  </svg>
);
const Twins = () => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    aria-hidden="true"
  >
    <rect x="1.5" y="3" width="5.5" height="10" rx="1.2" />
    <rect x="9" y="3" width="5.5" height="10" rx="1.2" />
  </svg>
);
const Screen = () => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    aria-hidden="true"
  >
    <rect x="1.5" y="3" width="13" height="8.5" rx="1.2" />
    <path d="M5.5 14h5" stroke-linecap="round" />
  </svg>
);

/**
 * The Devices bar: what is on the screen, in the order it stands (browser widths that stand
 * together as one group, each simulator and emulator with a dot that says how it stands), and
 * what changes it: Add devices, Sets, Order and Mirror.
 */
export function DevicesBar(props: {
  frames: FrameInfo[];
  hidden: FrameKey[];
  onReveal: (key: FrameKey) => void;
  addOpen: boolean;
  onAdd: () => void;
  setsOpen: boolean;
  onSets: () => void;
  orderOpen: boolean;
  onOrder: () => void;
  mirrorOn: boolean;
  onMirror: () => void;
}): JSX.Element {
  /** The frames in runs: widths that stand next to each other form one group. */
  const runs = createMemo(() => {
    const out: ({ widths: FrameInfo[] } | FrameInfo)[] = [];
    for (const frame of props.frames) {
      const last = out[out.length - 1];
      if (frame.type === 'width' && last && 'widths' in last) last.widths.push(frame);
      else if (frame.type === 'width') out.push({ widths: [frame] });
      else out.push(frame);
    }
    return out;
  });
  const shownCount = () => props.frames.filter((frame) => !props.hidden.includes(frame.key)).length;
  return (
    <div class="devices-bar" role="group" aria-label="Devices">
      <span class="devices-count">
        Devices <span class="mono">{shownCount()}</span>
      </span>
      <div class="devices-chips" role="group" aria-label="On the screen">
        <For each={runs()}>
          {(run) =>
            'widths' in run ? (
              <span class="devices-chip widths" role="group" aria-label="Browser widths">
                <Screen />
                <For each={run.widths}>
                  {(frame) => (
                    <button
                      type="button"
                      class="mono"
                      classList={{ hidden: props.hidden.includes(frame.key) }}
                      aria-label={`Show ${frame.name}`}
                      title={props.hidden.includes(frame.key) ? `${frame.name} is hidden` : `Show ${frame.name}`}
                      onClick={() => props.onReveal(frame.key)}
                    >
                      {frame.width}
                    </button>
                  )}
                </For>
              </span>
            ) : (
              <button
                type="button"
                class="devices-chip"
                classList={{ hidden: props.hidden.includes(run.key) }}
                aria-label={`Show ${run.name}`}
                title={`${run.name}, ${run.sub}${props.hidden.includes(run.key) ? ', hidden' : ''}`}
                onClick={() => props.onReveal(run.key)}
              >
                <span class="frame-dot" data-state={run.state} aria-hidden="true" />
                {run.name}
              </button>
            )
          }
        </For>
      </div>
      <span class="grow" />
      <button type="button" class="btn small" aria-expanded={props.addOpen} onClick={() => props.onAdd()}>
        <Plus />
        Add devices
      </button>
      <button type="button" class="btn small" aria-expanded={props.setsOpen} onClick={() => props.onSets()}>
        <Stack />
        Sets
      </button>
      <button type="button" class="btn small" aria-pressed={props.orderOpen} onClick={() => props.onOrder()}>
        <Lines />
        Order
      </button>
      <button
        type="button"
        class="btn small"
        classList={{ 'mirror-on': props.mirrorOn }}
        aria-pressed={props.mirrorOn}
        title="Repeat what you do in one browser frame in the others"
        onClick={() => props.onMirror()}
      >
        <Twins />
        {props.mirrorOn ? 'Mirror on' : 'Mirror'}
      </button>
    </div>
  );
}

/** The sets of a project: save what is on the screen under a name, show one again. */
export function SetsBox(props: {
  sets: DeviceSet[];
  onScreen: FrameKey[];
  onSave: (name: string) => Promise<string | null>;
  onShow: (set: DeviceSet) => void;
  onDrop: (name: string) => void;
  mode: 'replace' | 'add';
  onMode: (mode: 'replace' | 'add') => void;
}): JSX.Element {
  const [name, setName] = createSignal('');
  const [problem, setProblem] = createSignal<string | null>(null);
  const field = createUniqueId();
  const save = async (event: SubmitEvent) => {
    event.preventDefault();
    const said = await props.onSave(name());
    setProblem(said);
    if (!said) setName('');
  };
  return (
    <section class="sets-box" aria-label="Sets">
      <h3 class="devices-section-title">Sets</h3>
      <form class="sets-save" onSubmit={(event) => void save(event)}>
        <label class="fine" for={field}>
          Save what is on screen as a set
        </label>
        <div class="sets-save-row">
          <input
            id={field}
            type="text"
            placeholder="Phones and tablets"
            autocomplete="off"
            value={name()}
            onInput={(event) => setName(event.currentTarget.value)}
          />
          <button type="submit" class="btn small" disabled={!name().trim() || props.onScreen.length === 0}>
            Save set
          </button>
        </div>
        <p class="fine">{setSummary(props.onScreen)}</p>
        <Show when={problem()}>
          <p class="notice danger" role="alert">
            {problem()}
          </p>
        </Show>
      </form>
      <h4 class="fine sets-saved-title">Saved for this project</h4>
      <Show when={props.sets.length > 0} fallback={<p class="fine">None yet.</p>}>
        <ul class="sets-list" aria-label="Saved sets">
          <For each={props.sets}>
            {(set) => (
              <li>
                <div class="grow">
                  <strong>{set.name}</strong>
                  <span class="fine">
                    {setIsShown(set, props.onScreen) ? `All ${set.items.length} that are on screen` : setLine(set)}
                  </span>
                </div>
                <Show when={!setIsShown(set, props.onScreen)} fallback={<span class="fine sets-on">On screen</span>}>
                  <button
                    type="button"
                    class="btn small"
                    aria-label={`Show the set ${set.name}`}
                    onClick={() => props.onShow(set)}
                  >
                    Show
                  </button>
                </Show>
                <button
                  type="button"
                  class="icon-button"
                  aria-label={`Remove the set ${set.name}`}
                  onClick={() => props.onDrop(set.name)}
                >
                  <Icon.Close />
                </button>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <div class="sets-mode">
        <span class="fine">When you show a set</span>
        <div class="switcher" role="group" aria-label="When you show a set">
          <button type="button" aria-pressed={props.mode === 'replace'} onClick={() => props.onMode('replace')}>
            Put it in place of these
          </button>
          <button type="button" aria-pressed={props.mode === 'add'} onClick={() => props.onMode('add')}>
            Add it to these
          </button>
        </div>
      </div>
    </section>
  );
}

/** What the picker of devices is handed. */
export type AddProps = {
  presets: readonly number[];
  custom: number[];
  widths: number[];
  onToggleWidth: (width: number) => void;
  onAddWidth: (text: string) => boolean;
  onRemoveCustom: (width: number) => void;
  lists: { ios: Devices | null; android: Devices | null };
  onLookAgain: () => void;
  onScreen: FrameKey[];
  onToggleDevice: (kind: DeviceKind, device: Device) => void;
  onClose: () => void;
  children: JSX.Element;
};

/**
 * Add devices: every browser width, simulator, emulator and device on a cable this computer has,
 * each ticked when it is on the screen. Ticking one puts it there; one that is off starts then.
 */
export function AddDevices(props: AddProps): JSX.Element {
  const [find, setFind] = createSignal('');
  const [adding, setAdding] = createSignal('');
  let widthInput: HTMLInputElement | undefined;
  const fits = (text: string) => !find().trim() || text.toLowerCase().includes(find().trim().toLowerCase());
  const on = (kind: DeviceKind, device: Device) => props.onScreen.includes(`${kind}:${device.key}`);
  const emulators = () => props.lists.android?.devices.filter((one) => !one.usb) ?? [];
  const cabled = () => props.lists.android?.devices.filter((one) => one.usb) ?? [];

  const DeviceRow = (row: { kind: DeviceKind; device: Device }) => (
    <Show when={fits(`${row.device.name} ${row.device.system}`)}>
      <li>
        <label class="pick-row">
          <input
            type="checkbox"
            checked={on(row.kind, row.device)}
            onChange={() => props.onToggleDevice(row.kind, row.device)}
          />
          <span class="grow">
            {row.device.name}
            <Show when={row.kind === 'android' && row.device.system}>
              <span class="fine"> {row.device.system}</span>
            </Show>
          </span>
          <span class="fine" classList={{ running: row.device.state === 'running' }}>
            {row.device.state}
          </span>
        </label>
        <Show when={row.device.note}>{(note) => <p class="fine pick-note">{note()}</p>}</Show>
      </li>
    </Show>
  );

  /** The command that was copied last, so its button can say so for a moment. */
  const [copied, setCopied] = createSignal<string | null>(null);
  const copy = async (command: string) => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(command);
      setTimeout(() => copied() === command && setCopied(null), 2000);
    } catch {
      // No clipboard here: the command stands on the page to be selected by hand.
    }
  };
  const Needs = (needs: { kind: DeviceKind; text: string }) => (
    <div class="pick-needs">
      <p class="fine">{needs.text}</p>
      <Show when={deviceSetup(needs.kind, needs.text).length > 0}>
        <ol class="device-steps" aria-label={`How to get ${needs.kind === 'ios' ? 'a simulator' : 'an emulator'}`}>
          <For each={deviceSetup(needs.kind, needs.text)}>
            {(step) => (
              <li>
                <span>{step.text}</span>
                <Show when={step.command}>
                  {(command) => (
                    <span class="device-command">
                      <code>{command()}</code>
                      <button
                        type="button"
                        class="btn tiny ghost"
                        aria-label={`Copy the command: ${command()}`}
                        onClick={() => void copy(command())}
                      >
                        {copied() === command() ? 'Copied' : 'Copy'}
                      </button>
                    </span>
                  )}
                </Show>
              </li>
            )}
          </For>
        </ol>
      </Show>
    </div>
  );

  return (
    <div
      class="add-devices"
      role="dialog"
      aria-label="Add devices"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          props.onClose();
        }
      }}
    >
      <div class="add-devices-head">
        <h2>Add devices</h2>
        <span class="fine grow">Tick to put one on the screen, untick to take it off.</span>
        <input
          class="add-devices-find"
          type="search"
          aria-label="Find a device or a width"
          placeholder="Find a device or a width"
          value={find()}
          onInput={(event) => setFind(event.currentTarget.value)}
        />
        <span class="fine">{props.onScreen.length} on screen</span>
        <button type="button" class="icon-button" aria-label="Close Add devices" onClick={() => props.onClose()}>
          <Icon.Close />
        </button>
      </div>
      <div class="add-devices-columns">
        <section class="add-devices-col" aria-label="Browser widths">
          <h3 class="devices-section-title">Browser widths</h3>
          <div role="group" aria-label="Widths">
            <ul class="pick-list">
              <For each={props.presets}>
                {(width) => (
                  <Show when={fits(`${width} ${deviceName(width)}`)}>
                    <li>
                      <label class="pick-row">
                        <input
                          type="checkbox"
                          checked={props.widths.includes(width)}
                          onChange={() => props.onToggleWidth(width)}
                        />
                        <span class="mono grow">{width}</span>
                        <span class="fine">{deviceName(width)}</span>
                      </label>
                    </li>
                  </Show>
                )}
              </For>
            </ul>
          </div>
          <Show when={props.custom.length > 0}>
            <h4 class="fine">Your own</h4>
            <div role="group" aria-label="Your own widths">
              <ul class="pick-list">
                <For each={props.custom}>
                  {(width) => (
                    <li class="pick-own">
                      <label class="pick-row">
                        <input
                          type="checkbox"
                          checked={props.widths.includes(width)}
                          onChange={() => props.onToggleWidth(width)}
                        />
                        <span class="mono grow">{width}</span>
                        <span class="fine">{deviceName(width)}</span>
                      </label>
                      <button
                        type="button"
                        class="icon-button"
                        aria-label={`Remove your width ${width}`}
                        onClick={() => props.onRemoveCustom(width)}
                      >
                        <Icon.Close />
                      </button>
                    </li>
                  )}
                </For>
              </ul>
            </div>
          </Show>
          <form
            class="pick-add"
            onSubmit={(event) => {
              event.preventDefault();
              if (props.onAddWidth(adding())) setAdding('');
              widthInput?.focus();
            }}
          >
            <input
              ref={widthInput}
              class="mono"
              type="text"
              inputmode="numeric"
              aria-label="Your width in pixels"
              placeholder="200 to 3840"
              value={adding()}
              onInput={(event) => setAdding(event.currentTarget.value)}
            />
            <button type="submit" class="btn small">
              <Plus />
              Add width
            </button>
          </form>
          <p class="fine">Each opens the page in the app's own browser, at that width.</p>
        </section>
        <section class="add-devices-col" aria-label="iOS simulators on this Mac">
          <h3 class="devices-section-title">iOS simulators on this Mac</h3>
          <Show when={props.lists.ios} fallback={<p class="fine">Looking for simulators</p>}>
            {(found) => (
              <Show when={found().devices.length > 0} fallback={<Needs kind="ios" text={found().needs ?? ''} />}>
                <For each={bySystem(found().devices)}>
                  {(group) => (
                    <>
                      <h4 class="fine pick-system">{group.system}</h4>
                      <ul class="pick-list" aria-label={group.system}>
                        <For each={group.devices}>{(device) => <DeviceRow kind="ios" device={device} />}</For>
                      </ul>
                    </>
                  )}
                </For>
              </Show>
            )}
          </Show>
        </section>
        <section class="add-devices-col" aria-label="Android virtual devices">
          <h3 class="devices-section-title">Android virtual devices</h3>
          <Show when={props.lists.android} fallback={<p class="fine">Looking for emulators</p>}>
            {(found) => (
              <>
                <Show
                  when={emulators().length > 0}
                  fallback={<Needs kind="android" text={found().needs ?? 'No emulator is on this computer yet.'} />}
                >
                  <ul class="pick-list" aria-label="Android emulators">
                    <For each={emulators()}>{(device) => <DeviceRow kind="android" device={device} />}</For>
                  </ul>
                </Show>
                <h4 class="fine pick-system">Plugged in by USB</h4>
                <Show
                  when={cabled().length > 0}
                  fallback={<p class="fine">None. A phone with USB debugging on shows here.</p>}
                >
                  <ul class="pick-list" aria-label="Plugged in by USB">
                    <For each={cabled()}>{(device) => <DeviceRow kind="android" device={device} />}</For>
                  </ul>
                </Show>
              </>
            )}
          </Show>
        </section>
        <div class="add-devices-col">{props.children}</div>
      </div>
      <div class="add-devices-foot">
        <span class="fine grow">
          One that is off starts when you tick it, and shuts down again when you leave Preview. One that ran already is
          left alone.
        </span>
        <button type="button" class="btn small ghost" onClick={() => props.onLookAgain()}>
          Look again
        </button>
        <button type="button" class="btn small primary" onClick={() => props.onClose()}>
          Done
        </button>
      </div>
    </div>
  );
}

/**
 * Order on screen: every frame in the order it stands, to be dragged by its handle or moved
 * with the arrow keys, pinned first, or hidden without being taken off the screen.
 */
export function OrderPanel(props: {
  frames: FrameInfo[];
  pinned: FrameKey | null;
  hidden: FrameKey[];
  byKind: boolean;
  moving: FrameKey | null;
  onPin: (key: FrameKey | null) => void;
  onHide: (key: FrameKey, hide: boolean) => void;
  onStep: (key: FrameKey, by: number) => void;
  onGrab: (key: FrameKey, event: PointerEvent) => void;
  onByKind: (byKind: boolean) => void;
  onSaveSet: () => void;
  onClose: () => void;
}): JSX.Element {
  const pinned = () => props.frames.filter((frame) => frame.key === props.pinned);
  const rest = () => props.frames.filter((frame) => frame.key !== props.pinned && !props.hidden.includes(frame.key));
  const hidden = () => props.frames.filter((frame) => frame.key !== props.pinned && props.hidden.includes(frame.key));
  const Row = (row: { frame: FrameInfo }) => (
    <li class="order-row" data-key={row.frame.key} classList={{ moving: props.moving === row.frame.key }}>
      <button
        type="button"
        class="frame-handle"
        aria-label={`Move ${row.frame.name}`}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture?.(event.pointerId);
          props.onGrab(row.frame.key, event);
        }}
        onKeyDown={(event) => {
          const by = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[event.key];
          if (by === undefined) return;
          event.preventDefault();
          props.onStep(row.frame.key, by);
        }}
      >
        <Grip />
      </button>
      <span class="frame-dot" data-state={row.frame.state} aria-hidden="true" />
      <span class="grow order-name">
        <span classList={{ mono: row.frame.type === 'width' }}>
          {row.frame.type === 'width' ? row.frame.width : row.frame.name}
        </span>{' '}
        <span class="fine">{props.moving === row.frame.key ? 'moving' : row.frame.sub}</span>
      </span>
      <button
        type="button"
        class="btn tiny ghost"
        classList={{ on: props.pinned === row.frame.key }}
        aria-label={`${props.pinned === row.frame.key ? 'Unpin' : 'Pin'} ${row.frame.name}`}
        onClick={() => props.onPin(props.pinned === row.frame.key ? null : row.frame.key)}
      >
        {props.pinned === row.frame.key ? 'Unpin' : 'Pin'}
      </button>
      <button
        type="button"
        class="btn tiny ghost"
        aria-label={`${props.hidden.includes(row.frame.key) ? 'Show' : 'Hide'} ${row.frame.name}`}
        onClick={() => props.onHide(row.frame.key, !props.hidden.includes(row.frame.key))}
      >
        {props.hidden.includes(row.frame.key) ? 'Show' : 'Hide'}
      </button>
    </li>
  );
  return (
    <aside class="order-panel" aria-label="Order on screen">
      <div class="order-head">
        <h2>Order on screen</h2>
        <button type="button" class="icon-button" aria-label="Close the order" onClick={() => props.onClose()}>
          <Icon.Close />
        </button>
      </div>
      <div class="order-group">
        <span class="fine">Group</span>
        <div class="switcher" role="group" aria-label="Group the frames">
          <button type="button" aria-pressed={!props.byKind} onClick={() => props.onByKind(false)}>
            As you place them
          </button>
          <button type="button" aria-pressed={props.byKind} onClick={() => props.onByKind(true)}>
            By kind
          </button>
        </div>
      </div>
      <div class="order-lists">
        <Show when={pinned().length > 0}>
          <h3 class="devices-section-title">Pinned first</h3>
          <ul class="order-list" aria-label="Pinned first">
            <For each={pinned()}>{(frame) => <Row frame={frame} />}</For>
          </ul>
        </Show>
        <h3 class="devices-section-title">Then, in this order</h3>
        <ul class="order-list" aria-label="In this order">
          <For each={rest()}>{(frame) => <Row frame={frame} />}</For>
        </ul>
        <Show when={hidden().length > 0}>
          <h3 class="devices-section-title">
            Hidden <span class="fine">· keeps its place, stays loaded</span>
          </h3>
          <ul class="order-list" aria-label="Hidden">
            <For each={hidden()}>{(frame) => <Row frame={frame} />}</For>
          </ul>
        </Show>
      </div>
      <div class="order-foot">
        <button type="button" class="btn small" onClick={() => props.onSaveSet()}>
          <Stack />
          Save as a set
        </button>
        <span class="grow" />
        <button type="button" class="btn small" onClick={() => props.onClose()}>
          Done
        </button>
      </div>
    </aside>
  );
}
