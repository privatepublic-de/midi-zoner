import { PPQ } from './zone/seq-layer';
import * as internalClock from './internal-clock';
import { ClockSmoother } from './clock-smoother';
import { escapeHTML } from './domutils';

/**
 * A long port name as its first and last 10 characters around an ellipsis, tidied at
 * the cuts: no spaces or punctuation there ("Iridium Co…) MIDI 2.0" showed a stray
 * bracket) and no scraps of one or two letters of a cut word ("…d KBD/KNOB"); a space
 * after the ellipsis where the tail starts a word
 */
export function shortPortName(name: string): string {
  const N = 10;
  const isWord = (c: string | undefined): boolean => !!c && /[\p{L}\p{N}]/u.test(c);
  let head = name.slice(0, N);
  let tail = name.slice(-N);
  // a word cut by the head's end: drop it when only a scrap of it is left
  if (isWord(name[N - 1]) && isWord(name[N])) {
    const scrap = /[\p{L}\p{N}]+$/u.exec(head)?.[0] ?? '';
    if (scrap.length < 3 && scrap.length < head.length) head = head.slice(0, -scrap.length);
  }
  // the same at the tail's start
  const from = name.length - N;
  if (isWord(name[from - 1]) && isWord(name[from])) {
    const scrap = /^[\p{L}\p{N}]+/u.exec(tail)?.[0] ?? '';
    if (scrap.length < 3 && scrap.length < tail.length) tail = tail.slice(scrap.length);
  }
  const trimmedHead = head.replace(/[\s\p{P}]+$/u, '');
  const trimmedTail = tail.replace(/^[\s\p{P}]+/u, '');
  if (!trimmedHead || !trimmedTail) return name.slice(0, N).trim() + '…' + name.slice(-N).trim();
  const cut = tail.slice(0, tail.length - trimmedTail.length);
  const startsWord = /\s/.test(cut) || (cut === '' && !isWord(name[name.length - trimmedTail.length - 1]));
  return trimmedHead + '…' + (startsWord ? ' ' : '') + trimmedTail;
}

export interface PortDescriptor {
  id: string;
  name: string;
  fullName: string;
  isSelectedInput: boolean;
  isSelectedClockInput: boolean;
}

/** A Web MIDI message event, or a tick from internal-clock.ts (plain object with a timestamp). */
export interface MIDIMessage {
  data: Uint8Array | null;
  target?: EventTarget | null;
  timeStamp?: number;
  timestamp?: number;
}

export interface InputPortDef {
  id: string;
  ch: number;
  isSelected: boolean;
  allChannels?: boolean;
}

interface MIDIHandlers {
  portsChangedHandler?: (available: boolean, inputs: PortDescriptor[], outputs: PortDescriptor[], msg?: string) => void;
  eventHandler: (event: MIDIMessage) => void;
  /** A tick while running; `atMs` (performance.now()) is when what it plays sounds */
  clockHandler?: (pos: number, tickIntervalMs: number, atMs: number) => void;
  transportHandler?: (started: boolean) => void;
  /** External clock ticks stopped without a Stop message while running */
  clockPausedHandler?: () => void;
  panicHandler?: () => void;
}

interface ListResult {
  success: boolean;
  message?: string;
  inputs: PortDescriptor[];
  outputs: PortDescriptor[];
}

/**
 * Web MIDI interface handler
 */
class MIDI {
  static INTERNAL_PORT_ID = '*';
  /** A tick this soon after our Start was on its way before the device got it (a Digitakt answers in 1 ms) */
  private static START_GUARD_MS = 2;
  /** No tick for this long after our Start: the external clock isn't coming */
  private static NO_CLOCK_MS = 2000;
  /** A Stop this soon after ours is the device's answer to it */
  private static STOP_ANSWER_MS = 300;
  // With the octave appended: C-1 (note 0) … G9 (127), middle C (60) = C4
  static NOTENAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;
  static MESSAGE = {
    NOTE_OFF: 0x80,
    NOTE_ON: 0x90,
    NOTE_PRESSURE: 0xa0,
    CONTROLLER: 0xb0,
    PGM_CHANGE: 0xc0,
    CHANNEL_PRESSURE: 0xd0,
    PITCH_BEND: 0xe0,
    SYSTEM_EXCLUSIVE: 0xf0,
    SYSTEM_EXCLUSIVE_REAL_TIME: 0x7f,
    SONG_POS: 0xf2,
    SONG_SELECT: 0xf3,
    TUNE_REQUEST: 0xf6,
    CLOCK: 0xf8,
    START: 0xfa,
    CONTINUE: 0xfb,
    STOP: 0xfc
  } as const;

