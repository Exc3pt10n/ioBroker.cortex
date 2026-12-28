import { strict as assert } from 'node:assert';
import type { Action } from './cleanup';
import type { ObservedState } from './relevance';
import { sunTimes } from './sun';
import {
    DEFAULT_SUGGESTION_OPTIONS,
    allowDevice,
    applyFeedback,
    excludedList,
    combine,
    feedbackSummary,
    findTimePatterns,
    select,
    type Suggestion,
    type SuggestionOptions,
} from './suggestions';

const DAY = 24 * 60 * 60 * 1000;
// Monday, 2 November 2026
const MONDAY = new Date(2026, 10, 2).getTime();
const at = (day: number, h: number, m: number): number => MONDAY + day * DAY + (h * 60 + m) * 60_000;
const date = (day: number): string => {
    const d = new Date(MONDAY + day * DAY);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const days = (n: number): string[] => Array.from({ length: n }, (_, i) => date(i));

const lamp: ObservedState = {
    id: 'hue.0.bedroom.on',
    kind: 'action',
    category: 'light',
    role: 'switch.light',
    instance: 'hue.0',
    name: 'Ceiling light',
    room: 'Bedroom',
    device: 'hue.0.bedroom',
};
const blind: ObservedState = {
    ...lamp,
    id: 'hm.0.blind.LEVEL',
    category: 'blind',
    role: 'level.blind',
    name: 'Blind',
    device: 'hm.0.blind',
};
const lookup = (id: string): ObservedState | undefined => [lamp, blind].find(s => s.id === id);

function action(
    t: number,
    state: ObservedState,
    v: ioBroker.StateValue,
    verdict: Action['verdict'] = 'manual',
): Action {
    return {
        start: t,
        end: t,
        events: [{ t, id: state.id, v, o: 'device', s: '', b: t }],
        ids: [state.id],
        instances: [state.instance],
        origin: 'device',
        reason: verdict === 'manual' ? 'device' : 'afterrun',
        verdict,
    };
}

const options: SuggestionOptions = { ...DEFAULT_SUGGESTION_OPTIONS, lang: 'en' };

describe('findTimePatterns', () => {
    it('finds a working-day habit and explains it', () => {
        const actions: Action[] = [];
        for (let d = 0; d < 14; d++) {
            if (d % 7 < 5 && d !== 3) {
                // Working days except one, between 6:40 and 6:52
                actions.push(action(at(d, 6, 40 + (d % 4) * 4), lamp, true));
            }
            if (d % 7 >= 5) {
                actions.push(action(at(d, 9, 30), lamp, true));
            }
        }
        const [s, weekend, ...rest] = findTimePatterns(actions, lookup, days(14), options);
        assert.equal(rest.length, 0);
        // At weekends later: a suggestion of its own
        assert.equal(weekend.days, 'weekend');
        assert.match(weekend.title, /at weekends at 09:30$/);
        assert.equal(s.days, 'workdays');
        assert.equal(s.reference, 'clock');
        assert.equal(s.direction, 'on');
        assert.deepEqual(s.support, { days: 9, of: 10 });
        assert.equal(s.savingsPerWeek, 4.5);
        assert.match(s.title, /^Switch on Ceiling light \(Bedroom\) on working days at 06:4\d$/);
        assert.match(s.reason, /on 9 of 10 working days between 06:40 and 06:52/);
    });

    it('one daily suggestion when working days and weekends look alike; German texts', () => {
        const actions = days(7).map((_, d) => action(at(d, 21, 40 + (d % 3) * 3), lamp, false));
        const [s] = findTimePatterns(actions, lookup, days(7), { ...options, lang: 'de' });
        assert.equal(s.days, 'daily');
        assert.match(s.title, /^Ceiling light \(Bedroom\) täglich um 21:4\d ausschalten$/);
        assert.match(s.reason, /an 7 von 7 Tagen/);
    });

    it('no suggestion for a person who varies by hours, for too few days, or for short use', () => {
        const scattered = days(10).map((_, d) => action(at(d, 6 + (d % 5) * 2, 0), lamp, true));
        assert.deepEqual(findTimePatterns(scattered, lookup, days(10), options), []);
        const few = [0, 1, 2].map(d => action(at(d, 7, 0), lamp, true));
        assert.deepEqual(findTimePatterns(few, lookup, days(3), options), []);
        // On at 18:00, off at 18:10 every day: walking through a room
        const short = days(7).flatMap((_, d) => [action(at(d, 18, 0), lamp, true), action(at(d, 18, 10), lamp, false)]);
        assert.deepEqual(findTimePatterns(short, lookup, days(7), options), []);
    });

    it('short use is recognised across references: on at sunrise, off again 15 minutes later by the clock', () => {
        const location = { latitude: 52.52, longitude: 13.405 };
        const start = new Date(2026, 8, 1).getTime();
        // Fixed clock time, 15 minutes after the sunrise of the first day
        const offMinute =
            Math.floor((sunTimes(start, location.latitude, location.longitude).sunrise! - start) / 60_000) + 15;
        const observed: string[] = [];
        const actions: Action[] = [];
        for (let d = 0; d < 14; d++) {
            const t = new Date(start + d * DAY);
            observed.push(
                `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`,
            );
            actions.push(action(sunTimes(t.getTime(), location.latitude, location.longitude).sunrise!, lamp, true));
            actions.push(action(new Date(2026, 8, 1 + d).getTime() + offMinute * 60_000, lamp, false));
        }
        assert.deepEqual(findTimePatterns(actions, lookup, observed, { ...options, location }), []);
    });

    it('nothing that an automation already does at that time', () => {
        const actions = days(7).flatMap((_, d) => [
            action(at(d, 7, 0), blind, 100),
            // shuttercontrol opens the blind on the same days
            action(at(d, 7, 5), blind, 100, 'automated'),
        ]);
        assert.deepEqual(findTimePatterns(actions, lookup, days(7), options), []);
    });

    it('nothing for a lamp that a motion sensor switches on: the bridge switches it off as well', () => {
        const actions = days(7).flatMap((_, d) => [
            // Switched on by the motion sensor several times a day …
            ...[7, 12, 19].map(h => ({ ...action(at(d, h, 0), lamp, true, 'automated'), reason: 'external' as const })),
            // … switched off by hand every evening before the bridge does it
            action(at(d, 21, 45), lamp, false),
        ]);
        assert.deepEqual(findTimePatterns(actions, lookup, days(7), options), []);
    });

    it('refers to sunset when the action follows the sun over weeks', () => {
        // Around the equinox the sunset moves by about 2 min a day; the lamp goes on 15 min after it
        const location = { latitude: 52.52, longitude: 13.405 };
        const start = new Date(2026, 8, 1).getTime();
        const observed: string[] = [];
        const actions: Action[] = [];
        for (let d = 0; d < 28; d++) {
            const t = new Date(start + d * DAY);
            observed.push(
                `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`,
            );
            const sunset = sunTimes(t.getTime(), location.latitude, location.longitude).sunset!;
            actions.push(action(sunset + 15 * 60_000, lamp, true));
        }
        const [s] = findTimePatterns(actions, lookup, observed, { ...options, location });
        assert.equal(s.reference, 'sunset');
        assert.equal(s.offsetMinutes, 15);
        assert.match(s.title, /15 min after sunset$/);
    });

    it('blinds: open and close, partial positions are no pattern', () => {
        const actions = days(7).flatMap((_, d) => [action(at(d, 7, 10), blind, 100), action(at(d, 12, 0), blind, 40)]);
        const result = findTimePatterns(actions, lookup, days(7), options);
        assert.deepEqual(
            result.map(s => s.direction),
            ['open'],
        );
    });
});

describe('select and feedback', () => {
    const suggestion = (id: string, daysWith: number, of = 10): Suggestion =>
        ({ id, support: { days: daysWith, of }, title: id, savingsPerWeek: 1 }) as Suggestion;

    it('accepted ones disappear, snoozed ones return after 7 days, at most 5 are shown', () => {
        const now = MONDAY;
        let feedback = applyFeedback({}, suggestion('a', 8), 'accept', now);
        feedback = applyFeedback(feedback, suggestion('b', 8), 'snooze', now);
        const all = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(id => suggestion(id, 8));
        assert.deepEqual(
            select(all, feedback, now + DAY).map(s => s.id),
            ['c', 'd', 'e', 'f', 'g'],
        );
        assert.deepEqual(
            select(all, feedback, now + 8 * DAY).map(s => s.id),
            ['b', 'c', 'd', 'e', 'f'],
        );
    });

    it('a rejected one only returns after 90 days with twice the days and a clearly higher share – never after the second rejection', () => {
        const now = MONDAY;
        const first = applyFeedback({}, suggestion('x', 4, 6), 'reject', now);
        assert.deepEqual(select([suggestion('x', 20, 24)], first, now + 30 * DAY), []);
        assert.deepEqual(select([suggestion('x', 5, 10)], first, now + 100 * DAY), []);
        assert.equal(select([suggestion('x', 20, 24)], first, now + 100 * DAY).length, 1);
        const second = applyFeedback(first, suggestion('x', 20, 24), 'reject', now + 100 * DAY);
        assert.deepEqual(select([suggestion('x', 60, 61)], second, now + 400 * DAY), []);
    });

    it('rejected with a reason: detected wrongly never returns, a device never suggested hides all of its suggestions', () => {
        const now = MONDAY;
        const on = { ...suggestion('on', 4, 6), kind: 'follow', device: 'lamp', direction: 'on' } as Suggestion;
        const off = { ...suggestion('off', 4, 6), kind: 'follow', device: 'lamp', direction: 'off' } as Suggestion;
        const other = { ...suggestion('other', 4, 6), kind: 'time', device: 'blind' } as Suggestion;

        const wrong = applyFeedback({}, on, 'reject', now, 'wrong');
        assert.equal(wrong.on.reason, 'wrong');
        // Even with far more evidence: the detection was wrong, not the amount of data
        assert.deepEqual(select([{ ...on, support: { days: 60, of: 61 } }], wrong, now + 400 * DAY), []);
        assert.deepEqual(
            select([off, other], wrong, now + DAY).map(s => s.id),
            ['off', 'other'],
        );

        const never = applyFeedback({}, on, 'reject', now, 'never');
        assert.deepEqual(
            select([on, off, other], never, now + 400 * DAY).map(s => s.id),
            ['other'],
        );

        // Without a reason (and in entries from before the reasons): correct, but not wanted
        const unwanted = applyFeedback({}, other, 'reject', now);
        assert.equal(unwanted.other.reason, 'unwanted');

        const all = applyFeedback(applyFeedback(wrong, other, 'accept', now), off, 'reject', now, 'never');
        assert.deepEqual(feedbackSummary(all), { follow: { wrong: 1, never: 1 }, time: { accepted: 1 } });
    });
});

describe('devices that are never suggested', () => {
    it('are listed with their name and can be suggested again; other feedback on them stays', () => {
        const now = MONDAY;
        const lamp = { id: 'a', kind: 'follow', device: 'lamp', direction: 'on', name: 'Floor lamp' } as Suggestion;
        const s = (x: Partial<Suggestion>): Suggestion => ({
            ...lamp,
            support: { days: 6, of: 8 },
            title: 'Switch on Floor lamp …',
            ...x,
        });
        let feedback = applyFeedback({}, s({}), 'reject', now, 'never');
        feedback = applyFeedback(feedback, s({ id: 'b', direction: 'off' }), 'reject', now, 'wrong');
        assert.deepEqual(excludedList(feedback), [{ device: 'lamp', name: 'Floor lamp', at: now }]);
        assert.deepEqual(select([s({}), s({ id: 'c', direction: 'off' })], feedback, now + DAY), []);

        const allowed = allowDevice(feedback, 'lamp');
        assert.deepEqual(excludedList(allowed), []);
        // The suggestion returns at once; the wrong one stays rejected
        assert.deepEqual(
            select([s({}), s({ id: 'b', direction: 'off' })], allowed, now + DAY).map(x => x.id),
            ['a'],
        );
    });
});

describe('feedback on follow-ups', () => {
    const follow = (id: string, trigger: string): Suggestion =>
        ({
            id,
            kind: 'follow',
            device: 'dressing',
            direction: 'off',
            trigger: { device: trigger },
            support: { days: 9, of: 12 },
            title: id,
            savingsPerWeek: 5,
        }) as Suggestion;

    it('applies to the action, whatever the trigger: lamps switched together take turns as the best trigger', () => {
        const now = MONDAY;
        const rejected = applyFeedback({}, follow('a', 'bedroom'), 'reject', now);
        assert.deepEqual(select([follow('b', 'bedroom-dimmer')], rejected, now + DAY), []);
        // The other direction and other devices are not affected
        const on = { ...follow('c', 'bedroom'), direction: 'on' } as Suggestion;
        assert.deepEqual(
            select([on], rejected, now + DAY).map(s => s.id),
            ['c'],
        );
        // A second rejection with another trigger is the second one: final
        const second = applyFeedback(rejected, follow('b', 'bedroom-dimmer'), 'reject', now + 100 * DAY);
        assert.equal(second.b.rejections, 2);
    });
});

describe('combine', () => {
    it('a follow-up replaces the time pattern of the same action', () => {
        const time = [
            { id: 't1', device: 'bath', direction: 'off', savingsPerWeek: 7, support: { days: 4, of: 4 } },
            { id: 't2', device: 'kitchen', direction: 'on', savingsPerWeek: 5, support: { days: 5, of: 7 } },
        ] as Suggestion[];
        const follow = [
            { id: 'f1', device: 'bath', direction: 'off', savingsPerWeek: 6, support: { days: 6, of: 7 } },
        ] as Suggestion[];
        assert.deepEqual(
            combine(time, follow).map(s => s.id),
            ['f1', 't2'],
        );
    });
});
