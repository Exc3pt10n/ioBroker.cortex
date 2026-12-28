import { strict as assert } from 'node:assert';
import type { Origin, RecordedEvent } from './classify';
import { cleanup, summarize, type Action, type StateInfo } from './cleanup';

// Synthetic data with the patterns found in a real installation (no real data in the repository)
const DAY = 24 * 60 * 60 * 1000;
const T0 = new Date(2026, 10, 2, 0, 0, 0).getTime();
const at = (day: number, h: number, m: number, s = 0): number => T0 + day * DAY + ((h * 60 + m) * 60 + s) * 1000;

const states = new Map<string, StateInfo>([
    ['hue.0.hall.on', { kind: 'action', instance: 'hue.0', device: 'hue.0.hall' }],
    ['hue.0.hall.bri', { kind: 'action', instance: 'hue.0', device: 'hue.0.hall' }],
    ['hue.0.group.anyOn', { kind: 'action', instance: 'hue.0', device: 'hue.0.group' }],
    ['hue.0.sensor.motion', { kind: 'trigger', instance: 'hue.0', device: 'hue.0.sensor' }],
    ['hm.0.fal.2.STATE', { kind: 'action', instance: 'hm.0', device: 'hm.0.fal', heating: true }],
    ['hm.0.trv.STATE', { kind: 'action', instance: 'hm.0', device: 'hm.0.trv', heating: true }],
    ['hm.0.valve.STATE', { kind: 'action', instance: 'hm.0', device: 'hm.0.valve' }],
    ['hm.0.blind.LEVEL', { kind: 'action', instance: 'hm.0', device: 'hm.0.blind' }],
    ['ac.0.living.power', { kind: 'action', instance: 'ac.0', device: 'ac.0.living' }],
]);

let burst = 0;
function e(t: number, id: string, v: ioBroker.StateValue, o: Origin, s = ''): RecordedEvent {
    return { t, id, v, o, s, b: ++burst };
}

function find(actions: Action[], t: number): Action {
    const action = actions.find(a => a.start === t);
    assert.ok(action, `no action at ${new Date(t).toISOString()}`);
    return action;
}

/** Hue motion sensor with afterrun: on at motion, dim 140 s and off 170 s after the motion ended */
function motionCycle(start: number): RecordedEvent[] {
    return [
        e(start, 'hue.0.sensor.motion', true, 'sensor'),
        e(start + 400, 'hue.0.hall.on', true, 'external', 'hue'),
        e(start + 500, 'hue.0.group.anyOn', true, 'external', 'hue'),
        e(start + 20_000, 'hue.0.sensor.motion', false, 'sensor'),
        e(start + 160_000, 'hue.0.hall.bri', 50, 'device', 'hue'),
        e(start + 190_000, 'hue.0.hall.on', false, 'device', 'hue'),
        e(start + 190_300, 'hue.0.group.anyOn', false, 'device', 'hue'),
    ];
}