  panicHandler?: () => void;
  eventHandler: (event: MIDIMessage) => void;
  transportHandler?: (started: boolean) => void;
  clockPausedHandler?: () => void;
  clockHandler?: (pos: number, tickIntervalMs: number, atMs: number) => void;
  /**
   * A count-in tick (internal clock, see startClock): `pos` counts up from -ticks to -1,
   * Start follows on the next tick. null: the count-in was cancelled.
   */
  countInHandler: ((pos: number | null, tickIntervalMs: number, atMs: number) => void) | null = null;
  midiAccess: MIDIAccess | null = null;
  deviceIdInClock: string | null;
  deviceInClock: MIDIInput | null = null;
  knownPorts: Record<string, MIDIInput | MIDIOutput> = {};
  usedPorts: Set<string> = new Set();
  clockOutputPorts: Record<string, boolean> = {};
  suppressTransportPorts: Record<string, boolean> = {};
  selectedInputPorts: Record<string, InputPortDef> = {};
  zoneInputPorts: Set<string> = new Set();
  /** An MPE zone on the global input: selected ports pass all channels, app.ts filters per zone */
  zoneAllChannels = false;
  /** Whether a drum kit's Learn waits for a note: note-ons then pass on every channel of the selected inputs */
  learningNote: () => boolean = () => false;
  deviceIdMackieControl: string | null = null;
  deviceIdMackieOutput: string | null = null;
  outputPortsRegistered: PortDescriptor[] = [];
  /** Ports hidden from all selectors (id -> name); per machine, not part of scenes */
  hiddenPorts: Record<string, string> = JSON.parse(
    localStorage.getItem('hiddenPorts') || '{}'
  );
  /** Clock devices our Start and Stop go to or not (port name -> on), see startsClockSource */
  private clockTransport: Record<string, boolean> = JSON.parse(
    localStorage.getItem('clockTransport') || '{}'
  );
  songposition = 0;
  isClockRunning = false;
  hasClock = false;
  sendClockIfPlaying = false;
  detectedBpm: number | null = null;
  bpmDetectedHandler: ((bpm: number | null) => void) | null = null;
  currentTickIntervalMs: number = 60000 / 120 / PPQ;
  private _warnedMissingPorts = new Set<string>();
  private _clockLostTimeout: ReturnType<typeof setTimeout> | null = null;
  private _clockPauseTimeout: ReturnType<typeof setTimeout> | null = null;
  private _bpmTicksSinceUpdate = 0;
  /** The external clock's ticks, evened out */
  private smoother = new ClockSmoother((atMs) => {
    if (this.smoother.interval !== null) this.currentTickIntervalMs = this.smoother.interval;
    this.clockMessage(tickMSG, undefined, atMs);
  });
  private _recentTickTimestamps: number[] = [];
  private _countIn: { left: number } | null = null;
  /** Start was sent to the external clock's device (at `at`, ms): waiting for its Start or its next tick */
  private _startSent: { at: number; timer: ReturnType<typeof setTimeout> } | null = null;
  /** When Stop was last sent to the external clock's device (its own Stop in answer is not another one) */
  private _stopSentAt = -Infinity;
  /** The external clock's device sent neither Start nor a tick after our Start */
  noClockHandler: (() => void) | null = null;

