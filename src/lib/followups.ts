/**
 * Follow-ups: "when X changes, you switch Y shortly afterwards" – e.g. the bathroom light goes off after the hallway
 * light, the terrace light goes on after the terrace door opened.
 *
 * Counted only where the follow-up was possible: "Y off after X off" only counts the cases in which Y was still on.
 * Without this condition every evening on which Y was already off would count against the pattern.
 */
import { createHash } from 'node:crypto';
import type { Action } from './cleanup';
import type { RecordedEvent } from './classify';
import type { ObservedState } from './relevance';
import { sunTimes } from './sun';
import { direction, localDate, median, sensorControlledDevices, type Direction, type Suggestion } from './suggestions';

export interface FollowUpOptions {
    /** Longest delay between X and Y */
    windowSeconds: number;
    /** Minimum number of cases with the follow-up, on at least minDays different days */
    minCases: number;
    minDays: number;
    /** Share of the possible cases with the follow-up */
    minConfidence: number;
    /**
     * Share of all manual Y that followed X – X must be a main reason for Y. Not the only one: a lamp used in the
     * morning and in the evening may follow X only in the evening (confidence and lift guard against coincidence)
     */
    minCoverage: number;
    /**
     * Observations: thresholds for candidates that are not yet a suggestion (shown without buttons, so the user sees
     * what Cortex is watching). Omit for suggestions only.
     */
    observe?: { minConfidence: number; minCoverage: number };
    lang: string;
    /** For the condition "when it is dark" (sunset to sunrise) */
    location?: { latitude: number; longitude: number };
}

export const DEFAULT_FOLLOW_UP_OPTIONS: Omit<FollowUpOptions, 'lang'> = {
    windowSeconds: 10 * 60,
    minCases: 4,
    minDays: 3,
    minConfidence: 0.6,
    minCoverage: 0.25,
    observe: { minConfidence: 0.4, minCoverage: 0.15 },
};

/** Share of the cases in which an automation switched the trigger, from which the automation should be extended */
const AUTOMATED_TRIGGER = 0.5;

type TriggerDirection = Direction | 'opened' | 'closed' | 'motion';

interface Occurrence {
    t: number;
    device: string;
    dir: TriggerDirection;
    state: ObservedState;
    manual: boolean;
    sensor: boolean;
    /** Switched by an automation; by: the sending adapter of a script */
    automated: boolean;
    by?: string;
}

interface Evaluation {
    possible: number;
    delays: number[];
    days: Set<string>;
    /** Trigger cases switched by an automation */
    automated: Occurrence[];
}

