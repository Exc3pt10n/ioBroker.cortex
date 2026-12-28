/**
 * Suggestions: recurring manual actions at the same time of day, as automations worth creating.
 *
 * Only manual actions after the cleanup count, so existing automations are never suggested again. Days are the
 * measure ("on 4 of 5 working days"), not the number of actions. The time refers to the clock or to sunrise/sunset,
 * whichever scatters less. Every suggestion says in one sentence why it was made.
 */
import { createHash } from 'node:crypto';
import type { Action } from './cleanup';
import type { ObservedState } from './relevance';
import { sunTimes } from './sun';

export type Direction = 'on' | 'off' | 'open' | 'close';
export type DayType = 'workdays' | 'weekend' | 'daily';
export type Reference = 'clock' | 'sunrise' | 'sunset';

export interface Suggestion {
    id: string;
    /** time: recurring time of day; follow: follows another change ("when X goes off, Y goes off too") */
    kind: 'time' | 'follow';
    device: string;
    /** State that was switched (the first one of the actions) */
    stateId: string;
    name: string;
    room?: string;
    category: string;
    direction: Direction;
    /** Typical value (e.g. brightness 70) */
    value: ioBroker.StateValue;
    /** Time patterns: kind of days, typical time of day HH:MM (clock) or offset to the sun in minutes */
    days?: DayType;
    time?: string;
    reference?: Reference;
    offsetMinutes?: number;
    /** Follow-ups: the change it follows, and the typical delay */
    trigger?: {
        device: string;
        stateId: string;
        name: string;
        direction: Direction | 'opened' | 'closed' | 'motion';
        sensor: boolean;
        /** Mostly switched by an automation (by: sending adapter of a script): extend that automation */
        automated?: boolean;
        by?: string;
    };
    delaySeconds?: number;
    /** Follow-ups: only when it is dark (sunset to sunrise) */
    condition?: 'dark';
    /**
     * Evidence: time patterns – days with the action in the window of all observed days of this kind; follow-ups –
     * cases with the follow-up of all cases in which it was possible
     */
    support: { days: number; of: number };
    savingsPerWeek: number;
    title: string;
    reason: string;
    /** Below the thresholds of a suggestion: shown for information only */
    observation?: boolean;
}

export type FeedbackAction = 'accept' | 'reject' | 'snooze';

/**
 * Why a suggestion was rejected:
 * - wrong: the pattern was detected wrongly (an error of Cortex, counts for the quality) – never returns
 * - unwanted: detected correctly, but not wanted – may return with clearly more evidence
 * - never: no suggestions for this device at all
 */
export type RejectReason = 'wrong' | 'unwanted' | 'never';
export const REJECT_REASONS: readonly RejectReason[] = ['wrong', 'unwanted', 'never'];

export interface FeedbackEntry {
    status: 'accepted' | 'rejected' | 'snoozed';
    /** Rejected: why (entries without a reason are from before the reasons and count as unwanted) */
    reason?: RejectReason;
    kind?: Suggestion['kind'];
    device?: string;
    direction?: Direction;
    /** Name of the device (to show the devices that are never suggested) */
    name?: string;
    at: number;
    /** Snoozed until */
    until?: number;
    /** Support when the user reacted – a rejected suggestion may only return with clearly more evidence */
    days: number;
    share: number;
    rejections: number;
    title: string;
}

export type FeedbackStore = Record<string, FeedbackEntry>;

export interface SuggestionOptions {
    /** Minimum number of days with the action at about the same time */
    minDays: number;
    /** Minimum share of the observed days of this kind */
    minShare: number;
    /** Half width of the time window in minutes */
    windowMinutes: number;
    lang: string;
    location?: { latitude: number; longitude: number };
}

export const DEFAULT_SUGGESTION_OPTIONS: Omit<SuggestionOptions, 'lang'> = {
    minDays: 4,
    minShare: 0.6,
    windowMinutes: 30,
};

/** Rules for showing a rejected suggestion again (concept: clearly more evidence, not before 90 days) */
const RETURN_AFTER_MS = 90 * 24 * 60 * 60 * 1000;
const RETURN_FACTOR_DAYS = 2;
const RETURN_PLUS_SHARE = 0.15;
const SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;

interface Occurrence {
    date: string;
    second: number;
    action: Action;
    value: ioBroker.StateValue;
}

