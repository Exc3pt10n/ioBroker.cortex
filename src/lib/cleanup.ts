/**
 * Cleanup: turns recorded events into actions and decides for each action whether a person or an automation caused it.
 *
 * Many automations cannot be recognised while recording – a Hue bridge switching off 170 s after the last motion, a
 * floor heating valve on a 15-minute cycle, a voice assistant routine at 6:00. They do show in the recorded data,
 * though: automations are punctual, persons are not. The rules below learn their parameters from the data of each
 * installation, and every verdict carries a reason that can be explained in one sentence.
 */
import type { Origin, RecordedEvent } from './classify';

/** What the cleanup needs to know about a state */
export interface StateInfo {
    kind: 'action' | 'trigger';
    instance: string;
    device?: string;
    /** Output of a heating function (enum.functions) */
    heating?: boolean;
    /** light, dimmer, blind … (from the relevance filter) */
    category?: string;
}

export type Verdict = 'manual' | 'automated' | 'unknown';

/**
 * - command: command from a user interface or voice assistant (also routines started by voice)
 * - device: change at the device without command, no automation found – a person at the switch
 * - script / external / other: origin from the recorder
 * - heating: output of a heating function
 * - regulator: switches very often, never by command (heating valve, pump, fan with controller)
 * - afterrun: constant delay after a sensor became inactive (light off x seconds after the last motion)
 * - warning: constant gap between two changes of the same device (dim, then off 30 s later)
 * - fade: many small steps of one device within minutes (gradual transition of a scene)
 * - schedule: same device, same value, same time of day on several days (± 90 s)
 * - button: a button was pressed right before – proof of a person, whoever switched (bridge, central unit, link)
 * - background: brightness of a lamp that is off – invisible, e.g. a bridge preparing the next switch-on
 */
export type Reason =
    | 'command'
    | 'device'
    | 'script'
    | 'external'
    | 'other'
    | 'heating'
    | 'regulator'
    | 'afterrun'
    | 'warning'
    | 'fade'
    | 'schedule'
    | 'button'
    | 'background';

export interface Action {
    start: number;
    end: number;
    events: RecordedEvent[];
    /** States changed by the action */
    ids: string[];
    instances: string[];
    /** Origin of the action as recorded (command first) */
    origin: Origin;
    reason: Reason;
    verdict: Verdict;
    /** Parameter of the reason, e.g. "170 s after Hall motion" */
    detail?: string;
}

export interface Learned {
    /** Delays after a sensor became inactive, per sensor */
    afterrun: { sensor: string; delaySec: number; count: number }[];
    /** Gap between warning and final change of a device */
    warningGapSec?: number;
    regulators: string[];
    schedules: { id: string; value: string; time: string; days: number }[];
}

export interface CleanupResult {
    actions: Action[];
    learned: Learned;
}

export interface CleanupOptions {
    /** Changes of one instance closer than this are one action (group, scene) */
    burstMs: number;
    /** Changes of one device closer than this are one action (status channel reporting a few seconds later) */
    deviceMs: number;
    /** A device reporting the value a command set within this time has reached the target (blind after 30 s) */
    targetMs: number;
    /** A change this soon after a button press was made by a person */
    buttonMs: number;
    /** Reports of a blind this soon after its previous report belong to the same travel */
    travelMs: number;
    /** A sensor becoming active this soon after a change: the bridge reacted before the report arrived */
    sensorLagMs: number;
    /** Changes of other instances this soon after a command belong to it (routine, scene across systems) */
    routineMs: number;
    /** Brightness reports of a lamp this soon after an action on it continue its transition (polled bridges) */
    transitionMs: number;
    /** Tolerance when matching a learned delay */
    delayToleranceSec: number;
    /** Tolerance of a schedule (time of day) */
    scheduleToleranceSec: number;
    /** Changes per day from which an output without commands counts as regulated */
    regulatorPerDay: number;
}