function mostCommon(values: string[]): string | undefined {
    const counts = new Map<string, number>();
    for (const v of values) {
        counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
}

const IGNORED_REASONS = new Set(['heating', 'regulator', 'background']);

function isOn(dir: TriggerDirection): boolean {
    return dir === 'on' || dir === 'open';
}

const TEXTS = {
    de: {
        verb: { on: 'einschalten', off: 'ausschalten', open: 'öffnen', close: 'schließen' },
        past: { on: 'eingeschaltet', off: 'ausgeschaltet', open: 'geöffnet', close: 'geschlossen' },
        trigger: {
            on: 'eingeschaltet wird',
            off: 'ausgeschaltet wird',
            open: 'geöffnet wird',
            close: 'geschlossen wird',
            opened: 'geöffnet wird',
            closed: 'geschlossen wird',
            motion: 'Bewegung erkennt',
        },
        phrase: (dir: TriggerDirection, name: string): string =>
            ({
                on: `dem Einschalten von ${name}`,
                off: `dem Ausschalten von ${name}`,
                open: `dem Öffnen von ${name}`,
                close: `dem Schließen von ${name}`,
                opened: `dem Öffnen von ${name}`,
                closed: `dem Schließen von ${name}`,
                motion: `einer Bewegung an ${name}`,
            })[dir],
        dark: ' und es dunkel ist',
        darkReason: ' Nur bei Dunkelheit – tagsüber nicht.',
        extend: (title: string) => `Automation erweitern: ${title}`,
        automatedReason: (trigger: string, past: string, by?: string) =>
            ` ${trigger} wird meist von einer Automation${by ? ` (${by})` : ''} ${past || 'geschaltet'} – am einfachsten ergänzt du dort die Folgeaktion.`,
        observation: (
            confidence: number,
            minConfidence: number,
            coverage: number,
            minCoverage: number,
            follow: string,
        ) =>
            ` Noch kein Vorschlag: ${
                confidence < minConfidence
                    ? `dafür braucht es ${minConfidence} % der Fälle (jetzt ${confidence} %)`
                    : `dafür muss es ${minCoverage} % aller Handgriffe an ${follow} erklären (jetzt ${coverage} %)`
            }.`,
        still: { on: 'noch aus', off: 'noch an', open: 'noch zu', close: 'noch offen' },
        delay: (seconds: number) => (seconds < 60 ? 'gleich' : `etwa ${Math.round(seconds / 60)} Min.`),
        title: (follow: string, verb: string, trigger: string, when: string) =>
            `${follow} ${verb}, wenn ${trigger} ${when}`,
        reason: (
            follow: string,
            cases: number,
            of: number,
            days: number,
            delay: string,
            phrase: string,
            past: string,
            still: string,
            savings: number,
        ) =>
            `${follow} wurde in ${cases} von ${of} Fällen (an ${days} Tagen) ${delay} nach ${phrase} von Hand ${past}, wenn es ${still} war. Spart etwa ${savings} Handgriffe pro Woche.`,
    },
    en: {
        verb: { on: 'switch on', off: 'switch off', open: 'open', close: 'close' },
        past: { on: 'switched on', off: 'switched off', open: 'opened', close: 'closed' },
        trigger: {
            on: 'is switched on',
            off: 'is switched off',
            open: 'is opened',
            close: 'is closed',
            opened: 'is opened',
            closed: 'is closed',
            motion: 'detects motion',
        },
        phrase: (dir: TriggerDirection, name: string): string =>
            ({
                on: `${name} was switched on`,
                off: `${name} was switched off`,
                open: `${name} was opened`,
                close: `${name} was closed`,
                opened: `${name} was opened`,
                closed: `${name} was closed`,
                motion: `motion at ${name}`,
            })[dir],
        dark: ' and it is dark',
        darkReason: ' Only when it is dark – not during the day.',
        extend: (title: string) => `Extend an automation: ${title}`,
        automatedReason: (trigger: string, past: string, by?: string) =>
            ` ${trigger} is mostly ${past || 'switched'} by an automation${by ? ` (${by})` : ''} – the easiest way is to add the follow-up there.`,
        observation: (
            confidence: number,
            minConfidence: number,
            coverage: number,
            minCoverage: number,
            follow: string,
        ) =>
            ` Not a suggestion yet: ${
                confidence < minConfidence
                    ? `it needs ${minConfidence} % of the cases (now ${confidence} %)`
                    : `it needs to explain ${minCoverage} % of all actions on ${follow} (now ${coverage} %)`
            }.`,
        still: { on: 'still off', off: 'still on', open: 'still closed', close: 'still open' },
        delay: (seconds: number) => (seconds < 60 ? 'right' : `about ${Math.round(seconds / 60)} min`),
        title: (follow: string, verb: string, trigger: string, when: string) =>
            `${verb[0].toUpperCase()}${verb.slice(1)} ${follow} when ${trigger} ${when}`,
        reason: (
            follow: string,
            cases: number,
            of: number,
            days: number,
            delay: string,
            phrase: string,
            past: string,
            still: string,
            savings: number,
        ) =>
            `${follow} was ${past} by hand ${delay} after ${phrase} in ${cases} of ${of} cases (on ${days} days) while it was ${still}. Saves about ${savings} actions per week.`,
    },
};

function nameOf(state: ObservedState): string {
    return state.room && !state.name.includes(state.room) ? `${state.name} (${state.room})` : state.name;
}

/**
 * @param actions all actions after the cleanup
 * @param sensorEvents sensor changes (doors and windows can be triggers)
 * @param lookup observed state by ID
 * @param observedDates complete days with recorded data
 * @param options thresholds and language
 */
export function findFollowUps(
    actions: Action[],
    sensorEvents: RecordedEvent[],
    lookup: (id: string) => ObservedState | undefined,
    observedDates: string[],
    options: FollowUpOptions,
): Suggestion[] {
    const t = options.lang === 'de' ? TEXTS.de : TEXTS.en;
    const window = options.windowSeconds * 1000;
    const observed = new Set(observedDates);
    const sensorControlled = sensorControlledDevices(actions, lookup);
    const sunCache = new Map<string, { sunrise?: number; sunset?: number }>();
    const isDark = (at: number): boolean => {
        if (!options.location) {
            return false;
        }
        const date = localDate(at);
        let sun = sunCache.get(date);
        if (!sun) {
            sun = sunTimes(at, options.location.latitude, options.location.longitude);
            sunCache.set(date, sun);
        }
        return sun.sunrise !== undefined && sun.sunset !== undefined && (at < sun.sunrise || at > sun.sunset);
    };

    const occurrences: Occurrence[] = [];
    for (const action of actions) {
        const state = lookup(action.events[0].id);
        const dir = state && direction(state.category, action.events[0].v);
        if (!state || !dir || IGNORED_REASONS.has(action.reason) || !observed.has(localDate(action.start))) {
            continue;
        }
        occurrences.push({
            t: action.start,
            device: state.device,
            dir,
            state,
            manual: action.verdict === 'manual' && !sensorControlled.has(state.device),
            sensor: false,
            automated: action.verdict === 'automated',
            by: action.reason === 'script' ? action.events[0].s || undefined : undefined,
        });
    }
    for (const e of sensorEvents) {
        const state = lookup(e.id);
        if (!state || !observed.has(localDate(e.t))) {
            continue;
        }
        if (state.category === 'door' || state.category === 'window') {
            occurrences.push({
                t: e.t,
                device: state.device,
                dir: e.v ? 'opened' : 'closed',
                state,
                manual: false,
                sensor: true,
                automated: false,
            });
        } else if (state.category === 'motion' && e.v === true) {
            // Motion as trigger: someone walks into the hall and then switches the living room light
            occurrences.push({
                t: e.t,
                device: state.device,
                dir: 'motion',
                state,
                manual: false,
                sensor: true,
                automated: false,
            });
        }
    }
    occurrences.sort((a, b) => a.t - b.t);

    // State of every device over time, to know whether a follow-up was possible
    const timeline = new Map<string, { t: number; on: boolean }[]>();
    for (const o of occurrences.filter(x => !x.sensor)) {
        const list = timeline.get(o.device) ?? [];
        list.push({ t: o.t, on: isOn(o.dir) });
        timeline.set(o.device, list);
    }
    const stateAt = (device: string, at: number): boolean | undefined => {
        // Binary search for the last change before the moment
        const list = timeline.get(device) ?? [];
        let lo = 0;
        let hi = list.length - 1;
        let found: boolean | undefined;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (list[mid].t < at) {
                found = list[mid].on;
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }
        return found;
    };

    const key = (o: { device: string; dir: TriggerDirection }): string => `${o.device}|${o.dir}`;
    const follows = occurrences.filter(o => o.manual);
    const byKey = new Map<string, Occurrence[]>();
    const followsByKey = new Map<string, Occurrence[]>();
    for (const o of occurrences) {
        const list = byKey.get(key(o));
        if (list) {
            list.push(o);
        } else {
            byKey.set(key(o), [o]);
        }
    }
    for (const f of follows) {
        const list = followsByKey.get(key(f));
        if (list) {
            list.push(f);
        } else {
            followsByKey.set(key(f), [f]);
        }
    }
    const followCount = new Map([...followsByKey].map(([k, list]) => [k, list.length]));
    // Candidate pairs: trigger before a manual follow-up within the window, on another device
    const pairs = new Map<string, { trigger: Occurrence; follow: Occurrence }>();
    // Both lists are in time order: a moving start index keeps this linear
    let first = 0;
    for (const f of follows) {
        while (first < occurrences.length && f.t - occurrences[first].t > window) {
            first++;
        }
        for (let i = first; i < occurrences.length && occurrences[i].t < f.t; i++) {
            const o = occurrences[i];
            if (o.device !== f.device) {
                pairs.set(`${key(o)}>${key(f)}`, { trigger: o, follow: f });
            }
        }
    }

    const span = Math.max(1, observedDates.length) * 24 * 60 * 60 * 1000;
    const best = new Map<string, Suggestion & { score: number }>();
    for (const { trigger, follow } of pairs.values()) {
        const triggers = byKey.get(key(trigger)) ?? [];
        const candidates = followsByKey.get(key(follow)) ?? [];
        const wanted = !isOn(follow.dir);
        const evaluate = (include: (t: number) => boolean): Evaluation => {
            let possible = 0;
            const delays: number[] = [];
            const days = new Set<string>();
            const automated: Occurrence[] = [];
            const used = new Set<Occurrence>();
            let episodeEnd = -Infinity;
            for (const tr of triggers) {
                // A motion sensor reports again and again while someone is there: one episode, one case
                const sameEpisode = tr.t <= episodeEnd;
                episodeEnd = tr.t + window;
                if (sameEpisode || !include(tr.t) || stateAt(follow.device, tr.t) !== wanted) {
                    continue;
                }
                possible++;
                if (tr.automated) {
                    automated.push(tr);
                }
                // Every follow-up counts only once
                const hit = candidates.find(f => f.t > tr.t && f.t - tr.t <= window && !used.has(f));
                if (hit) {
                    used.add(hit);
                    delays.push((hit.t - tr.t) / 1000);
                    days.add(localDate(hit.t));
                }
            }
            return { possible, delays, days, automated };
        };
        const strict = { minConfidence: options.minConfidence, minCoverage: options.minCoverage };
        const passes = (r: Evaluation, level: { minConfidence: number; minCoverage: number }): boolean => {
            const confidence = r.possible ? r.delays.length / r.possible : 0;
            const coverage = r.delays.length / (followCount.get(key(follow)) ?? 1);
            // Coincidence check: how likely is Y within the window after any moment?
            const baseline = Math.min(1, ((followCount.get(key(follow)) ?? 0) * window) / span);
            return (
                r.delays.length >= options.minCases &&
                r.days.size >= options.minDays &&
                confidence >= level.minConfidence &&
                coverage >= level.minCoverage &&
                confidence >= 3 * baseline
            );
        };
        const levels = options.observe ? [strict, options.observe] : [strict];
        let result: Evaluation | undefined;
        let dark = false;
        let observation = false;
        const all = evaluate(() => true);
        // Switching on a light: does it only happen in the dark? Then that is the condition.
        let inDark: Evaluation | undefined;
        if (isOn(follow.dir) && follow.state.category !== 'blind' && options.location) {
            const inLight = evaluate(x => !isDark(x));
            const lightConfidence = inLight.possible ? inLight.delays.length / inLight.possible : 0;
            if (inLight.possible >= 2 && lightConfidence <= 0.3) {
                inDark = evaluate(isDark);
            }
        }
        for (const [index, level] of levels.entries()) {
            if (inDark && passes(inDark, level)) {
                result = inDark;
                dark = true;
            } else if (passes(all, level)) {
                result = all;
            }
            if (result) {
                observation = index > 0;
                break;
            }
        }
        if (!result) {
            continue;
        }
        const { possible, delays, days } = result;
        const cases = delays.length;
        const confidence = possible ? cases / possible : 0;
        const coverage = cases / (followCount.get(key(follow)) ?? 1);
        const delay = median(delays);
        const savingsPerWeek = Math.round((cases / observedDates.length) * 7 * 10) / 10;
        const followName = nameOf(follow.state);
        const triggerName = nameOf(trigger.state);
        const dir = follow.dir as Direction;
        // The trigger is mostly switched by an automation: the follow-up belongs into that automation
        const automated = result.automated.length / possible >= AUTOMATED_TRIGGER;
        const by = automated ? mostCommon(result.automated.map(o => o.by).filter((b): b is string => !!b)) : undefined;
        const title = t.title(followName, t.verb[dir], triggerName, t.trigger[trigger.dir]) + (dark ? t.dark : '');
        const suggestion: Suggestion & { score: number } = {
            id: createHash('sha256')
                .update(`follow|${key(trigger)}|${key(follow)}${dark ? '|dark' : ''}`)
                .digest('hex')
                .slice(0, 12),
            kind: 'follow',
            device: follow.device,
            stateId: follow.state.id,
            name: followName,
            room: follow.state.room,
            category: follow.state.category,
            direction: dir,
            value: isOn(dir),
            trigger: {
                device: trigger.device,
                stateId: trigger.state.id,
                name: triggerName,
                direction: trigger.dir,
                sensor: trigger.sensor,
                ...(automated ? { automated: true } : {}),
                ...(by ? { by } : {}),
            },
            delaySeconds: Math.round(delay),
            ...(dark ? { condition: 'dark' as const } : {}),
            support: { days: cases, of: possible },
            savingsPerWeek,
            ...(observation ? { observation: true } : {}),
            title: automated ? t.extend(title) : title,
            reason:
                t.reason(
                    followName,
                    cases,
                    possible,
                    days.size,
                    t.delay(delay),
                    t.phrase(trigger.dir, triggerName),
                    t.past[dir],
                    t.still[dir],
                    savingsPerWeek,
                ) +
                (dark ? t.darkReason : '') +
                (automated ? t.automatedReason(triggerName, t.past[trigger.dir as Direction] ?? '', by) : '') +
                (observation
                    ? t.observation(
                          Math.round(confidence * 100),
                          Math.round(options.minConfidence * 100),
                          Math.round(coverage * 100),
                          Math.round(options.minCoverage * 100),
                          followName,
                      )
                    : ''),
            score: confidence * coverage,
        };
        // One trigger per follow-up: the one that explains it best; a suggestion before an observation
        const current = best.get(key(follow));
        const rank = (x: Suggestion & { score: number }): number => (x.observation ? 0 : 10) + x.score;
        if (!current || rank(suggestion) > rank(current)) {
            best.set(key(follow), suggestion);
        }
    }
    return [...best.values()].map(({ score: _score, ...s }) => s).sort((a, b) => b.savingsPerWeek - a.savingsPerWeek);
}
