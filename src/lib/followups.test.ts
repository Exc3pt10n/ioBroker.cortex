import { strict as assert } from 'node:assert';
import type { Action } from './cleanup';
import type { RecordedEvent } from './classify';
import { DEFAULT_FOLLOW_UP_OPTIONS, findFollowUps, type FollowUpOptions } from './followups';
import type { ObservedState } from './relevance';

const DAY = 24 * 60 * 60 * 1000;
const MONDAY = new Date(2026, 10, 2).getTime();
const at = (day: number, h: number, m: number, s = 0): number => MONDAY + day * DAY + ((h * 60 + m) * 60 + s) * 1000;
const dates = (n: number): string[] =>
    Array.from({ length: n }, (_, i) => {
        const d = new Date(MONDAY + i * DAY);
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    });

function light(id: string, name: string, room?: string): ObservedState {
    return {
        id: `hue.0.${id}.on`,
        kind: 'action',
        category: 'light',
        role: 'switch.light',
        instance: 'hue.0',
        name,
        room,
        device: `hue.0.${id}`,
    };
}
const hall = light('hall', 'Hall light');
const bath = light('bath', 'Bathroom light');
const terrace = light('terrace', 'Terrace light');
const door: ObservedState = {
    id: 'hm.0.door.STATE',
    kind: 'trigger',
    category: 'door',
    role: 'sensor.door',
    instance: 'hm.0',
    name: 'Terrace door',
    device: 'hm.0.door',
};
const hallMotion: ObservedState = {
    id: 'hue.0.sensors.hall.motion',
    kind: 'trigger',
    category: 'motion',
    role: 'sensor.motion',
    instance: 'hue.0',
    name: 'Hall motion',
    device: 'hue.0.sensors.hall',
};
const living = light('living', 'Living room light');
const all = [hall, bath, terrace, door, hallMotion, living];
const lookup = (id: string): ObservedState | undefined => all.find(s => s.id === id);

function act(t: number, state: ObservedState, v: boolean, verdict: Action['verdict'] = 'manual'): Action {
    return {
        start: t,
        end: t,
        events: [{ t, id: state.id, v, o: 'device', s: '', b: t }],
        ids: [state.id],
        instances: [state.instance],
        origin: 'device',
        reason: verdict === 'manual' ? 'button' : 'external',
        verdict,
    };
}

const options: FollowUpOptions = { ...DEFAULT_FOLLOW_UP_OPTIONS, lang: 'en' };