describe('cleanup', () => {
    it('learns the afterrun of a motion sensor and keeps a later switch press manual', () => {
        const events: RecordedEvent[] = [];
        for (let i = 0; i < 8; i++) {
            events.push(...motionCycle(at(0, 8 + i, 0)));
        }
        // A person switches the light on in the evening, long after the last motion
        events.push(e(at(0, 21, 30), 'hue.0.hall.on', true, 'device', 'hue'));
        const { actions, learned } = cleanup(events, states);

        assert.deepEqual(
            learned.afterrun.map(a => [a.sensor, a.delaySec]),
            [
                ['hue.0.sensor.motion', 140],
                ['hue.0.sensor.motion', 170],
            ],
        );
        assert.equal(find(actions, at(0, 8, 0) + 400).reason, 'external');
        assert.equal(find(actions, at(0, 8, 0) + 160_000).reason, 'afterrun');
        assert.equal(find(actions, at(0, 8, 0) + 190_000).reason, 'afterrun');
        // The group state changing with the lamp is part of the same action
        assert.deepEqual(find(actions, at(0, 8, 0) + 190_000).ids, ['hue.0.hall.on', 'hue.0.group.anyOn']);
        assert.equal(find(actions, at(0, 21, 30)).verdict, 'manual');
    });

    it('needs a pronounced peak: scattered delays are not learned', () => {
        const events: RecordedEvent[] = [];
        for (let i = 0; i < 8; i++) {
            const start = at(0, 8 + i, 0);
            events.push(e(start, 'hue.0.sensor.motion', false, 'sensor'));
            events.push(e(start + (30 + i * 37) * 1000, 'hue.0.hall.on', i % 2 === 0, 'device', 'hue'));
        }
        const { actions, learned } = cleanup(events, states);
        assert.deepEqual(learned.afterrun, []);
        assert.equal(summarize(actions).verdict.manual, 8);
    });

    it('outputs of a heating function and very frequent outputs without commands are automated', () => {
        const events: RecordedEvent[] = [];
        // Heating valve on a 15-minute cycle, and another output switching 48 times a day without any command
        for (let i = 0; i < 90; i++) {
            events.push(e(at(0, 0, 6, 51) + i * 15 * 60_000, 'hm.0.fal.2.STATE', i % 2 === 0, 'device', 'hm'));
            events.push(e(at(0, 0, 9, 0) + i * 15 * 60_000, 'hm.0.valve.STATE', i % 2 === 0, 'device', 'hm'));
        }
        // One script command does not hide the controller
        events.push(e(at(0, 12, 20), 'hm.0.valve.STATE', true, 'script', 'javascript'));
        const { actions, learned } = cleanup(events, states);
        assert.deepEqual(learned.regulators, ['hm.0.fal.2.STATE', 'hm.0.valve.STATE']);
        assert.equal(find(actions, at(0, 0, 6, 51)).reason, 'heating');
        assert.equal(find(actions, at(0, 0, 9)).reason, 'regulator');
        assert.equal(summarize(actions).verdict.manual, 0);
    });

    it('a command on a cycling heating output stays a manual action', () => {
        const events: RecordedEvent[] = [];
        // Valve cycling every 15 minutes all day
        for (let i = 0; i < 96; i++) {
            events.push(e(at(0, 0, 0) + i * 15 * 60_000, 'hm.0.fal.2.STATE', i % 2 === 0, 'device', 'hm'));
        }
        // Someone turns the heating down in the user interface
        events.push(e(at(0, 8, 5), 'hm.0.fal.2.STATE', false, 'ui', 'iot'));

        const { actions, learned } = cleanup(events, states);

        assert.deepEqual(learned.regulators, ['hm.0.fal.2.STATE']);
        assert.equal(find(actions, at(0, 8, 5)).reason, 'command');
        assert.equal(find(actions, at(0, 8, 5)).verdict, 'manual');
    });

    it('a heating state that changes a few times a month was switched by a person, not by a controller', () => {
        // Two changes within three weeks: no cycle, so not a regulator
        const events = [
            e(at(0, 7, 0), 'hm.0.trv.STATE', true, 'device', 'hm'),
            e(at(20, 7, 0), 'hm.0.trv.STATE', false, 'device', 'hm'),
        ];

        const { actions, learned } = cleanup(events, states);

        assert.deepEqual(learned.regulators, []);
        assert.equal(find(actions, at(0, 7, 0)).verdict, 'manual');
        assert.equal(find(actions, at(20, 7, 0)).verdict, 'manual');
    });

    it('a voice routine across several systems is one manual action', () => {
        // "Alexa, good night": blind via ioBroker (iot), light and air conditioner via the manufacturers' clouds
        const t = at(0, 23, 34, 39);
        const { actions } = cleanup(
            [
                e(t, 'hm.0.blind.LEVEL', 30, 'ui', 'iot'),
                e(t + 300, 'hue.0.hall.on', false, 'device', 'hue'),
                e(t + 2000, 'ac.0.living.power', false, 'device', 'toshiba-ac'),
                // Much later: a separate change
                e(t + 60_000, 'hue.0.hall.on', true, 'device', 'hue'),
            ],
            states,
        );
        assert.equal(actions.length, 2);
        assert.deepEqual(actions[0].instances, ['hm.0', 'hue.0', 'ac.0']);
        assert.equal(actions[0].reason, 'command');
        assert.equal(actions[1].reason, 'device');
    });

    it('a blind reporting the target position after 30 s of travel belongs to the command', () => {
        const blind: StateInfo = { kind: 'action', instance: 'hm.0', device: 'hm.0.drbl4' };
        const local = new Map([...states, ['hm.0.drbl4.2.LEVEL', blind], ['hm.0.drbl4.1.LEVEL', blind]]);
        const t = at(0, 17, 4);
        const { actions } = cleanup(
            [
                e(t, 'hm.0.drbl4.2.LEVEL', 0, 'script', 'shuttercontrol'),
                e(t + 1000, 'hm.0.drbl4.1.LEVEL', 95, 'script', 'shuttercontrol'),
                e(t + 28_000, 'hm.0.drbl4.1.LEVEL', 0, 'device', 'hm'),
                e(t + 28_300, 'hm.0.drbl4.2.LEVEL', 0, 'device', 'hm'),
                // Later a person moves the blind to another position at the wall switch
                e(t + 90_000, 'hm.0.drbl4.1.LEVEL', 40, 'device', 'hm'),
            ],
            local,
        );
        assert.equal(actions.length, 2);
        assert.equal(actions[0].reason, 'script');
        assert.equal(actions[0].events.length, 4);
        assert.equal(actions[1].reason, 'device');
    });

    it('the status channel reporting seconds later belongs to the same action', () => {
        const status: StateInfo = { kind: 'action', instance: 'hm.0', device: 'hm.0.drs4' };
        const local = new Map([...states, ['hm.0.drs4.10.STATE', status], ['hm.0.drs4.9.STATE', status]]);
        const t = at(0, 13, 31, 52);
        const { actions } = cleanup(
            [
                e(t, 'hm.0.drs4.10.STATE', true, 'device', 'hm'),
                e(t + 4000, 'hm.0.drs4.9.STATE', true, 'device', 'hm'),
                e(t + 42_000, 'hm.0.drs4.10.STATE', false, 'device', 'hm'),
                e(t + 45_000, 'hm.0.drs4.9.STATE', false, 'device', 'hm'),
            ],
            local,
        );
        assert.equal(actions.length, 2);
        assert.deepEqual(actions[0].ids, ['hm.0.drs4.10.STATE', 'hm.0.drs4.9.STATE']);
    });

    it('recognises a warning (dim, then off after a constant gap) and a fade', () => {
        const events: RecordedEvent[] = [];
        for (let i = 0; i < 10; i++) {
            const start = at(0, 6 + i, 15);
            events.push(e(start, 'hue.0.hall.bri', 50, 'device', 'hue'));
            // Real gaps scatter around the learned one
            events.push(e(start + 30_000 + (i % 3) * 600, 'hue.0.hall.on', false, 'device', 'hue'));
            events.push(e(start + 30_200 + (i % 3) * 600, 'hue.0.hall.bri', 0, 'device', 'hue'));
        }
        // Scene with a gradual transition at 22:00
        for (let i = 0; i < 8; i++) {
            events.push(e(at(0, 21, 59, 30) + i * 15_000, 'hue.0.hall.bri', 56 - i * 3, 'device', 'hue'));
        }
        const { actions, learned } = cleanup(events, states);
        assert.equal(learned.warningGapSec, 30);
        assert.equal(find(actions, at(0, 6, 15)).reason, 'warning');
        assert.equal(find(actions, at(0, 21, 59, 30) + 45_000).reason, 'fade');
        assert.equal(summarize(actions).verdict.manual, 0);
    });

    it('recognises a schedule on four days, but not a person who varies by minutes', () => {
        const events: RecordedEvent[] = [];
        for (let day = 0; day < 5; day++) {
            // Routine of a voice assistant at 6:00 via the manufacturer's cloud (± a few seconds)
            events.push(e(at(day, 6, 1, 9 + day * 7), 'ac.0.living.power', true, 'device', 'toshiba-ac'));
            // A person opening the blind after getting up – between 6:50 and 7:30
            events.push(e(at(day, 6, 50 + day * 10), 'hm.0.blind.LEVEL', 100, 'device', 'hm'));
        }
        const { actions, learned } = cleanup(events, states);
        assert.deepEqual(
            learned.schedules.map(s => [s.id, s.value, s.time]),
            [['ac.0.living.power', 'true', '06:01']],
        );
        assert.equal(find(actions, at(2, 6, 1, 23)).reason, 'schedule');
        assert.equal(find(actions, at(2, 7, 10)).verdict, 'manual');
    });

    it('one schedule entry per time of day when the times scatter by minutes, reported at their middle', () => {
        const events: RecordedEvent[] = [];
        for (let day = 0; day < 6; day++) {
            // 06:01:00 … 06:02:40 – one schedule, not one entry per starting point
            events.push(e(at(day, 6, 1, day * 20), 'ac.0.living.power', true, 'device', 'toshiba-ac'));
            // … and a second one in the evening
            events.push(e(at(day, 21, 59, day * 20), 'ac.0.living.power', false, 'device', 'toshiba-ac'));
        }
        const { actions, learned } = cleanup(events, states);

        assert.deepEqual(
            learned.schedules.map(s => [s.id, s.value, s.time, s.days]),
            [
                ['ac.0.living.power', 'true', '06:02', 6],
                ['ac.0.living.power', 'false', '22:00', 6],
            ],
        );
        assert.equal(
            actions.every(a => a.reason === 'schedule'),
            true,
        );
    });

    it('a person switching between 21:40 and 21:46 is no schedule, even though the times are three minutes apart', () => {
        const events: RecordedEvent[] = [];
        for (let day = 0; day < 7; day++) {
            events.push(e(at(day, 21, 40 + (day % 3) * 3), 'ac.0.living.power', false, 'device', 'toshiba-ac'));
        }
        const { actions, learned } = cleanup(events, states);

        assert.deepEqual(learned.schedules, []);
        assert.equal(
            actions.every(a => a.verdict === 'manual'),
            true,
        );
    });

    it('a button press right before a change proves a person, also on another instance', () => {
        const events: RecordedEvent[] = [];
        for (let i = 0; i < 8; i++) {
            events.push(...motionCycle(at(0, 8 + i, 0)));
        }
        // Press on a wall switch of one interface, light of another (program of a central unit)
        const t = at(0, 20, 0);
        events.push(e(t, 'hm.1.button.PRESS_SHORT', true, 'button', 'hm'));
        events.push(e(t + 1500, 'hm.0.valve.STATE', true, 'device', 'hm'));
        // Recorded as external by an older version: the press wins
        events.push(e(t + 60_000, 'hue.0.sensor.motion', true, 'sensor'));
        events.push(e(t + 60_200, 'hue.0.sensor.button1', 'short_release', 'button', 'hue'));
        events.push(e(t + 60_500, 'hue.0.hall.on', true, 'external', 'hue'));
        const { actions } = cleanup(events, states);
        assert.equal(find(actions, t + 1500).reason, 'button');
        assert.equal(find(actions, t + 60_500).reason, 'button');
        assert.equal(find(actions, t + 60_500).verdict, 'manual');
        // The presses themselves are no actions
        assert.equal(
            actions.some(a => a.ids.includes('hm.1.button.PRESS_SHORT')),
            false,
        );
    });

    it('a warning on one state and the switch-off on another state of the same device', () => {
        const events: RecordedEvent[] = [];
        for (let i = 0; i < 10; i++) {
            const start = at(0, 0, 9 + i * 13, 22);
            // Night light: dim to 2 % (brightness), off 30 s later (on/off only)
            events.push(e(start, 'hue.0.hall.bri', 2, 'device', 'hue'));
            events.push(e(start + 30_000, 'hue.0.hall.on', false, 'device', 'hue'));
        }
        const { actions, learned } = cleanup(events, states);
        assert.equal(learned.warningGapSec, 30);
        assert.equal(summarize(actions).verdict.manual, 0);
    });

    it('a bridge faster than the motion report: the sensor becomes active seconds after the change', () => {
        const t = at(0, 7, 43, 1);
        const { actions } = cleanup(
            [
                e(t, 'hue.0.hall.bri', 100, 'device', 'hue'),
                e(t + 3600, 'hue.0.sensor.motion', true, 'sensor'),
                // A person 10 s before the sensor sees anyone
                e(t + 60_000, 'hue.0.hall.bri', 40, 'device', 'hue'),
                e(t + 70_000, 'hue.0.sensor.motion', true, 'sensor'),
                // Switched off, then leaving the room past the sensor: a person, also if recorded as external
                e(t + 120_000, 'hue.0.hall.on', false, 'device', 'hue'),
                e(t + 122_000, 'hue.0.sensor.motion', true, 'sensor'),
                e(t + 180_000, 'hue.0.sensor.motion', true, 'sensor'),
                e(t + 181_000, 'hue.0.hall.on', false, 'external', 'hue'),
            ],
            states,
        );
        assert.deepEqual(
            actions.map(a => a.reason),
            ['external', 'device', 'device', 'device'],
        );
    });

    it('a blind moved at a wall switch is one action until its final position', () => {
        const blind: StateInfo = { kind: 'action', instance: 'hm.0', device: 'hm.0.drbl4', category: 'blind' };
        const local = new Map([...states, ['hm.0.drbl4.1.LEVEL', blind], ['hm.0.drbl4.2.LEVEL', blind]]);
        const t = at(0, 8, 57, 36);
        const { actions } = cleanup(
            [
                e(t, 'hm.1.button.PRESS_SHORT', true, 'button', 'hm'),
                e(t + 700, 'hm.0.drbl4.1.LEVEL', 2, 'device', 'hm'),
                e(t + 1400, 'hm.0.drbl4.1.LEVEL', 7, 'device', 'hm'),
                e(t + 20_500, 'hm.0.drbl4.1.LEVEL', 100, 'device', 'hm'),
                e(t + 30_000, 'hm.0.drbl4.2.LEVEL', 100, 'device', 'hm'),
            ],
            local,
        );
        assert.equal(actions.length, 1);
        assert.equal(actions[0].reason, 'button');
        assert.equal(actions[0].events.length, 4);
    });

    it('brightness of a lamp that is off is no action', () => {
        const lamp: StateInfo = { kind: 'action', instance: 'hue.1', device: 'hue.1.top', category: 'light' };
        const bri: StateInfo = { kind: 'action', instance: 'hue.1', device: 'hue.1.top', category: 'dimmer' };
        const local = new Map([...states, ['hue.1.top.on', lamp], ['hue.1.top.bri', bri]]);
        const t = at(0, 7, 52, 12);
        const { actions } = cleanup(
            [
                e(t, 'hue.1.top.on', false, 'device', 'hue'),
                e(t + 20_000, 'hue.1.top.bri', 50, 'device', 'hue'),
                // Switched on again later: a brightness change while on counts (later than a transition)
                e(t + 600_000, 'hue.1.top.on', true, 'device', 'hue'),
                e(t + 720_000, 'hue.1.top.bri', 80, 'device', 'hue'),
            ],
            local,
        );
        assert.deepEqual(
            actions.map(a => a.events[0].v),
            [false, true, 80],
        );
    });

    it('late brightness reports of a transition continue the action: of an automation, or of the person', () => {
        const bri = (id: string): StateInfo => ({
            kind: 'action',
            instance: 'hue.1',
            device: `hue.1.${id}`,
            category: 'dimmer',
        });
        const local = new Map([...states, ['hue.1.a.bri', bri('a')], ['hue.1.b.bri', bri('b')]]);
        const t = at(0, 21, 59, 0);
        // A scene of the bridge fades two lamps up; the polled bridge delivers steps 20 and 45 s later
        const fade = cleanup(
            [
                e(t, 'hue.1.a.bri', 50, 'script', 'javascript'),
                e(t + 500, 'hue.1.b.bri', 50, 'script', 'javascript'),
                e(t + 20_000, 'hue.1.a.bri', 62, 'device', 'hue'),
                e(t + 20_400, 'hue.1.b.bri', 62, 'device', 'hue'),
                e(t + 45_000, 'hue.1.a.bri', 74, 'device', 'hue'),
            ],
            local,
        );
        assert.deepEqual(
            fade.actions.map(a => [a.verdict, a.reason]),
            [
                ['automated', 'script'],
                ['automated', 'fade'],
                ['automated', 'fade'],
            ],
        );
        // A person dims by hand: the steps arriving later are the same action, not three
        const person = cleanup(
            [
                e(t, 'hue.1.a.bri', 30, 'device', 'hue'),
                e(t + 30_000, 'hue.1.a.bri', 20, 'device', 'hue'),
                e(t + 70_000, 'hue.1.a.bri', 10, 'device', 'hue'),
                // More than a minute after the last step: a new action
                e(t + 200_000, 'hue.1.a.bri', 60, 'device', 'hue'),
            ],
            local,
        );
        assert.deepEqual(
            person.actions.map(a => [a.verdict, a.events.length]),
            [
                ['manual', 3],
                ['manual', 1],
            ],
        );
    });

    it('commands are never reclassified', () => {
        const events: RecordedEvent[] = [];
        for (let day = 0; day < 5; day++) {
            events.push(e(at(day, 7, 0), 'hm.0.blind.LEVEL', 100, 'script', 'shuttercontrol'));
        }
        const { actions } = cleanup(events, states);
        assert.deepEqual(summarize(actions).reason, { script: 5 });
    });
});