  constructor({
    portsChangedHandler,
    eventHandler,
    clockHandler,
    transportHandler,
    clockPausedHandler,
    panicHandler,
  }: MIDIHandlers) {
    console.log('MIDI: Initializing...');
    this.panicHandler = panicHandler;
    this.eventHandler = eventHandler;
    this.transportHandler = transportHandler;
    this.clockPausedHandler = clockPausedHandler;
    this.clockHandler = clockHandler;
    this.deviceIdInClock = localStorage.getItem('midiInClockId');

    const reportStatus = (
      available: boolean,
      msg: string | undefined,
      inputPorts?: PortDescriptor[],
      outputPorts?: PortDescriptor[]
    ): void => {
      this.outputPortsRegistered = outputPorts || [];
      if (portsChangedHandler) {
        portsChangedHandler(available, inputPorts || [], outputPorts || [], msg);
      }
    };

    const onMIDISuccess = (midiAccess: MIDIAccess): void => {
      console.log('MIDI: ready');
      this.midiAccess = midiAccess;
      const initResult = listInputsAndOutputs();
      reportedPorts = scannedPorts = initResult;
      this.selectDevices(this.deviceIdInClock);
      this.midiAccess.onstatechange = onStateChange;
      reportStatus(
        initResult.success,
        initResult.message,
        initResult.inputs,
        initResult.outputs
      );
    };

    const onMIDIFailure = (msg: DOMException): void => {
      console.log('MIDI: Failed to get MIDI access - ' + msg);
      reportStatus(false, 'No MIDI available');
    };

    // port lists last passed to portsChangedHandler / found by the latest scan
    let reportedPorts: ListResult = { success: true, inputs: [], outputs: [] };
    let scannedPorts: ListResult = reportedPorts;
    let rescanTimer: ReturnType<typeof setTimeout> | null = null;
    let reportTimer: ReturnType<typeof setTimeout> | null = null;
    const REPORT_DELAY_MS = 300;

    const portKeys = (r: ListResult): Set<string> =>
      new Set([...r.inputs.map((p) => 'i' + p.id), ...r.outputs.map((p) => 'o' + p.id)]);

    // Report the net change since the last report as one update (one toast),
    // so a multi-port device connecting port by port doesn't flood the UI.
    const reportPortChanges = (): void => {
      reportTimer = null;
      const result = scannedPorts;
      const before = portKeys(reportedPorts);
      const after = portKeys(result);
      const nameOf = (r: ListResult, key: string): string =>
        (key[0] === 'i' ? r.inputs : r.outputs).find((p) => p.id === key.slice(1))?.fullName ?? key;
      // one row per port name, with the directions it came or went in
      const byName = (r: ListResult, keys: string[]): Map<string, Set<string>> => {
        const m = new Map<string, Set<string>>();
        keys.forEach((k) => {
          const n = nameOf(r, k);
          if (!m.has(n)) m.set(n, new Set());
          m.get(n)!.add(k[0] === 'i' ? 'in' : 'out');
        });
        return m;
      };
      const added = byName(result, [...after].filter((k) => !before.has(k)));
      const removed = byName(reportedPorts, [...before].filter((k) => !after.has(k)));
      if (added.size === 0 && removed.size === 0) return;
      reportedPorts = result;
      const row = (name: string, dirs: Set<string>, on: boolean): string =>
        `<div class="toast-row ${on ? 'on' : 'off'}" title="${on ? 'Connected' : 'Disconnected'}">` +
        `<span class="toast-name">${escapeHTML(name)}</span>` +
        `<span class="toast-meta">${['in', 'out'].filter((d) => dirs.has(d)).join(' · ')}</span></div>`;
      const msg = [
        ...[...added].map(([n, d]) => row(n, d, true)),
        ...[...removed].map(([n, d]) => row(n, d, false))
      ].join('');
      reportStatus(result.success, msg, result.inputs, result.outputs);
    };

    // Re-enumerate right away (knownPorts must stay current for sending) and
    // schedule a report. Comparing port sets instead of judging by the event's
    // own port keeps multi-port devices complete: their ports can show up in
    // the access maps before their own statechange event fires.
    const rescanPorts = (): void => {
      const prevKeys = portKeys(scannedPorts);
      scannedPorts = listInputsAndOutputs();
      const keys = portKeys(scannedPorts);
      if (keys.size === prevKeys.size && [...keys].every((k) => prevKeys.has(k))) return;
      this.selectDevices(this.deviceIdInClock);
      if (reportTimer) clearTimeout(reportTimer);
      reportTimer = setTimeout(reportPortChanges, REPORT_DELAY_MS);
    };

    const onStateChange = (e: MIDIConnectionEvent): void => {
      const port = e.port;
      if (port) {
        console.log('MIDI: statechange', port.type, port.name, port.state, port.connection);
        if (port.state === 'disconnected') {
          if (port.id === this.deviceIdInClock) {
            // clock port gone — portsChangedHandler will fall back to internal
            this.deviceIdInClock = null;
          }
        } else {
          this._warnedMissingPorts.clear();
        }
      }

      rescanPorts();
      // catch ports that enter the access maps without a later event of their own
      if (rescanTimer) clearTimeout(rescanTimer);
      rescanTimer = setTimeout(rescanPorts, 1000);
    };

    // Pure port enumeration — no side effects on deviceIdInClock.
    // isSelectedClockInput reflects the current runtime deviceIdInClock value.
    const listInputsAndOutputs = (): ListResult => {
      let selectedIn: string | null = null;
      let countIn = 0;
      let countOut = 0;

      const sortPortsComparator = (
        a: [string, MIDIPort],
        b: [string, MIDIPort]
      ): number => {
        const aUpper = ('' + a[1].name).toUpperCase();
        const bUpper = ('' + b[1].name).toUpperCase();
        if (aUpper < bUpper) return -1;
        if (bUpper < aUpper) return 1;
        return 0;
      };

      const access = this.midiAccess;
      if (!access) return { success: false, inputs: [], outputs: [] };
      const isPresent = (entry: [string, MIDIPort]): boolean => entry[1].state !== 'disconnected';
      this.knownPorts = {};
      const sortedInputs = Array.from(access.inputs).filter(isPresent).sort(sortPortsComparator);
      const savedMidiInId = localStorage.getItem('midiInId');
      sortedInputs.forEach((entry) => {
        const input = entry[1];
        this.knownPorts[input.id] = input;
        if (input.id == savedMidiInId) selectedIn = input.id;
        countIn++;
      });

      const sortedOutputs = Array.from(access.outputs).filter(isPresent).sort(sortPortsComparator);
      sortedOutputs.forEach((entry) => {
        this.knownPorts[entry[1].id] = entry[1];
        countOut++;
      });
      console.log('MIDI: ', countIn, 'inputs,', countOut, 'outputs');

      const mapDescriptor = (port: [string, MIDIPort]): PortDescriptor => {
        const fullName = port[1].name ?? '';
        let sName = fullName;
        if (sName.length > 20) sName = shortPortName(sName);
        return {
          id: port[1].id,
          name: sName,
          fullName,
          isSelectedInput: port[1].id == selectedIn,
          isSelectedClockInput: port[1].id === this.deviceIdInClock
        };
      };

      const inputDescriptors = sortedInputs.map(mapDescriptor);
      const outputDescriptors = sortedOutputs.map(mapDescriptor);

      if (countIn == 0 || countOut == 0) {
        const message =
          countIn > 0 ? 'No MIDI output devices' :
          countOut > 0 ? 'No MIDI input devices' :
          'No MIDI devices';
        return { success: true, message, inputs: inputDescriptors, outputs: outputDescriptors };
      }
      return { success: true, inputs: inputDescriptors, outputs: outputDescriptors };
    };

    // go ahead, start midi
    if ('requestMIDIAccess' in navigator) {
      console.log('MIDI: System has MIDI support.');
      navigator
        .requestMIDIAccess({ sysex: true })
        .then(onMIDISuccess, onMIDIFailure);
    } else {
      console.log('MIDI: System has *no* MIDI support.');
      reportStatus(false, 'Sorry, browser has no MIDI support.');
    }
  }

