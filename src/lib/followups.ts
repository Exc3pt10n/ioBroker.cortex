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
import { direction, localDate, median, sensorControlledDevices, type Direction, type Suggestion } from './suggestions';

export interface FollowUpOptions {
    /** Longest delay between X and Y */
    windowSeconds: number;
    /** Minimum number of cases with the follow-up, on at least minDays different days */
    minCases: number;
    minDays: number;
    /** Share of the possible cases with the follow-up */
    minConfidence: number;
    /** Share of all manual Y that followed X – X must be the main reason for Y */
    minCoverage: number;
    lang: string;
}

export const DEFAULT_FOLLOW_UP_OPTIONS: Omit<FollowUpOptions, 'lang'> = {
    windowSeconds: 10 * 60,
    minCases: 4,
    minDays: 3,
    minConfidence: 0.6,
    minCoverage: 0.4,
};

type TriggerDirection = Direction | 'opened' | 'closed';

interface Occurrence {
    t: number;
    device: string;
    dir: TriggerDirection;
    state: ObservedState;
    manual: boolean;
    sensor: boolean;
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
        },
        triggerPast: {
            on: 'dem Einschalten',
            off: 'dem Ausschalten',
            open: 'dem Öffnen',
            close: 'dem Schließen',
            opened: 'dem Öffnen',
            closed: 'dem Schließen',
        },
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
            triggerPast: string,
            trigger: string,
            past: string,
            still: string,
            savings: number,
        ) =>
            `${follow} wurde in ${cases} von ${of} Fällen (an ${days} Tagen) ${delay} nach ${triggerPast} von ${trigger} von Hand ${past}, wenn es ${still} war. Spart etwa ${savings} Handgriffe pro Woche.`,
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
        },
        triggerPast: {
            on: 'was switched on',
            off: 'was switched off',
            open: 'was opened',
            close: 'was closed',
            opened: 'was opened',
            closed: 'was closed',
        },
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
            triggerPast: string,
            trigger: string,
            past: string,
            still: string,
            savings: number,
        ) =>
            `${follow} was ${past} by hand ${delay} after ${trigger} ${triggerPast} in ${cases} of ${of} cases (on ${days} days) while it was ${still}. Saves about ${savings} actions per week.`,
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
        });
    }
    for (const e of sensorEvents) {
        const state = lookup(e.id);
        if (state && (state.category === 'door' || state.category === 'window') && observed.has(localDate(e.t))) {
            occurrences.push({
                t: e.t,
                device: state.device,
                dir: e.v ? 'opened' : 'closed',
                state,
                manual: false,
                sensor: true,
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
        let possible = 0;
        const delays: number[] = [];
        const days = new Set<string>();
        for (const tr of triggers) {
            if (stateAt(follow.device, tr.t) !== wanted) {
                continue;
            }
            possible++;
            const hit = candidates.find(f => f.t > tr.t && f.t - tr.t <= window);
            if (hit) {
                delays.push((hit.t - tr.t) / 1000);
                days.add(localDate(hit.t));
            }
        }
        const cases = delays.length;
        const confidence = possible ? cases / possible : 0;
        const coverage = cases / (followCount.get(key(follow)) ?? 1);
        // Coincidence check: how likely is Y within the window after any moment?
        const baseline = Math.min(1, ((followCount.get(key(follow)) ?? 0) * window) / span);
        if (
            cases < options.minCases ||
            days.size < options.minDays ||
            confidence < options.minConfidence ||
            coverage < options.minCoverage ||
            confidence < 3 * baseline
        ) {
            continue;
        }
        const delay = median(delays);
        const savingsPerWeek = Math.round((cases / observedDates.length) * 7 * 10) / 10;
        const followName = nameOf(follow.state);
        const triggerName = nameOf(trigger.state);
        const dir = follow.dir as Direction;
        const suggestion: Suggestion & { score: number } = {
            id: createHash('sha256')
                .update(`follow|${key(trigger)}|${key(follow)}`)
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
            },
            delaySeconds: Math.round(delay),
            support: { days: cases, of: possible },
            savingsPerWeek,
            title: t.title(followName, t.verb[dir], triggerName, t.trigger[trigger.dir]),
            reason: t.reason(
                followName,
                cases,
                possible,
                days.size,
                t.delay(delay),
                t.triggerPast[trigger.dir],
                triggerName,
                t.past[dir],
                t.still[dir],
                savingsPerWeek,
            ),
            score: confidence * coverage,
        };
        // One trigger per follow-up: the one that explains it best
        const current = best.get(key(follow));
        if (!current || suggestion.score > current.score) {
            best.set(key(follow), suggestion);
        }
    }
    return [...best.values()].map(({ score: _score, ...s }) => s).sort((a, b) => b.savingsPerWeek - a.savingsPerWeek);
}