export const DEFAULT_CLEANUP_OPTIONS: CleanupOptions = {
    burstMs: 2_000,
    deviceMs: 5_000,
    targetMs: 180_000,
    buttonMs: 3_000,
    travelMs: 60_000,
    sensorLagMs: 5_000,
    transitionMs: 60_000,
    routineMs: 5_000,
    delayToleranceSec: 2,
    scheduleToleranceSec: 90,
    regulatorPerDay: 24,
};

const DAY_MS = 24 * 60 * 60 * 1000;
const COMMANDS: readonly Origin[] = ['ui', 'script', 'other'];
const ORIGIN_PRIORITY: readonly Origin[] = ['ui', 'script', 'other', 'external', 'device'];
/** Look back for a sensor that became inactive */
const AFTERRUN_WINDOW_MS = 15 * 60 * 1000;
/** A heating output changing at least this often a day is an actuator of a controller, not a person */
const HEATING_PER_DAY = 1;

/** Appends to the list of a key (no copy of the list – the cleanup runs over weeks of events) */
function append<K, V>(map: Map<K, V[]>, key: K, value: V): void {
    const list = map.get(key);
    if (list) {
        list.push(value);
    } else {
        map.set(key, [value]);
    }
}

function originOf(events: RecordedEvent[]): Origin {
    return ORIGIN_PRIORITY.find(o => events.some(e => e.o === o)) ?? 'device';
}

function reasonOf(origin: Origin): Reason {
    switch (origin) {
        case 'ui':
            return 'command';
        case 'script':
        case 'external':
        case 'other':
            return origin;
        default:
            return 'device';
    }
}

function verdictOf(reason: Reason): Verdict {
    if (reason === 'command' || reason === 'device' || reason === 'button') {
        return 'manual';
    }
    return reason === 'other' ? 'unknown' : 'automated';
}

/** Most frequent value within ± tolerance; only a pronounced peak counts */
function peak(values: number[], tolerance: number, minCount: number, minShare: number): number | undefined {
    let best: { value: number; count: number } | undefined;
    for (const value of new Set(values)) {
        const count = values.filter(v => Math.abs(v - value) <= tolerance).length;
        if (!best || count > best.count) {
            best = { value, count };
        }
    }
    if (best && best.count >= minCount && best.count >= minShare * values.length) {
        return best.value;
    }
    return undefined;
}

/**
 * Outputs that are switched by a controller: a heating output that cycles, or on/off outputs switching very often
 * (almost) without commands –
 * a single command by a script must not hide a valve that switches 200 times a day
 */
function findRegulated(
    actions: RecordedEvent[],
    states: Map<string, StateInfo>,
    days: number,
    perDay: number,
): Set<string> {
    const total = new Map<string, number>();
    const commanded = new Map<string, number>();
    const sensorDriven = new Map<string, number>();
    const values = new Map<string, Set<string>>();
    for (const e of actions) {
        values.set(e.id, (values.get(e.id) ?? new Set()).add(String(e.v)));
        total.set(e.id, (total.get(e.id) ?? 0) + 1);
        if (COMMANDS.includes(e.o)) {
            commanded.set(e.id, (commanded.get(e.id) ?? 0) + 1);
        }
        if (e.o === 'external') {
            sensorDriven.set(e.id, (sensorDriven.get(e.id) ?? 0) + 1);
        }
    }
    const regulated = new Set<string>();
    for (const [id, count] of total) {
        const changing = count / days;
        if (states.get(id)?.heating) {
            // Output of a heating function is an actuator of a controller – but only while it actually cycles:
            // a heating state that changes a few times a month was switched by a person, not by a controller
            if (changing >= HEATING_PER_DAY) {
                regulated.add(id);
            }
        } else if (
            // A controller only switches on and off (valve, pump, fan); dimmers changed by a bridge are not controllers
            (values.get(id)?.size ?? 0) <= 2 &&
            changing >= perDay &&
            (commanded.get(id) ?? 0) <= 0.02 * count &&
            (sensorDriven.get(id) ?? 0) <= 0.05 * count
        ) {
            regulated.add(id);
        }
    }
    return regulated;
}