  onMIDIMessage(event: MIDIMessage): void {
    const data = event.data;
    if (!data) return;
    const portId = event.target
      ? (event.target as MIDIInput).id
      : MIDI.INTERNAL_PORT_ID;
    const midiMessage = data[0];

    if (
      this.deviceIdInClock == portId &&
      (midiMessage === MIDI.MESSAGE.CLOCK ||
        midiMessage === MIDI.MESSAGE.START ||
        midiMessage === MIDI.MESSAGE.CONTINUE ||
        midiMessage === MIDI.MESSAGE.STOP)
    ) {
      if (portId === MIDI.INTERNAL_PORT_ID) this.clockMessage(data, event.timestamp);
      else if (midiMessage === MIDI.MESSAGE.CLOCK) this.externalTick(event.timeStamp ?? performance.now());
      else {
        this.smoother.restart();
        this.clockMessage(data);
      }
    }

    const channel = data[0] & 0x0f;
    const portDef = this.selectedInputPorts[portId];
    if (this.zoneInputPorts.has(portId) || (this.zoneAllChannels && portDef?.isSelected)) {
      // Port has per-zone subscribers: pass all channels, app.ts filters per-zone
      this.eventHandler(event);
    } else if (
      portDef &&
      portDef.isSelected &&
      (portDef.allChannels ||
        portDef.ch === channel ||
        // only the note-on it takes: nothing else of another channel reaches the zones
        ((data[0] & 0xf0) === MIDI.MESSAGE.NOTE_ON &&
          data[2] > 0 &&
          portId !== this.deviceIdMackieControl &&
          this.learningNote()))
    ) {
      this.eventHandler(event);
    } else if (this.deviceIdMackieControl === portId) {
      this.eventHandler(event);
    }
  }

  /** A tick of the external clock arrived: it plays on an even beat (clock-smoother.ts) */
  private externalTick(ts: number): void {
    this.hasClock = true;
    clearTimeout(this._clockLostTimeout!);
    this._clockLostTimeout = setTimeout(() => {
      this.hasClock = false;
      if (this.bpmDetectedHandler) this.bpmDetectedHandler(null);
    }, 500);
    // the device doesn't answer with a Start of its own: its first tick after ours is bar 1
    if (this._startSent && ts - this._startSent.at >= MIDI.START_GUARD_MS) {
      this.cancelStartSent();
      this.smoother.restart();
      this.songposition = 0;
      this.isClockRunning = true;
      this.sendToAllClockReceiverPorts(startMSG);
      if (this.transportHandler) this.transportHandler(true);
    }
    this.smoother.arrive(ts);
    if (this.isClockRunning) this.armClockPauseWatchdog();
    const shown = this.smoother.shownInterval;
    if (++this._bpmTicksSinceUpdate >= PPQ && shown !== null) {
      this._bpmTicksSinceUpdate = 0;
      this.detectedBpm = 60000 / (shown * PPQ);
      if (this.bpmDetectedHandler) this.bpmDetectedHandler(this.detectedBpm);
    }
  }

