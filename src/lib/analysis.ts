/**
 * Analysis: runs the cleanup over the recorded days and prepares the results for the states – actions per day after
 * the cleanup, what Cortex has learned, and the most recent manual actions with their reason.
 */
import type { RecordedEvent } from './classify';
import { cleanup, type Action, type CleanupResult, type Reason, type StateInfo } from './cleanup';
import type { StateMeta } from './known';
import type { ObservedState } from './relevance';
import { dayKey } from './stats';

export interface DaySummary {
    date: string;
    manual: number;
    automated: number;
    unknown: number;
    /** Share of manual actions in percent (null without actions) */
    manualShare: number | null;
    reasons: Partial<Record<Reason, number>>;
}

export interface ManualAction {
    t: number;
    names: string[];
    /** Other devices changed by the same action (lamps of a scene, groups) */
    others: number;
    room?: string;
    value: ioBroker.StateValue;
    reason: Reason;
    detail?: string;
}

export interface AnalysisResult {
    /** Time of the analysis */
    created: number;
    /** Analysed days, oldest first */
    days: DaySummary[];
    /** Average manual actions per complete day (the current day is still running) */
    manualPerDay: number | null;
    manualShare: number | null;
    learned: {
        afterrun: { sensor: string; delaySec: number; count: number }[];
        warningGapSec?: number;
        regulators: string[];
        schedules: { name: string; value: string; time: string; days: number }[];
    };
    recentManual: ManualAction[];
    /** All actions after the cleanup (input for the suggestions, not written to a state) */
    actions: Action[];
    /** Complete days (YYYY-MM-DD): neither the first day of the recording nor today */
    completeDates: string[];
    /** Sensor changes (doors and windows can trigger follow-ups) */
    sensorEvents: RecordedEvent[];
}

const MAX_RECENT = 30;

/** What the cleanup needs from a known state (observed now or earlier, see known.ts) */
export function stateInfo(states: Iterable<StateMeta>): Map<string, StateInfo> {
    const result = new Map<string, StateInfo>();
    for (const s of states) {
        result.set(s.id, {
            kind: s.kind,
            instance: s.instance,
            device: s.device,
            heating: s.heating,
            category: s.category,
        });
    }
    return result;
}

function summarizeDay(date: string, actions: Action[]): DaySummary {
    const summary: DaySummary = { date, manual: 0, automated: 0, unknown: 0, manualShare: null, reasons: {} };
    for (const action of actions) {
        summary[action.verdict]++;
        summary.reasons[action.reason] = (summary.reasons[action.reason] ?? 0) + 1;
    }
    const decided = summary.manual + summary.automated;
    summary.manualShare = decided ? Math.round((summary.manual * 100) / decided) : null;
    return summary;
}

export function analyse(
    events: RecordedEvent[],
    states: Map<string, StateInfo>,
    lookup: (id: string) => ObservedState | undefined,
    now = Date.now(),
    firstDay?: string,
): AnalysisResult {
    // Events of states Cortex knows nothing about (any more) cannot be classified: a button would look like a device
    const result: CleanupResult = cleanup(
        events.filter(e => states.has(e.id)),
        states,
    );
    const byDay = new Map<string, Action[]>();
    for (const action of result.actions) {
        const date = dayKey(action.start);
        const list = byDay.get(date);
        if (list) {
            list.push(action);
        } else {
            byDay.set(date, [action]);
        }
    }
    const days = [...byDay.keys()].sort().map(date => summarizeDay(date, byDay.get(date)!));

    // Averages over complete days only: today is still running, and the first day of the recording usually started
    // in the middle (firstDay; without it the first day of the events). The first day of a later window is complete.
    const today = dayKey(now);
    const partial = firstDay ?? days[0]?.date;
    const complete = days.filter(d => d.date !== today && d.date !== partial);
    const lastWeek = complete.slice(-7);
    const manual = lastWeek.reduce((sum, d) => sum + d.manual, 0);
    const automated = lastWeek.reduce((sum, d) => sum + d.automated, 0);

    const name = (id: string): string => lookup(id)?.name ?? id;
    const recentManual = result.actions
        .filter(a => a.verdict === 'manual')
        .slice(-MAX_RECENT)
        .reverse()
        .map(a => ({
            t: a.start,
            names: [...new Set(a.ids.map(name))],
            others: new Set(a.ids.map(id => states.get(id)?.device ?? id)).size - 1,
            room: lookup(a.ids[0])?.room,
            value: a.events[0].v,
            reason: a.reason,
            detail: a.detail,
        }));

    return {
        created: now,
        days,
        manualPerDay: lastWeek.length ? Math.round(manual / lastWeek.length) : null,
        manualShare: manual + automated ? Math.round((manual * 100) / (manual + automated)) : null,
        learned: {
            afterrun: result.learned.afterrun.map(a => ({ ...a, sensor: name(a.sensor) })),
            warningGapSec: result.learned.warningGapSec,
            regulators: result.learned.regulators.map(name),
            schedules: result.learned.schedules.map(s => ({
                name: name(s.id),
                value: s.value,
                time: s.time,
                days: s.days,
            })),
        },
        recentManual,
        actions: result.actions,
        completeDates: complete.map(d => d.date),
        sensorEvents: events.filter(e => e.o === 'sensor'),
    };
}

/** "18:02 Living room · Floor lamp (+2) → true (button)" */
export function describeManual(action: ManualAction): string {
    const d = new Date(action.t);
    const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    // The first changed state names the action; channels of the same device are not repeated
    const names = action.others ? `${action.names[0]} (+${action.others})` : action.names[0];
    const where = action.room ? `${action.room} · ${names}` : names;
    return `${time} ${where} → ${String(action.value)} (${action.reason})`;
}