/**
 * Groups events into actions: changes of one instance within burstMs, of one device within deviceMs (a status
 * channel reports a few seconds after the switch channel), and changes of other instances within
 * routineMs after a command (a voice routine switching blinds via ioBroker and lights via the manufacturer's cloud).
 */
function group(events: RecordedEvent[], states: Map<string, StateInfo>, options: CleanupOptions): Action[] {
    const actions: Action[] = [];
    const open = new Map<string, Action>();
    const openDevices = new Map<string, Action>();
    let lastCommand: Action | undefined;
    for (const e of events) {
        const instance = states.get(e.id)?.instance ?? e.id.split('.', 2).join('.');
        const device = states.get(e.id)?.device;
        let action = open.get(instance);
        if (!action || e.t - action.end > options.burstMs) {
            action = undefined;
        }
        const deviceAction = device ? openDevices.get(device) : undefined;
        // A blind travels for up to a minute and reports its final position at the end: still the same action
        const deviceWindow = states.get(e.id)?.category === 'blind' ? options.travelMs : options.deviceMs;
        // Reports attached to a command by the recorder (c) are reports, not new commands
        const isReport = !COMMANDS.includes(e.o) || e.c === 1;
        if (!action && deviceAction && isReport && e.t - deviceAction.end <= deviceWindow) {
            action = deviceAction;
        }
        if (!action && lastCommand && !COMMANDS.includes(e.o) && e.t - lastCommand.start <= options.routineMs) {
            action = lastCommand;
        }
        if (!action) {
            action = {
                start: e.t,
                end: e.t,
                events: [],
                ids: [],
                instances: [],
                origin: e.o,
                reason: 'device',
                verdict: 'manual',
            };
            actions.push(action);
        }
        action.events.push(e);
        action.end = Math.max(action.end, e.t);
        if (!action.ids.includes(e.id)) {
            action.ids.push(e.id);
        }
        if (!action.instances.includes(instance)) {
            action.instances.push(instance);
        }
        open.set(instance, action);
        if (device) {
            openDevices.set(device, action);
        }
        if (COMMANDS.includes(e.o)) {
            lastCommand = action;
        }
    }
    for (const action of actions) {
        action.origin = originOf(action.events);
        action.reason = reasonOf(action.origin);
        action.verdict = verdictOf(action.reason);
    }
    return actions;
}

function sameValue(a: ioBroker.StateValue, b: ioBroker.StateValue): boolean {
    if (typeof a === 'number' && typeof b === 'number') {
        return Math.abs(a - b) <= 1;
    }
    return a === b;
}

/**
 * Target reached: a device reporting exactly the value a command set on the same device shortly before belongs to the
 * command – a blind reports its final position only after 30 s of travel, without reports in between.
 */
function mergeTargets(actions: Action[], states: Map<string, StateInfo>, options: CleanupOptions): Action[] {
    const commands = new Map<string, { action: Action; value: ioBroker.StateValue; t: number }[]>();
    const result: Action[] = [];
    for (const action of actions) {
        if (action.reason === 'device') {
            const device = (e: RecordedEvent): string | undefined => states.get(e.id)?.device;
            const target = (e: RecordedEvent): Action | undefined => {
                const id = device(e);
                return (commands.get(id ?? '') ?? [])
                    .filter(c => e.t - c.t <= options.targetMs && sameValue(c.value, e.v))
                    .map(c => c.action)
                    .pop();
            };
            const targets = action.events.map(target);
            const command = targets[0];
            if (command && targets.every(t => t === command)) {
                command.events.push(...action.events);
                command.end = Math.max(command.end, action.end);
                for (const id of action.ids) {
                    if (!command.ids.includes(id)) {
                        command.ids.push(id);
                    }
                }
                continue;
            }
        }
        if (COMMANDS.includes(action.origin)) {
            for (const e of action.events.filter(ev => COMMANDS.includes(ev.o))) {
                const id = states.get(e.id)?.device;
                if (id) {
                    // Only commands that can still be reached keep their place
                    const recent = (commands.get(id) ?? []).filter(c => e.t - c.t <= options.targetMs);
                    recent.push({ action, value: e.v, t: e.t });
                    commands.set(id, recent);
                }
            }
        }
        result.push(action);
    }
    return result;
}