  /**
   * A tick, Start, Continue or Stop of the chosen clock. `atMs`: when a tick is due for what
   * it plays: internal ticks are handled LOOKAHEAD_MS ahead of their timestamp (the clock
   * output's), external ones when they are due. `timestamp`: the internal clock's, for sending on time.
   */
  private clockMessage(data: Uint8Array, timestamp?: number, atMs = (timestamp ?? performance.now()) - internalClock.LOOKAHEAD_MS): void {
    const midiMessage = data[0];
    const internal = this.deviceIdInClock === MIDI.INTERNAL_PORT_ID;

    if (midiMessage === MIDI.MESSAGE.CLOCK) {
      if (internal) {
        // Tick timestamp in performance.now() domain for the rolling-average tick interval
        this._recentTickTimestamps.push(timestamp ?? performance.now());
        if (this._recentTickTimestamps.length > 4) this._recentTickTimestamps.shift();
        if (this._recentTickTimestamps.length >= 2) {
          const n = this._recentTickTimestamps.length - 1;
          this.currentTickIntervalMs =
            (this._recentTickTimestamps[n] - this._recentTickTimestamps[0]) / n;
        }
      }
      if (this._countIn && this._countIn.left === 0) {
        // the count-in is over: this tick is bar 1
        this._countIn = null;
        this.startInternal();
      }
    }
    if (midiMessage !== MIDI.MESSAGE.CLOCK) {
      // A transport change usually follows or precedes a pause in the ticks; without
      // this the first interval after Start would average across the whole pause.
      // currentTickIntervalMs keeps its last value until two new ticks arrived.
      this._recentTickTimestamps = [];
    }
    if (midiMessage !== MIDI.MESSAGE.CLOCK) this.clearClockPauseWatchdog();
    // The device's answer to our own Stop, or the Stop some send before their Start
    // (Elektron): nothing is running, and the clock outputs got theirs from us
    const isAnswer =
      midiMessage === MIDI.MESSAGE.STOP &&
      !this.isClockRunning &&
      (this._startSent !== null || performance.now() - this._stopSentAt < MIDI.STOP_ANSWER_MS);
    // Some send every Start twice (Bento): no tick has played since the first, nothing to restart
    const isRepeat =
      midiMessage === MIDI.MESSAGE.START && !internal && this.isClockRunning && this.songposition === 0;
    if (
      (midiMessage === MIDI.MESSAGE.START && !isRepeat) ||
      midiMessage === MIDI.MESSAGE.CONTINUE
    ) {
      this.cancelStartSent();
      if (midiMessage === MIDI.MESSAGE.START) {
        // Start while running (e.g. ticks halted without Stop, then Start): restart
        if (this.isClockRunning && this.transportHandler) {
          this.transportHandler(false);
        }
        this.songposition = 0;
      }
      // start
      this.isClockRunning = true;
      if (this.transportHandler) {
        this.transportHandler(true);
      }
    } else if (midiMessage === MIDI.MESSAGE.STOP && !isAnswer) {
      this.isClockRunning = false;
      this.songposition = 0;
      if (this.transportHandler) {
        this.transportHandler(false);
      }
    }

    // Nothing goes back to the device it came from: a Start would start it over, and some
    // follow the clock they get while sending their own (Bento): the tempo chases itself
    const ownOutput = this.clockSourceOutput();
    for (const [portid, enabled] of Object.entries(this.clockOutputPorts)) {
      if (!enabled || isAnswer || isRepeat || portid === ownOutput) continue;
      if (this.suppressTransportPorts[portid]) {
        // Free-running: always forward clock ticks, suppress transport messages
        if (midiMessage === MIDI.MESSAGE.CLOCK) {
          this.send(data, portid, timestamp);
        }
      } else {
        const propagate =
          midiMessage === MIDI.MESSAGE.STOP ||
          !this.sendClockIfPlaying ||
          (this.sendClockIfPlaying && this.isClockRunning);
        if (propagate) {
          this.send(data, portid, timestamp);
        }
      }
    }

    if (this._countIn && midiMessage === MIDI.MESSAGE.CLOCK) {
      if (this.countInHandler) this.countInHandler(-this._countIn.left, this.currentTickIntervalMs, atMs);
      this._countIn.left--;
    }

    if (
      this.isClockRunning &&
      this.clockHandler &&
      midiMessage === MIDI.MESSAGE.CLOCK
    ) {
      this.clockHandler(this.songposition, this.currentTickIntervalMs, atMs);
      this.songposition++;
    }
  }