const DAY_SECONDS = 24 * 60 * 60;
/** A pattern refers to the sun only within 2 h of sunrise/sunset … */
const SUN_MAX_OFFSET = 2 * 60 * 60;
/** … and once the sun has moved by at least 10 min in the observed days (otherwise clock and sun look alike) */
const SUN_MIN_SHIFT = 10 * 60;

export function direction(category: string | undefined, value: ioBroker.StateValue): Direction | undefined {
    if (category === 'blind') {
        if (typeof value !== 'number') {
            return undefined;
        }
        return value >= 80 ? 'open' : value <= 20 ? 'close' : undefined;
    }
    if (typeof value === 'boolean') {
        return value ? 'on' : 'off';
    }
    if (typeof value === 'number') {
        return value > 0 ? 'on' : 'off';
    }
    return undefined;
}

export function localDate(ms: number): string {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function secondOfDay(ms: number): number {
    const d = new Date(ms);
    return d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
}

function isWeekend(date: string): boolean {
    const [y, m, d] = date.split('-').map(Number);
    const day = new Date(y, m - 1, d).getDay();
    return day === 0 || day === 6;
}

function clock(seconds: number): string {
    const s = ((Math.round(seconds) % DAY_SECONDS) + DAY_SECONDS) % DAY_SECONDS;
    return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}`;
}

export function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function spread(values: number[]): number {
    const m = values.reduce((s, v) => s + v, 0) / values.length;
    return Math.sqrt(values.reduce((s, v) => s + (v - m) ** 2, 0) / values.length);
}

interface Cluster {
    days: number;
    values: number[];
    occurrences: Occurrence[];
}

/** The time window (± windowMinutes) that covers the most different days; ties: the tighter one */
function bestCluster(
    occurrences: Occurrence[],
    valueOf: (o: Occurrence) => number | undefined,
    window: number,
): Cluster | undefined {
    const items = occurrences
        .map(o => ({ o, v: valueOf(o) }))
        .filter((x): x is { o: Occurrence; v: number } => x.v !== undefined)
        .sort((a, b) => a.v - b.v);
    let best: Cluster | undefined;
    for (const center of items) {
        const inside = items.filter(x => Math.abs(x.v - center.v) <= window);
        const days = new Set(inside.map(x => x.o.date)).size;
        const values = inside.map(x => x.v);
        if (!best || days > best.days || (days === best.days && spread(values) < spread(best.values))) {
            best = { days, values, occurrences: inside.map(x => x.o) };
        }
    }
    return best;
}

const TEXTS = {
    de: {
        verb: { on: 'einschalten', off: 'ausschalten', open: 'öffnen', close: 'schließen' },
        past: { on: 'eingeschaltet', off: 'ausgeschaltet', open: 'geöffnet', close: 'geschlossen' },
        days: { workdays: 'werktags', weekend: 'am Wochenende', daily: 'täglich' },
        ofDays: { workdays: 'Werktagen', weekend: 'Wochenendtagen', daily: 'Tagen' },
        at: (time: string) => `um ${time}`,
        sun: (minutes: number, ref: 'sunrise' | 'sunset') => {
            const event = ref === 'sunrise' ? 'Sonnenaufgang' : 'Sonnenuntergang';
            if (Math.abs(minutes) < 5) {
                return `bei ${event}`;
            }
            return `${Math.abs(minutes)} Min. ${minutes < 0 ? 'vor' : 'nach'} ${event}`;
        },
        title: (name: string, days: string, when: string, verb: string) => `${name} ${days} ${when} ${verb}`,
        reason: (
            name: string,
            days: number,
            of: number,
            ofDays: string,
            from: string,
            to: string,
            past: string,
            savings: number,
        ) =>
            `${name} wurde an ${days} von ${of} ${ofDays} zwischen ${from} und ${to} von Hand ${past}. Spart etwa ${savings} Handgriffe pro Woche.`,
    },
    en: {
        verb: { on: 'switch on', off: 'switch off', open: 'open', close: 'close' },
        past: { on: 'switched on', off: 'switched off', open: 'opened', close: 'closed' },
        days: { workdays: 'on working days', weekend: 'at weekends', daily: 'every day' },
        ofDays: { workdays: 'working days', weekend: 'weekend days', daily: 'days' },
        at: (time: string) => `at ${time}`,
        sun: (minutes: number, ref: 'sunrise' | 'sunset') => {
            const event = ref;
            if (Math.abs(minutes) < 5) {
                return `at ${event}`;
            }
            return `${Math.abs(minutes)} min ${minutes < 0 ? 'before' : 'after'} ${event}`;
        },
        title: (name: string, days: string, when: string, verb: string) =>
            `${verb[0].toUpperCase()}${verb.slice(1)} ${name} ${days} ${when}`,
        reason: (
            name: string,
            days: number,
            of: number,
            ofDays: string,
            from: string,
            to: string,
            past: string,
            savings: number,
        ) =>
            `${name} was ${past} by hand on ${days} of ${of} ${ofDays} between ${from} and ${to}. Saves about ${savings} actions per week.`,
    },
};

function texts(lang: string): typeof TEXTS.en {
    return lang === 'de' ? TEXTS.de : TEXTS.en;
}

function suggestionId(device: string, dir: Direction, days: DayType, reference: Reference, minutes: number): string {
    // Rounded to half an hour, so that the id stays the same while the time shifts a little
    const slot = Math.round(minutes / 30);
    return createHash('sha256').update(`${device}|${dir}|${days}|${reference}|${slot}`).digest('hex').slice(0, 12);
}

interface Pattern {
    days: DayType;
    occurrences: Occurrence[];
    support: { days: number; of: number };
    reference: Reference;
    /** Clock seconds or sun offset seconds (median) */
    center: number;
    from: number;
    to: number;
}

/**
 * Time patterns of manual actions.
 *
 * @param actions all actions after the cleanup (manual ones are used, automated ones prevent suggesting what runs already)
 * @param lookup observed state by ID (name, room, device, category)
 * @param observedDates complete days with recorded data (YYYY-MM-DD)
 * @param options thresholds, language and location
 */
export function findTimePatterns(
    actions: Action[],
    lookup: (id: string) => ObservedState | undefined,
    observedDates: string[],
    options: SuggestionOptions,
): Suggestion[] {
    const t = texts(options.lang);
    const window = options.windowMinutes * 60;
    const observed = new Set(observedDates);
    const groups = new Map<
        string,
        { state: ObservedState; dir: Direction; occurrences: Occurrence[]; automated: Occurrence[] }
    >();
    for (const action of actions) {
        const first = action.events[0];
        const state = lookup(first.id);
        const date = localDate(action.start);
        if (!state || state.kind !== 'action' || !observed.has(date)) {
            continue;
        }
        const dir = direction(state.category, first.v);
        if (!dir) {
            continue;
        }
        const key = `${state.device}|${dir}`;
        const group = groups.get(key) ?? { state, dir, occurrences: [], automated: [] };
        const occurrence = { date, second: secondOfDay(action.start), action, value: first.v };
        if (action.verdict === 'manual') {
            group.occurrences.push(occurrence);
        } else if (action.verdict === 'automated') {
            group.automated.push(occurrence);
        }
        groups.set(key, group);
    }

    const sunCache = new Map<string, { sunrise?: number; sunset?: number }>();
    const sunSecond = (date: string, ref: 'sunrise' | 'sunset'): number | undefined => {
        if (!options.location) {
            return undefined;
        }
        let times = sunCache.get(date);
        if (!times) {
            const [y, m, d] = date.split('-').map(Number);
            const sun = sunTimes(
                new Date(y, m - 1, d, 12).getTime(),
                options.location.latitude,
                options.location.longitude,
            );
            times = {
                sunrise: sun.sunrise !== undefined ? secondOfDay(sun.sunrise) : undefined,
                sunset: sun.sunset !== undefined ? secondOfDay(sun.sunset) : undefined,
            };
            sunCache.set(date, times);
        }
        return times[ref];
    };

    const sensorControlled = sensorControlledDevices(actions, lookup);
    const suggestions: Suggestion[] = [];
    for (const { state, dir, occurrences, automated } of groups.values()) {
        if (sensorControlled.has(state.device)) {
            continue;
        }
        const patterns: Pattern[] = [];
        const separate: Pattern[] = [];
        for (const days of ['workdays', 'weekend'] as const) {
            const dates = observedDates.filter(d => (days === 'weekend') === isWeekend(d));
            const own = occurrences.filter(o => (days === 'weekend') === isWeekend(o.date));
            if (!dates.length || !own.length) {
                continue;
            }
            const pattern = findPattern(own, dates, days, window, sunSecond, options);
            if (pattern) {
                separate.push(pattern);
            }
        }
        // Every day at about the same time: one daily suggestion – unless working days and weekends differ clearly
        const daily = findPattern(occurrences, observedDates, 'daily', window, sunSecond, options);
        const differ =
            separate.length === 2 &&
            (separate[0].reference !== separate[1].reference ||
                Math.abs(separate[0].center - separate[1].center) > window);
        patterns.push(...(daily && !differ ? [daily] : separate));
        for (const pattern of patterns) {
            // Already automated: automations do the same thing in this window more often than the person
            const auto = automated.filter(o => {
                const v =
                    pattern.reference === 'clock' ? o.second : o.second - (sunSecond(o.date, pattern.reference) ?? 0);
                return v >= pattern.from - window && v <= pattern.to + window;
            });
            if (new Set(auto.map(o => o.date)).size >= pattern.support.days) {
                continue;
            }
            suggestions.push(toSuggestion(state, dir, pattern, t));
        }
    }
    // Time of day of a suggestion: a sun reference is converted at a day in the middle of the observation, so
    // "on at sunrise" and "off at 07:11 by the clock" can be compared with each other
    const anchor = observedDates[Math.floor(observedDates.length / 2)];
    const clockMinute = (s: Suggestion): number | undefined => {
        if (!s.reference || s.reference === 'clock') {
            const [h, m] = (s.time ?? '00:00').split(':').map(Number);
            return h * 60 + m;
        }
        const sun = anchor === undefined ? undefined : sunSecond(anchor, s.reference);
        return sun === undefined ? undefined : Math.round((sun + (s.offsetMinutes ?? 0) * 60) / 60);
    };
    return withoutShortUse(suggestions, window, clockMinute).sort(
        (a, b) => b.savingsPerWeek - a.savingsPerWeek || b.support.days - a.support.days,
    );
}

/** At least this many switch-ons by a sensor, and at least this share of all switch-ons */
const SENSOR_CONTROL_MIN = 5;
const SENSOR_CONTROL_SHARE = 0.5;

/**
 * Devices that a sensor switches on most of the time (a motion sensor of a bridge): the same automation switches them
 * off again. Switching them by hand only beats the automation by a few minutes – no suggestion for them.
 */
export function sensorControlledDevices(
    actions: Action[],
    lookup: (id: string) => ObservedState | undefined,
): Set<string> {
    const counts = new Map<string, { sensor: number; all: number }>();
    for (const action of actions) {
        if (!action.events.some(e => e.v === true)) {
            continue;
        }
        const device = lookup(action.events[0].id)?.device;
        if (!device) {
            continue;
        }
        const c = counts.get(device) ?? { sensor: 0, all: 0 };
        c.all++;
        if (action.reason === 'external') {
            c.sensor++;
        }
        counts.set(device, c);
    }
    return new Set(
        [...counts]
            .filter(([, c]) => c.sensor >= SENSOR_CONTROL_MIN && c.sensor >= SENSOR_CONTROL_SHARE * c.all)
            .map(([device]) => device),
    );
}

const OPPOSITE: Record<Direction, Direction> = { on: 'off', off: 'on', open: 'close', close: 'open' };

/**
 * On and off of the same device in the same time window: switched on and off again within minutes (walking through a
 * room) – no case for a time automation, both are dropped.
 */
function withoutShortUse(
    suggestions: Suggestion[],
    window: number,
    clockMinute: (s: Suggestion) => number | undefined,
): Suggestion[] {
    return suggestions.filter(s => {
        const minute = clockMinute(s);
        return (
            minute === undefined ||
            !suggestions.some(o => {
                const other = clockMinute(o);
                return (
                    other !== undefined &&
                    o.device === s.device &&
                    o.direction === OPPOSITE[s.direction] &&
                    (o.days === s.days || o.days === 'daily' || s.days === 'daily') &&
                    Math.abs(other - minute) * 60 <= window
                );
            })
        );
    });
}

function findPattern(
    occurrences: Occurrence[],
    observedDates: string[],
    days: DayType,
    window: number,
    sunSecond: (date: string, ref: 'sunrise' | 'sunset') => number | undefined,
    options: SuggestionOptions,
): Pattern | undefined {
    const candidates: { reference: Reference; cluster: Cluster }[] = [];
    const clockCluster = bestCluster(occurrences, o => o.second, window);
    if (clockCluster) {
        candidates.push({ reference: 'clock', cluster: clockCluster });
    }
    for (const ref of ['sunrise', 'sunset'] as const) {
        const cluster = bestCluster(
            occurrences,
            o => {
                const sun = sunSecond(o.date, ref);
                return sun === undefined ? undefined : o.second - sun;
            },
            window,
        );
        if (!cluster) {
            continue;
        }
        // The sun can only explain an action close to it, and only once it has moved noticeably in the observed days
        const sunTimesOfDays = cluster.occurrences.map(o => sunSecond(o.date, ref) ?? 0);
        const moved = Math.max(...sunTimesOfDays) - Math.min(...sunTimesOfDays);
        if (Math.abs(median(cluster.values)) <= SUN_MAX_OFFSET && moved >= SUN_MIN_SHIFT) {
            candidates.push({ reference: ref, cluster });
        }
    }
    // The sun only wins when it explains clearly better (more days, or a much tighter window)
    let chosen = candidates[0];
    for (const c of candidates.slice(1)) {
        if (
            c.cluster.days > chosen.cluster.days ||
            (c.cluster.days === chosen.cluster.days && spread(c.cluster.values) < 0.7 * spread(chosen.cluster.values))
        ) {
            chosen = c;
        }
    }
    if (!chosen) {
        return undefined;
    }
    const observedDays = observedDates.length;
    const share = chosen.cluster.days / observedDays;
    if (chosen.cluster.days < options.minDays || share < options.minShare) {
        return undefined;
    }
    return {
        days,
        occurrences: chosen.cluster.occurrences,
        support: { days: chosen.cluster.days, of: observedDays },
        reference: chosen.reference,
        center: median(chosen.cluster.values),
        from: Math.min(...chosen.cluster.values),
        to: Math.max(...chosen.cluster.values),
    };
}

function toSuggestion(state: ObservedState, dir: Direction, pattern: Pattern, t: typeof TEXTS.en): Suggestion {
    const perWeek = pattern.days === 'workdays' ? 5 : pattern.days === 'weekend' ? 2 : 7;
    const share = pattern.support.days / pattern.support.of;
    const savingsPerWeek = Math.round(share * perWeek * 10) / 10;
    const offsetMinutes = pattern.reference === 'clock' ? undefined : Math.round(pattern.center / 60);
    const when =
        pattern.reference === 'clock' ? t.at(clock(pattern.center)) : t.sun(offsetMinutes ?? 0, pattern.reference);
    const range = (v: number): string =>
        pattern.reference === 'clock' ? clock(v) : t.sun(Math.round(v / 60), pattern.reference);
    const name = state.room && !state.name.includes(state.room) ? `${state.name} (${state.room})` : state.name;
    const values = pattern.occurrences.map(o => o.value).filter((v): v is number => typeof v === 'number');
    return {
        id: suggestionId(state.device, dir, pattern.days, pattern.reference, Math.round(pattern.center / 60)),
        kind: 'time',
        device: state.device,
        stateId: state.id,
        name,
        room: state.room,
        category: state.category,
        direction: dir,
        value: values.length ? Math.round(median(values)) : dir === 'on' || dir === 'open',
        days: pattern.days,
        time: pattern.reference === 'clock' ? clock(pattern.center) : clock(0),
        reference: pattern.reference,
        offsetMinutes,
        support: pattern.support,
        savingsPerWeek,
        title: t.title(name, t.days[pattern.days], when, t.verb[dir]),
        reason: t.reason(
            name,
            pattern.support.days,
            pattern.support.of,
            t.ofDays[pattern.days],
            range(pattern.from),
            range(pattern.to),
            t.past[dir],
            savingsPerWeek,
        ),
    };
}

/**
 * Time patterns and follow-ups together. A time of day is often only a stand-in for an event ("21:48" = going to bed):
 * when a follow-up explains the same action of the same device, the time pattern gives way.
 */
export function combine(time: Suggestion[], follow: Suggestion[]): Suggestion[] {
    const explained = new Set(follow.map(s => `${s.device}|${s.direction}`));
    return [...follow, ...time.filter(s => !explained.has(`${s.device}|${s.direction}`))].sort(
        (a, b) => b.savingsPerWeek - a.savingsPerWeek || b.support.days - a.support.days,
    );
}

/** Suggestions to show: no accepted ones, no snoozed ones, rejected ones only with clearly more evidence */
export function select(candidates: Suggestion[], feedback: FeedbackStore, now: number, max = 5): Suggestion[] {
    const excluded = excludedDevices(feedback);
    return candidates
        .filter(s => {
            if (excluded.has(s.device)) {
                return false;
            }
            const entry = feedbackFor(s, feedback);
            if (!entry) {
                return true;
            }
            if (entry.status === 'accepted') {
                return false;
            }
            if (entry.status === 'snoozed') {
                return (entry.until ?? 0) <= now;
            }
            if (entry.reason === 'wrong' || entry.reason === 'never') {
                return false;
            }
            const share = s.support.days / s.support.of;
            return (
                entry.rejections < 2 &&
                now - entry.at >= RETURN_AFTER_MS &&
                s.support.days >= RETURN_FACTOR_DAYS * entry.days &&
                share >= entry.share + RETURN_PLUS_SHARE
            );
        })
        .slice(0, max);
}

export function applyFeedback(
    feedback: FeedbackStore,
    suggestion: Suggestion,
    action: FeedbackAction,
    now: number,
    reason: RejectReason = 'unwanted',
): FeedbackStore {
    const previous = feedbackFor(suggestion, feedback);
    const base = {
        kind: suggestion.kind,
        device: suggestion.device,
        direction: suggestion.direction,
        name: suggestion.name,
        at: now,
        days: suggestion.support.days,
        share: suggestion.support.days / suggestion.support.of,
        rejections: previous?.rejections ?? 0,
        title: suggestion.title,
    };
    const entry: FeedbackEntry =
        action === 'accept'
            ? { ...base, status: 'accepted' }
            : action === 'snooze'
              ? { ...base, status: 'snoozed', until: now + SNOOZE_MS }
              : { ...base, status: 'rejected', reason, rejections: base.rejections + 1 };
    return { ...feedback, [suggestion.id]: entry };
}

/**
 * The user's feedback on a suggestion. For a follow-up it applies to the action, whatever the trigger: lamps that are
 * switched together take turns as the best trigger, and "not wanted" means "I want to switch it myself".
 */
export function feedbackFor(suggestion: Suggestion, feedback: FeedbackStore): FeedbackEntry | undefined {
    const own = feedback[suggestion.id];
    if (own || suggestion.kind !== 'follow') {
        return own;
    }
    let latest: FeedbackEntry | undefined;
    for (const entry of Object.values(feedback)) {
        if (
            entry.kind === 'follow' &&
            entry.device === suggestion.device &&
            entry.direction === suggestion.direction &&
            (!latest || entry.at > latest.at)
        ) {
            latest = entry;
        }
    }
    return latest;
}

/** Devices the user never wants suggestions for */
export function excludedDevices(feedback: FeedbackStore): Set<string> {
    return new Set(
        Object.values(feedback)
            .filter(f => f.status === 'rejected' && f.reason === 'never' && f.device)
            .map(f => f.device!),
    );
}

/** Devices that are never suggested, newest first, with the name stored with the feedback */
export function excludedList(feedback: FeedbackStore): { device: string; name: string; at: number }[] {
    const latest = new Map<string, { device: string; name: string; at: number }>();
    for (const f of Object.values(feedback)) {
        if (f.status === 'rejected' && f.reason === 'never' && f.device) {
            const current = latest.get(f.device);
            if (!current || f.at > current.at) {
                latest.set(f.device, { device: f.device, name: f.name ?? f.title, at: f.at });
            }
        }
    }
    return [...latest.values()].sort((a, b) => b.at - a.at);
}

/** Suggest a device again: removes "never suggest this device"; other feedback on it stays */
export function allowDevice(feedback: FeedbackStore, device: string): FeedbackStore {
    return Object.fromEntries(
        Object.entries(feedback).filter(
            ([, f]) => !(f.status === 'rejected' && f.reason === 'never' && f.device === device),
        ),
    );
}

/**
 * How the suggestions were received, per kind – the measure of their quality. "wrong" are errors of Cortex,
 * "unwanted" and "never" are personal decisions about correct suggestions.
 */
export function feedbackSummary(feedback: FeedbackStore): Record<string, Record<string, number>> {
    const summary: Record<string, Record<string, number>> = {};
    for (const f of Object.values(feedback)) {
        const kind = (summary[f.kind ?? 'unknown'] ??= {});
        const key = f.status === 'rejected' ? (f.reason ?? 'unwanted') : f.status;
        kind[key] = (kind[key] ?? 0) + 1;
    }
    return summary;
}