/** Brightness of a lamp that is off: the bridge prepares the next switch-on, nobody sees it */
function markBackground(actions: Action[], events: RecordedEvent[], states: Map<string, StateInfo>): void {
    // On/off reports per device, in time order
    const switches = new Map<string, { times: number[]; values: boolean[] }>();
    for (const e of events) {
        const info = states.get(e.id);
        if (typeof e.v === 'boolean' && info?.category === 'light' && info.device) {
            const list = switches.get(info.device) ?? { times: [], values: [] };
            list.times.push(e.t);
            list.values.push(e.v);
            switches.set(info.device, list);
        }
    }
    const isOffBefore = (device: string, t: number): boolean => {
        const list = switches.get(device);
        const index = list ? lastIndexAtOrBefore(list.times, t - 1) : -1;
        return !!list && index >= 0 && !list.values[index];
    };
    for (const action of actions.filter(isDevice)) {
        if (!action.events.every(e => states.get(e.id)?.category === 'dimmer')) {
            continue;
        }
        const devices = [...new Set(action.events.map(e => states.get(e.id)?.device ?? e.id))];
        if (devices.every(device => isOffBefore(device, action.start))) {
            setReason(action, 'background', 'brightness of a lamp that is off');
        }
    }
}

/**
 * The action switches something on (what a motion sensor can cause): any switch goes on, or – without switches – any
 * brightness above zero. Group values reported alongside ("all lights": average brightness) do not decide it.
 */
function switchesOn(action: Action): boolean {
    const switches = action.events.filter(e => typeof e.v === 'boolean');
    if (switches.length) {
        return switches.some(e => e.v === true);
    }
    return action.events.some(e => typeof e.v === 'number' && e.v > 0);
}

function isDevice(action: Action): boolean {
    return action.reason === 'device';
}

function setReason(action: Action, reason: Reason, detail?: string): void {
    action.reason = reason;
    action.verdict = verdictOf(reason);
    action.detail = detail;
}