  /**
   * Some clock sources just stop sending ticks instead of sending Stop. If no tick
   * arrives for ~4 tick intervals while running, report a pause so sounding notes
   * can ring out; the transport stays running and resumes with the next tick.
   */
  private armClockPauseWatchdog(): void {
    if (this._clockPauseTimeout !== null) clearTimeout(this._clockPauseTimeout);
    const timeoutMs = Math.max(4 * this.currentTickIntervalMs, 100);
    this._clockPauseTimeout = setTimeout(() => {
      this._clockPauseTimeout = null;
      if (this.isClockRunning && this.clockPausedHandler) this.clockPausedHandler();
    }, timeoutMs);
  }

  private clearClockPauseWatchdog(): void {
    if (this._clockPauseTimeout !== null) {
      clearTimeout(this._clockPauseTimeout);
      this._clockPauseTimeout = null;
    }
  }

  selectDevices(deviceIdInClock: string | null): void {
    this.clearClockPauseWatchdog();
    if (deviceIdInClock !== MIDI.INTERNAL_PORT_ID) this.cancelCountIn();
    if (deviceIdInClock !== this.deviceIdInClock) {
      this.cancelStartSent();
      this.smoother.reset();
      this._bpmTicksSinceUpdate = 0;
      this._recentTickTimestamps = [];
      this.detectedBpm = null;
      this.deviceIdInClock = deviceIdInClock;
      if (this.bpmDetectedHandler) this.bpmDetectedHandler(null);
    } else {
      this.deviceIdInClock = deviceIdInClock;
    }
    if (deviceIdInClock == MIDI.INTERNAL_PORT_ID) {
      internalClock.setHandler(this.onMIDIMessage.bind(this));
    } else {
      internalClock.setHandler(null);
    }
    const activePorts = new Set<string>();
    if (this.deviceIdInClock && this.deviceIdInClock !== MIDI.INTERNAL_PORT_ID) {
      activePorts.add(this.deviceIdInClock);
    }
    Object.values(this.selectedInputPorts).forEach((inputDef) => {
      if (inputDef.isSelected) activePorts.add(inputDef.id);
    });
    this.zoneInputPorts.forEach((portId) => activePorts.add(portId));
    if (this.deviceIdMackieControl) {
      activePorts.add(this.deviceIdMackieControl);
    }

    const handler = this.onMIDIMessage.bind(this);
    this.midiAccess?.inputs.forEach((entry: MIDIInput) => {
      entry.onmidimessage = activePorts.has(entry.id) ? handler : null;
    });

    this.deviceInClock =
      this.midiAccess?.inputs.get(this.deviceIdInClock!) ?? null;
  }

  isPortHidden(port: { id: string; fullName: string }): boolean {
    return (
      port.id in this.hiddenPorts ||
      Object.values(this.hiddenPorts).includes(port.fullName)
    );
  }

  setPortHidden(port: { id: string; fullName: string }, hidden: boolean): void {
    // drop entries matching by id or by name, so name-matched entries can be unhidden too
    for (const [id, name] of Object.entries(this.hiddenPorts)) {
      if (id === port.id || name === port.fullName) delete this.hiddenPorts[id];
    }
    if (hidden) this.hiddenPorts[port.id] = port.fullName;
    localStorage.setItem('hiddenPorts', JSON.stringify(this.hiddenPorts));
  }

  selectInputPort(portId: string, channel: number, isSelected: boolean): void {
    this.selectedInputPorts[portId] = {
      id: portId,
      ch: channel,
      isSelected: isSelected
    };
  }

  /**
   * Send MIDI messages "all sound off" (0x78), "reset controllers" (0x79), "all notes off" (0x7b)
   * to all currently used ports on all 16 MIDI channels.
   */
  panic(): void {
    for (let i = 0; i < 16; i++) {
      const msg = new Uint8Array(3);
      msg[0] = MIDI.MESSAGE.CONTROLLER + i;
      msg[2] = 0;
      msg[1] = 120; // all sound off
      this.sendToAllUsedPorts(msg);
      msg[1] = 121; // reset controllers
      this.sendToAllUsedPorts(msg);
      msg[1] = 123; // all notes off
      this.sendToAllUsedPorts(msg);
    }
    console.log(
      'MIDI: Panic. Sent CC 120, 121, 123 to all channels and used ports'
    );
    if (this.panicHandler) this.panicHandler();
  }