describe('findFollowUps', () => {
    it('bathroom light goes off after the hall light – counted only on evenings it was still on', () => {
        const actions: Action[] = [];
        for (let d = 0; d < 10; d++) {
            // Hall light on in the evening, off at bed time
            actions.push(act(at(d, 19, 0), hall, true), act(at(d, 22, 30), hall, false));
            if (d % 5 !== 4) {
                // On 8 evenings the bathroom light is still on and switched off 1–2 min after the hall light
                actions.push(act(at(d, 21, 0), bath, true), act(at(d, 22, 31, d * 7), bath, false));
            }
        }
        const [s, ...rest] = findFollowUps(actions, [], lookup, dates(10), options);
        assert.equal(rest.length, 0);
        assert.equal(s.kind, 'follow');
        assert.equal(s.title, 'Switch off Bathroom light when Hall light is switched off');
        // The two evenings with the bathroom light already off do not count against the pattern
        assert.deepEqual(s.support, { days: 8, of: 8 });
        assert.match(s.reason, /in 8 of 8 cases \(on 8 days\) while it was still on/);
        assert.equal(s.trigger?.name, 'Hall light');
    });

    it('a door as trigger: terrace light after opening the terrace door', () => {
        const actions: Action[] = [];
        const sensors: RecordedEvent[] = [];
        for (let d = 0; d < 6; d++) {
            sensors.push({ t: at(d, 20, 0), id: door.id, v: true, o: 'sensor', s: '', b: 0 });
            actions.push(act(at(d, 20, 0, 40), terrace, true), act(at(d, 22, 0), terrace, false));
            sensors.push({ t: at(d, 22, 1), id: door.id, v: false, o: 'sensor', s: '', b: 0 });
        }
        const result = findFollowUps(actions, sensors, lookup, dates(6), options);
        const on = result.find(s => s.direction === 'on')!;
        assert.equal(on.title, 'Switch on Terrace light when Terrace door is opened');
        assert.equal(on.delaySeconds, 40);
        assert.match(on.reason, /right after Terrace door was opened/);
    });

    it('no suggestion for coincidences, too few cases, or lamps a motion sensor controls', () => {
        // The bathroom light is switched off often during the day – right after the hall light only by chance
        const busy: Action[] = [];
        for (let d = 0; d < 6; d++) {
            busy.push(act(at(d, 12, 0), hall, false));
            for (let h = 6; h < 23; h++) {
                busy.push(act(at(d, h, 1), bath, true), act(at(d, h, 2), bath, false));
            }
        }
        assert.deepEqual(findFollowUps(busy, [], lookup, dates(6), options), []);

        const few = [0, 1].flatMap(d => [
            act(at(d, 21, 0), bath, true),
            act(at(d, 22, 30), hall, false),
            act(at(d, 22, 31), bath, false),
        ]);
        assert.deepEqual(findFollowUps(few, [], lookup, dates(2), options), []);

        const motion: Action[] = [];
        for (let d = 0; d < 8; d++) {
            for (const h of [7, 12, 18]) {
                motion.push(act(at(d, h, 0), bath, true, 'automated'));
            }
            motion.push(act(at(d, 22, 30), hall, false), act(at(d, 22, 31), bath, false));
        }
        assert.deepEqual(findFollowUps(motion, [], lookup, dates(8), options), []);
    });

    it('motion as trigger, only when it is dark', () => {
        // Berlin in November: dark before about 7:40 and after about 16:15
        const location = { latitude: 52.52, longitude: 13.405 };
        const actions: Action[] = [];
        const sensors: RecordedEvent[] = [];
        for (let d = 0; d < 8; d++) {
            // Coming home in the dark: motion in the hall, living room light on 20 s later
            sensors.push({ t: at(d, 18, 0), id: hallMotion.id, v: true, o: 'sensor', s: '', b: 0 });
            actions.push(act(at(d, 18, 0, 20), living, true), act(at(d, 23, 0), living, false));
            // During the day: motion in the hall, the light stays off
            sensors.push({ t: at(d, 13, 0), id: hallMotion.id, v: true, o: 'sensor', s: '', b: 0 });
        }
        const [s] = findFollowUps(actions, sensors, lookup, dates(8), { ...options, location });
        assert.equal(s.condition, 'dark');
        assert.equal(s.title, 'Switch on Living room light when Hall motion detects motion and it is dark');
        assert.match(s.reason, /right after motion at Hall motion in 7 of 7 cases .* Only when it is dark/);
        // Without the location the daytime cases count against it: no suggestion, only an observation
        const [without, ...more] = findFollowUps(actions, sensors, lookup, dates(8), options);
        assert.equal(more.length, 0);
        assert.equal(without.observation, true);
        assert.match(without.reason, /Not a suggestion yet: it needs 60 % of the cases \(now 50 %\)\.$/);
    });

    it('a lamp used morning and evening: the evening habit after another light is still a follow-up', () => {
        const actions: Action[] = [];
        for (let d = 0; d < 8; d++) {
            // Mornings and at noon by hand without a trigger …
            actions.push(act(at(d, 6, 45), living, true), act(at(d, 7, 20), living, false));
            actions.push(act(at(d, 12, 0), living, true), act(at(d, 12, 40), living, false));
            actions.push(act(at(d, 6, 0), bath, true), act(at(d, 6, 30), bath, false));
            // … evenings shortly after the hall light, on 6 of 8 days
            actions.push(act(at(d, 18, 0), hall, true), act(at(d, 23, 0), hall, false));
            if (d % 4 !== 3) {
                actions.push(act(at(d, 18, 3), living, true), act(at(d, 22, 0), living, false));
            }
        }
        const on = findFollowUps(actions, [], lookup, dates(8), options).find(s =>
            s.title.startsWith('Switch on Living'),
        );
        assert.equal(on?.trigger?.name, 'Hall light');
        // 6 of 22 switch-ons of the lamp follow the hall light – mornings and noon are habits of their own
        assert.deepEqual(on?.support, { days: 6, of: 8 });
    });

    it('observations: a candidate below the thresholds is marked and says what is missing', () => {
        const actions: Action[] = [];
        for (let d = 0; d < 10; d++) {
            actions.push(act(at(d, 22, 0), hall, false));
            // Bathroom light still on every evening, switched off after the hall light on 5 of 10 evenings
            actions.push(act(at(d, 21, 0), bath, true), act(d % 2 ? at(d, 23, 30) : at(d, 22, 2), bath, false));
        }
        const [s, ...rest] = findFollowUps(actions, [], lookup, dates(10), options);
        assert.equal(rest.length, 0);
        assert.equal(s.observation, true);
        assert.deepEqual(s.support, { days: 5, of: 10 });
        assert.match(s.reason, /now 50 %/);
        // Without observations: nothing
        assert.deepEqual(findFollowUps(actions, [], lookup, dates(10), { ...options, observe: undefined }), []);
    });

    it('a trigger switched by a script: extend that automation', () => {
        const actions: Action[] = [];
        for (let d = 0; d < 6; d++) {
            const shelf = act(at(d, 17, 0), hall, true, 'automated');
            shelf.reason = 'script';
            shelf.events[0].s = 'javascript';
            actions.push(shelf, act(at(d, 23, 0), hall, false));
            actions.push(act(at(d, 17, 4), living, true), act(at(d, 22, 0), living, false));
        }
        const on = findFollowUps(actions, [], lookup, dates(6), options).find(x => x.direction === 'on')!;
        assert.equal(on.title, 'Extend an automation: Switch on Living room light when Hall light is switched on');
        assert.deepEqual(on.trigger && [on.trigger.automated, on.trigger.by], [true, 'javascript']);
        assert.match(on.reason, /Hall light is mostly switched on by an automation \(javascript\) – the easiest way/);
    });

    it('a motion sensor reporting again and again is one episode, a follow-up counts once', () => {
        const actions: Action[] = [];
        const sensors: RecordedEvent[] = [];
        for (let d = 0; d < 5; d++) {
            for (let k = 0; k < 20; k++) {
                sensors.push({ t: at(d, 21, 0, k * 10), id: hallMotion.id, v: true, o: 'sensor', s: '', b: 0 });
            }
            actions.push(act(at(d, 20, 0), living, true), act(at(d, 21, 4), living, false));
        }
        const [s] = findFollowUps(actions, sensors, lookup, dates(5), options);
        assert.deepEqual(s.support, { days: 5, of: 5 });
        assert.equal(s.savingsPerWeek, 7);
    });
});