/** Sensor that became inactive on the instance within the window before the action, per sensor the latest one */
/** Index of the last time at or before t in an ascending list, -1 if none (binary search) */
function lastIndexAtOrBefore(times: number[], t: number): number {
    let lo = 0;
    let hi = times.length - 1;
    let found = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (times[mid] <= t) {
            found = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return found;
}

/** Times at which sensors became inactive, per instance and sensor, ascending */
type SensorEnds = Map<string, Map<string, number[]>>;

/** Per sensor of the action's instances: the latest time it became inactive within the window before the action */
function sensorEnds(action: Action, ends: SensorEnds): { sensor: string; delaySec: number }[] {
    const result: { sensor: string; delaySec: number }[] = [];
    for (const instance of action.instances) {
        for (const [sensor, times] of ends.get(instance) ?? []) {
            const index = lastIndexAtOrBefore(times, action.start);
            if (index >= 0 && action.start - times[index] <= AFTERRUN_WINDOW_MS) {
                result.push({ sensor, delaySec: Math.round((action.start - times[index]) / 1000) });
            }
        }
    }
    return result;
}

function inactive(value: ioBroker.StateValue): boolean {
    return value === false || value === 0;
}

function valueKey(value: ioBroker.StateValue): string {
    return typeof value === 'number' ? String(Math.round(value)) : String(value);
}

function secondOfDay(ts: number): number {
    const d = new Date(ts);
    return d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
}

function clock(seconds: number): string {
    // Rounded to the minute: a schedule reported at its median shall not look earlier than it is
    const minutes = ((Math.round(seconds / 60) % 1440) + 1440) % 1440;
    const pad = (n: number): string => String(n).padStart(2, '0');
    return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function cleanup(
    events: RecordedEvent[],
    states: Map<string, StateInfo>,
    options: CleanupOptions = DEFAULT_CLEANUP_OPTIONS,
): CleanupResult {
    const sorted = [...events].sort((a, b) => a.t - b.t);
    const sensorEvents = sorted.filter(e => e.o === 'sensor');
    const actionEvents = sorted.filter(e => e.o !== 'sensor' && e.o !== 'button');
    const presses = sorted.filter(e => e.o === 'button');
    const days = sorted.length ? Math.max(1, (sorted[sorted.length - 1].t - sorted[0].t) / DAY_MS) : 1;
    const learned: Learned = { afterrun: [], regulators: [], schedules: [] };

    // 1. Controllers: their outputs are actions of their own and never part of a person's action
    const regulated = findRegulated(actionEvents, states, days, options.regulatorPerDay);
    learned.regulators = [...regulated].sort();
    // A command from a user interface on a heating output is a handgriff: someone switched the heating on, off or
    // down – the valve keeps cycling without it
    const regulatorEvent = (e: RecordedEvent): boolean =>
        regulated.has(e.id) && !(e.o === 'ui' && states.get(e.id)?.heating);
    const regulatorActions: Action[] = actionEvents.filter(regulatorEvent).map(e => ({
        start: e.t,
        end: e.t,
        events: [e],
        ids: [e.id],
        instances: [states.get(e.id)?.instance ?? e.id.split('.', 2).join('.')],
        origin: e.o,
        reason: states.get(e.id)?.heating ? 'heating' : 'regulator',
        verdict: 'automated',
    }));
    const actions = mergeTargets(
        group(
            actionEvents.filter(e => !regulatorEvent(e)),
            states,
            options,
        ),
        states,
        options,
    );

    // 2. Background: brightness changes of a lamp that is off are invisible – no action at all
    markBackground(actions, actionEvents, states);

    // 3. Afterrun: constant delay after a sensor became inactive, learned per sensor
    const ends: SensorEnds = new Map();
    for (const e of sensorEvents) {
        if (inactive(e.v)) {
            const instance = states.get(e.id)?.instance ?? e.id.split('.', 2).join('.');
            let perSensor = ends.get(instance);
            if (!perSensor) {
                perSensor = new Map();
                ends.set(instance, perSensor);
            }
            append(perSensor, e.id, e.t);
        }
    }
    const delays = new Map<string, number[]>();
    for (const action of actions.filter(isDevice)) {
        for (const { sensor, delaySec } of sensorEnds(action, ends)) {
            append(delays, sensor, delaySec);
        }
    }
    const afterrun = new Map<string, number[]>();
    for (const [sensor, values] of delays) {
        // A delay needs a pronounced peak: with many sensors on one bridge some delay always matches some sensor
        const found: number[] = [];
        let rest = values.filter(v => v >= 20);
        for (;;) {
            const value = peak(rest, options.delayToleranceSec, 5, 0.25);
            if (value === undefined) {
                break;
            }
            found.push(value);
            learned.afterrun.push({
                sensor,
                delaySec: value,
                count: rest.filter(v => Math.abs(v - value) <= options.delayToleranceSec).length,
            });
            rest = rest.filter(v => Math.abs(v - value) > options.delayToleranceSec);
        }
        if (found.length) {
            afterrun.set(sensor, found);
        }
    }
    for (const action of actions.filter(isDevice)) {
        const match = sensorEnds(action, ends).find(({ sensor, delaySec }) =>
            afterrun.get(sensor)?.some(d => Math.abs(d - delaySec) <= options.delayToleranceSec),
        );
        if (match) {
            setReason(action, 'afterrun', `${match.delaySec} s after ${match.sensor} became inactive`);
        }
    }

    // 4. Warning: constant gap between two changes of the same device (dim, then off)
    // Per device, not per state: a lamp dims (brightness) and then switches off (on/off) – two states, one device
    const byDevice = new Map<string, Action[]>();
    for (const action of actions) {
        for (const device of new Set(action.ids.map(id => states.get(id)?.device ?? id))) {
            append(byDevice, device, action);
        }
    }
    const gaps: number[] = [];
    for (const list of byDevice.values()) {
        for (let i = 1; i < list.length; i++) {
            const gap = Math.round((list[i].start - list[i - 1].start) / 1000);
            if (gap >= 5 && gap <= 120 && !isCommand(list[i]) && !isCommand(list[i - 1])) {
                gaps.push(gap);
            }
        }
    }
    const gap = peak(gaps, 1, 8, 0.1);
    if (gap !== undefined) {
        learned.warningGapSec = gap;
        for (const list of byDevice.values()) {
            for (let i = 1; i < list.length; i++) {
                const [first, second] = [list[i - 1], list[i]];
                if (
                    // ± 2 s: the gap is learned in whole seconds, real gaps scatter around it (29.4 s, 30.6 s …)
                    Math.abs((second.start - first.start) / 1000 - gap) <= 2 &&
                    !isCommand(first) &&
                    !isCommand(second)
                ) {
                    for (const action of [first, second].filter(isDevice)) {
                        setReason(action, 'warning', `${gap} s between two changes of the device`);
                    }
                }
            }
        }
    }

    // 5. Fade: many small steps of one device within minutes
    for (const list of byDevice.values()) {
        const devices = list.filter(a => isDevice(a) || a.reason === 'fade');
        // Sliding window of ± 150 s around each action (the list is in time order)
        let lo = 0;
        let hi = 0;
        for (let i = 0; i < devices.length; i++) {
            while (devices[i].start - devices[lo].start > 150_000) {
                lo++;
            }
            while (hi + 1 < devices.length && devices[hi + 1].start - devices[i].start <= 150_000) {
                hi++;
            }
            const count = hi - lo + 1;
            if (count >= 5) {
                for (let k = lo; k <= hi; k++) {
                    setReason(devices[k], 'fade', `${count} steps within minutes`);
                }
            }
        }
    }

    // 6. Late sensor: the bridge reacted before the motion report reached ioBroker (seconds later). Changes followed
    //    by a sensor of the same instance becoming active within sensorLagMs were made by the bridge.
    const activations = new Map<string, number[]>();
    for (const e of sensorEvents) {
        if (!inactive(e.v)) {
            append(activations, states.get(e.id)?.instance ?? e.id.split('.', 2).join('.'), e.t);
        }
    }
    for (const action of actions.filter(a => isDevice(a) && switchesOn(a))) {
        const late = action.instances.some(instance => {
            const times = activations.get(instance) ?? [];
            const index = lastIndexAtOrBefore(times, action.start + options.sensorLagMs);
            return index >= 0 && times[index] > action.start;
        });
        if (late) {
            setReason(
                action,
                'external',
                'a sensor reported activity right afterwards (bridge faster than the report)',
            );
        }
    }

    // A motion sensor switches on, never off: an "off" right after a motion was a person leaving the room. The
    // recorder's 3-s rule cannot know that, so its verdict is corrected here.
    for (const action of actions.filter(a => a.reason === 'external' && !switchesOn(a))) {
        setReason(action, 'device');
    }

    // 7. Button: a press right before a change (any instance – a central unit may link a button of one interface to
    //    an actuator of another). Only changes not explained otherwise; a press proves the person.
    const pressTimes = presses.map(p => p.t);
    for (const action of actions.filter(a => isDevice(a) || a.reason === 'external')) {
        const index = lastIndexAtOrBefore(pressTimes, action.start);
        if (index >= 0 && action.start - pressTimes[index] <= options.buttonMs) {
            setReason(action, 'button', `after a press of ${presses[index].id}`);
        }
    }

    // 8. Schedule: same state, same value, same time of day (± tolerance) on several days
    const candidates = actions.filter(a => a.reason === 'device' || a.reason === 'command');
    const slots = new Map<string, { action: Action; day: string; second: number }[]>();
    for (const action of candidates) {
        for (const e of action.events) {
            const key = `${e.id}|${valueKey(e.v)}`;
            const day = new Date(e.t).toDateString();
            append(slots, key, { action, day, second: secondOfDay(e.t) });
        }
    }
    const tolerance = options.scheduleToleranceSec;
    for (const [key, list] of slots) {
        const [id, value] = key.split('|');
        // One schedule at a time: the centre with the most days, then the rest of the list (a state may have one
        // in the morning and another in the evening). The centre is a time that really occurred, and every time of
        // the window lies within ± tolerance of it – so a schedule is one entry, and a person switching between
        // 21:40 and 21:46 (three minutes apart) is no schedule.
        const open = [...list].sort((a, b) => a.second - b.second);
        for (;;) {
            let best: { from: number; to: number; days: number } | undefined;
            for (let i = 0; i < open.length; i++) {
                const center = open[i].second;
                if (i > 0 && open[i - 1].second === center) {
                    continue;
                }
                let from = i;
                while (from > 0 && center - open[from - 1].second <= tolerance) {
                    from--;
                }
                let to = i;
                while (to + 1 < open.length && open[to + 1].second - center <= tolerance) {
                    to++;
                }
                const days = new Set(open.slice(from, to + 1).map(o => o.day)).size;
                if (
                    days >= 4 &&
                    (!best || days > best.days || (days === best.days && to - from < best.to - best.from))
                ) {
                    best = { from, to, days };
                }
            }
            if (!best) {
                break;
            }
            const window = open.splice(best.from, best.to - best.from + 1);
            const time = clock(median(window.map(o => o.second)));
            if (!learned.schedules.some(s => s.id === id && s.value === value && s.time === time)) {
                learned.schedules.push({ id, value, time, days: best.days });
            }
            for (const o of window) {
                setReason(o.action, 'schedule', `every day around ${time} (${best.days} days)`);
            }
        }
    }

    // 9. Transition: a lamp that fades reports its brightness for a while, and a polled bridge delivers the steps up to a
    //    minute late. A brightness report of a lamp that stays on, right after an action on the same lamps, continues
    //    that action: an automation's transition, or part of the person's action – never a second action.
    const continued = continueTransitions(actions, states, options);

    return {
        // Invisible changes are no actions at all
        actions: [...actions.filter(a => a.reason !== 'background' && !continued.has(a)), ...regulatorActions].sort(
            (a, b) => a.start - b.start,
        ),
        learned,
    };
}

/** Marks or merges the brightness reports that continue an action; returns the merged ones (to be dropped) */
function continueTransitions(actions: Action[], states: Map<string, StateInfo>, options: CleanupOptions): Set<Action> {
    const merged = new Set<Action>();
    const last = new Map<string, Action>();
    const devicesOf = (action: Action): string[] => [...new Set(action.ids.map(id => states.get(id)?.device ?? id))];
    for (const action of [...actions].sort((a, b) => a.start - b.start)) {
        const devices = devicesOf(action);
        const brightness = action.events.every(
            e => states.get(e.id)?.category === 'dimmer' && typeof e.v === 'number' && e.v > 0,
        );
        const previous = last.get(devices[0]);
        if (
            isDevice(action) &&
            brightness &&
            previous &&
            devices.every(d => last.get(d) === previous) &&
            action.start - previous.end <= options.transitionMs
        ) {
            const seconds = Math.round((action.start - previous.start) / 1000);
            if (previous.verdict === 'automated') {
                setReason(action, 'fade', `continues the transition of an automation ${seconds} s before`);
            } else {
                previous.events.push(...action.events);
                previous.end = Math.max(previous.end, action.end);
                for (const id of action.ids) {
                    if (!previous.ids.includes(id)) {
                        previous.ids.push(id);
                    }
                }
                merged.add(action);
                continue;
            }
        }
        for (const device of devices) {
            last.set(device, action);
        }
    }
    return merged;
}

function isCommand(action: Action): boolean {
    return COMMANDS.includes(action.origin);
}

/** Actions per verdict and reason, e.g. for statistics */
export function summarize(actions: Action[]): {
    verdict: Record<Verdict, number>;
    reason: Partial<Record<Reason, number>>;
} {
    const verdict: Record<Verdict, number> = { manual: 0, automated: 0, unknown: 0 };
    const reason: Partial<Record<Reason, number>> = {};
    for (const action of actions) {
        verdict[action.verdict]++;
        reason[action.reason] = (reason[action.reason] ?? 0) + 1;
    }
    return { verdict, reason };
}