  /**
   * Send MIDI message to given portId, optionally scheduled at timestamp
   */
  send(msg: Uint8Array, portId: string, timestamp?: number): void {
    if (!portId || portId == MIDI.INTERNAL_PORT_ID) {
      // do nothing
    } else {
      const deviceOut = this.knownPorts[portId] as MIDIOutput | undefined;
      if (deviceOut) {
        deviceOut.send(msg, timestamp);
      } else if (!this._warnedMissingPorts.has(portId)) {
        this._warnedMissingPorts.add(portId);
      }
    }
  }

  /**
   * Send MIDI message to all used ports.
   */
  sendToAllUsedPorts(msg: Uint8Array): void {
    this.usedPorts.forEach((portId) => {
      const deviceOut = this.knownPorts[portId] as MIDIOutput | undefined;
      if (deviceOut) {
        deviceOut.send(msg);
      }
    });
  }

  sendToAllClockReceiverPorts(msg: Uint8Array): void {
    const isTransport =
      msg[0] === MIDI.MESSAGE.START ||
      msg[0] === MIDI.MESSAGE.STOP ||
      msg[0] === MIDI.MESSAGE.CONTINUE ||
      msg[0] === MIDI.MESSAGE.SONG_POS;
    // the external clock's own device gets Start and Stop from startClock() / stopClock()
    const ownOutput = isTransport ? this.clockSourceOutput() : null;
    for (const [portid, enabled] of Object.entries(this.clockOutputPorts)) {
      if (!enabled) continue;
      if (isTransport && (this.suppressTransportPorts[portid] || portid === ownOutput)) continue;
      const deviceOut = this.knownPorts[portid] as MIDIOutput | undefined;
      if (deviceOut) {
        deviceOut.send(msg);
      }
    }
  }

  updateClockSuppressTransport(portid: string, suppress: boolean): void {
    this.suppressTransportPorts[portid] = suppress;
  }

  sendMackie(note: number, velocity: number): void {
    if (!this.deviceIdMackieOutput) return;
    const msg = new Uint8Array(3);
    msg[0] = 0x90; // Note On ch 1
    msg[1] = note;
    msg[2] = velocity;
    this.send(msg, this.deviceIdMackieOutput);
  }

  /**
   * Send MIDI start message (0xfa) to all used ports.
   */
  sendStart(): void {
    this.sendToAllClockReceiverPorts(startMSG);
  }

  /**
   * Send MIDI stop message (0xfc) and song position start (0xf2, 0, 0) to all used ports.
   */
  sendStop(): void {
    this.sendToAllClockReceiverPorts(stopMSG);
    this.sendToAllClockReceiverPorts(songPosStart);
  }

  /**
   * Send program change message (0xc0) to given port.
   */
  sendProgramChange(portId: string, channel: number, no: number): void {
    const deviceOut = this.knownPorts[portId] as MIDIOutput | undefined;
    if (deviceOut) {
      deviceOut.send(Uint8Array.from([channel + MIDI.MESSAGE.PGM_CHANGE, no]));
    }
  }

  /**
   * Starts internal MIDI clock and sends MIDI start message
   * if MIDI controller's sendInternalClock is set to true.
   * With `countInTicks` (internal clock, stopped) the clock first counts in: the ticks go
   * on as while stopped, reported to countInHandler, and Start follows after them.
   * With an external clock Start goes to its device, which leads: playing begins with the
   * Start it answers with or, as not every device sends one, with its next tick.
   */
  startClock(countInTicks = 0): void {
    if (this.isExternalClock) {
      this.cancelStartSent();
      this._startSent = {
        at: performance.now(),
        timer: setTimeout(() => {
          this._startSent = null;
          if (this.noClockHandler) this.noClockHandler();
        }, MIDI.NO_CLOCK_MS)
      };
      this.sendToClockSource(startMSG);
      return;
    }
    if (this.deviceIdInClock == MIDI.INTERNAL_PORT_ID && countInTicks > 0) {
      if (!this.isClockRunning && !this._countIn) this._countIn = { left: countInTicks };
      return;
    }
    this._countIn = null;
    this.songposition = 0;
    this.isClockRunning = true;
    if (this.deviceIdInClock == MIDI.INTERNAL_PORT_ID) this.startInternal();
  }

  private startInternal(): void {
    this.songposition = 0;
    this.isClockRunning = true;
    this.sendStart();
    if (this.transportHandler) {
      this.transportHandler(true);
    }
  }

