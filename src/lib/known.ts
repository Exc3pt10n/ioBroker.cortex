/**
 * Every state Cortex has observed, kept beyond its lifetime.
 *
 * Object IDs change: some adapters build them from device names (renaming a lamp in its app renames its states),
 * adapters are reinstalled, users rename objects. The event log still holds the old IDs. Without knowing what they
 * were, old button presses would look like switched devices and old motion sensors would no longer explain the
 * lights they switched. So the role of every state is remembered as long as the log may contain it.
 * Names and rooms are not kept – suggestions are only made for states that exist now.
 */
import type { ObservedState } from './relevance';

export type StateMeta = Omit<ObservedState, 'name' | 'room'>;

export interface KnownState extends StateMeta {
    /** Last time the state was observed (ms) */
    seen: number;
}

export type KnownStates = Record<string, KnownState>;

/**
 * Parses the contents of `states.json`. Returns undefined for anything that is not a complete, well-formed
 * known-states file, so the caller can fall back to the backup instead of starting with an empty history.
 */
export function parseKnown(text: string | undefined): KnownStates | undefined {
    if (text === undefined) {
        return undefined;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return undefined;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return undefined;
    }
    for (const state of Object.values(parsed)) {
        if (!state || typeof state !== 'object' || typeof (state as KnownState).id !== 'string') {
            return undefined;
        }
    }
    return parsed as KnownStates;
}

/**
 * Adds the observed states (their current role wins) and forgets states not observed for longer than the log is kept.
 *
 * @param known states known so far
 * @param observed states observed now
 * @param now current time (ms)
 * @param keepMs how long a state that is no longer observed is remembered
 */
export function mergeKnown(
    known: KnownStates,
    observed: Iterable<ObservedState>,
    now: number,
    keepMs: number,
): KnownStates {
    const result: KnownStates = {};
    for (const [id, state] of Object.entries(known)) {
        if (now - state.seen <= keepMs) {
            result[id] = state;
        }
    }
    for (const s of observed) {
        result[s.id] = {
            id: s.id,
            kind: s.kind,
            category: s.category,
            role: s.role,
            instance: s.instance,
            device: s.device,
            ...(s.heating ? { heating: true } : {}),
            seen: now,
        };
    }
    return result;
}
