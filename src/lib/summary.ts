/**
 * Long-term data: one condensed line per day, kept for years (the raw log only for weeks).
 *
 * Seasons can only be compared over a year: when does the light go on in summer, when in winter, at which outdoor
 * temperature does someone close the blinds. A few KB per day are enough for that: every manual action with its time
 * and value, the automated actions counted per reason, the outdoor values hour by hour, the modes with their changes,
 * and the range of every context value. The outdoor values and modes of the moment of an action can be read from the
 * hourly values and the mode changes. Days are condensed from the raw log after the cleanup, so they carry its
 * verdicts.
 */
import type { Action, Reason, StateInfo } from './cleanup';
import type { ContextSample } from './eventlog';
import { dayKey } from './stats';

export interface SummaryAction {
    t: number;
    /** First state of the action */
    id: string;
    /** Device and category: the meaning stays readable when the ID changes later */
    dev?: string;
    cat?: string;
    v: ioBroker.StateValue;
    /** Reason of the verdict "manual" (device, button, command …) */
    r: Reason;
    /** Number of states changed by the action (a group switches several) */
    n: number;
}

export interface DayRecord {
    /** Start of the day (local midnight) */
    t: number;
    date: string;
    /** The first day of the recording started in the middle of the day */
    partial?: boolean;
    manual: SummaryAction[];
    /** Automated actions per reason */
    automated: Partial<Record<Reason, number>>;
    /** Outdoor values per kind, one per hour (the last sample of the hour, null without a sample) */
    outdoor: Record<string, (number | null)[]>;
    /** Modes: value at the start of the day and every change during the day */
    modes: { start: Record<string, ioBroker.StateValue>; changes: { t: number; k: string; v: ioBroker.StateValue }[] };
    /** Range of every numeric context value: "kind|id" → min, max, mean, samples */
    context: Record<string, { min: number; max: number; mean: number; n: number }>;
}

/**
 * Condenses one day.
 *
 * @param date local day "YYYY-MM-DD"
 * @param actions actions after the cleanup (any days; those of the day are used)
 * @param context context samples of the day and of the day before (for the modes at the start of the day)
 * @param states role of the states (device and category)
 * @param partial the day is not complete (first day of the recording)
 */
export function summarizeDay(
    date: string,
    actions: Action[],
    context: ContextSample[],
    states: Map<string, StateInfo>,
    partial = false,
): DayRecord {
    const [y, m, d] = date.split('-').map(Number);
    const start = new Date(y, m - 1, d).getTime();
    const manual: SummaryAction[] = [];
    const automated: Partial<Record<Reason, number>> = {};
    for (const action of actions.filter(a => dayKey(a.start) === date).sort((a, b) => a.start - b.start)) {
        if (action.verdict !== 'manual') {
            automated[action.reason] = (automated[action.reason] ?? 0) + 1;
            continue;
        }
        const first = action.events[0];
        const info = states.get(first.id);
        manual.push({
            t: action.start,
            id: first.id,
            ...(info ? { dev: info.device, cat: info.category } : {}),
            v: first.v,
            r: action.reason,
            n: action.ids.length,
        });
    }

    const outdoor: Record<string, (number | null)[]> = {};
    const modes: DayRecord['modes'] = { start: {}, changes: [] };
    const ranges = new Map<string, { min: number; max: number; sum: number; n: number }>();
    for (const sample of [...context].sort((a, b) => a.t - b.t)) {
        const today = dayKey(sample.t) === date;
        if (sample.k.startsWith('mode.')) {
            if (sample.t < start) {
                modes.start[sample.k] = sample.v;
            } else if (today) {
                modes.changes.push({ t: sample.t, k: sample.k, v: sample.v });
            }
            continue;
        }
        if (!today || typeof sample.v !== 'number') {
            continue;
        }
        if (sample.k.startsWith('outdoor.')) {
            const hours = (outdoor[sample.k] ??= Array<number | null>(24).fill(null));
            hours[new Date(sample.t).getHours()] = sample.v;
        }
        const key = `${sample.k}|${sample.id}`;
        const r = ranges.get(key) ?? { min: Infinity, max: -Infinity, sum: 0, n: 0 };
        r.min = Math.min(r.min, sample.v);
        r.max = Math.max(r.max, sample.v);
        r.sum += sample.v;
        r.n++;
        ranges.set(key, r);
    }
    const round = (x: number): number => Math.round(x * 10) / 10;
    return {
        t: start,
        date,
        ...(partial ? { partial: true } : {}),
        manual,
        automated,
        outdoor,
        modes,
        context: Object.fromEntries(
            [...ranges].map(([k, r]) => [
                k,
                { min: round(r.min), max: round(r.max), mean: round(r.sum / r.n), n: r.n },
            ]),
        ),
    };
}