  get isExternalClock(): boolean {
    return !!this.deviceIdInClock && this.deviceIdInClock !== MIDI.INTERNAL_PORT_ID;
  }

  /** Start was pressed, the external clock hasn't begun yet */
  get isStartSent(): boolean {
    return this._startSent !== null;
  }

  private cancelStartSent(): void {
    if (!this._startSent) return;
    clearTimeout(this._startSent.timer);
    this._startSent = null;
  }

  /**
   * The output that goes to the external clock's device: the one named like its input.
   * null: none, or several alike.
   */
  clockSourceOutput(): string | null {
    if (!this.isExternalClock) return null;
    // Windows names the two sides of a port MIDIIN2 (…) and MIDIOUT2 (…)
    const nameOf = (port: MIDIPort | undefined): string => (port?.name ?? '').replace(/^MIDI(IN|OUT)/, 'MIDI');
    const name = nameOf(this.knownPorts[this.deviceIdInClock!]);
    if (!name || !this.midiAccess) return null;
    const outputs = Array.from(this.midiAccess.outputs.values()).filter(
      (o) => o.state !== 'disconnected' && nameOf(o) === name
    );
    return outputs.length === 1 ? outputs[0].id : null;
  }

  /**
   * Whether our Start and Stop go to the external clock's device (Setup → Start / Stop), per
   * device name and machine. Off for a Bento unless switched on: started over MIDI it waits for
   * the sender's clock and after 5 s goes back to its own with a jump.
   */
  get startsClockSource(): boolean {
    const name = this.knownPorts[this.deviceIdInClock ?? '']?.name ?? '';
    return this.clockTransport[name] ?? !/^bento\b/i.test(name);
  }

  set startsClockSource(on: boolean) {
    const name = this.knownPorts[this.deviceIdInClock ?? '']?.name;
    if (!name) return;
    this.clockTransport[name] = on;
    localStorage.setItem('clockTransport', JSON.stringify(this.clockTransport));
  }

  private sendToClockSource(msg: Uint8Array): void {
    if (!this.startsClockSource) return;
    const id = this.clockSourceOutput();
    // the lock in the clock outputs: no Start/Stop for this port
    if (id && this.clockOutputPorts[id] && this.suppressTransportPorts[id]) return;
    if (id) (this.knownPorts[id] as MIDIOutput | undefined)?.send(msg);
  }

  get isCountingIn(): boolean {
    return this._countIn !== null;
  }

  private cancelCountIn(): void {
    if (!this._countIn) return;
    this._countIn = null;
    if (this.countInHandler) this.countInHandler(null, this.currentTickIntervalMs, performance.now());
  }

  /**
   * Stops internal MIDI clock and send MIDI stop message
   * if MIDI controller's sendInternalClock is set to true.
   * During a count-in only cancels it: nothing has started.
   * With an external clock Stop goes to its device and we stop at once: not every device
   * answers. It goes out while we're stopped too, the device may be playing.
   */
  stopClock(): void {
    if (this.isExternalClock) {
      const wasRunning = this.isClockRunning;
      this.cancelStartSent();
      this._stopSentAt = performance.now();
      this.sendToClockSource(stopMSG);
      if (!wasRunning) return;
      this.clearClockPauseWatchdog();
      this.isClockRunning = false;
      this.songposition = 0;
      this.smoother.restart();
      this.sendToAllClockReceiverPorts(stopMSG);
      if (this.transportHandler) this.transportHandler(false);
      return;
    }
    if (this._countIn) {
      this.cancelCountIn();
      return;
    }
    this.isClockRunning = false;
    if (this.deviceIdInClock == MIDI.INTERNAL_PORT_ID) {
      this.sendStop();
      if (this.transportHandler) {
        this.transportHandler(false);
      }
    }
  }

  setInternalBPM(v: number): void {
    internalClock.setBPM(v);
  }

  /**
   * Update list of used ports. This list is used for
   * all "sendToAllPorts" methods.
   */
  updateUsedPorts(set: Set<string>): void {
    this.usedPorts = set;
  }

  updateClockOutputReceiver(portid: string, enabled: boolean): void {
    this.clockOutputPorts[portid] = enabled;
    console.log(
      `MIDI: Update clock output receiver ${portid}, ${enabled}`,
      this.clockOutputPorts
    );
  }
}

const tickMSG = Uint8Array.from([MIDI.MESSAGE.CLOCK]);
const startMSG = Uint8Array.from([MIDI.MESSAGE.START]);
const stopMSG = Uint8Array.from([MIDI.MESSAGE.STOP]);
const songPosStart = Uint8Array.from([MIDI.MESSAGE.SONG_POS, 0, 0]);

export default MIDI;
