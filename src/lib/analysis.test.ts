import { strict as assert } from 'node:assert';
import type { Origin, RecordedEvent } from './classify';
import { analyse, describeManual, stateInfo } from './analysis';
import type { ObservedState } from './relevance';

const DAY = 24 * 60 * 60 * 1000;
const T0 = new Date(2026, 11, 1, 0, 0, 0).getTime();
const at = (day: number, h: number, m: number): number => T0 + day * DAY + (h * 60 + m) * 60_000;

const observed: ObservedState[] = [
    {
        id: 'hue.0.lamp.on',
        kind: 'action',
        category: 'light',
        role: 'switch.light',
        instance: 'hue.0',
        name: 'Floor lamp',
        room: 'Living room',
        device: 'hue.0.lamp',
    },
    {
        id: 'hm.0.valve.STATE',
        kind: 'action',
        category: 'switch',
        role: 'switch',
        instance: 'hm.0',
        name: 'Floor heating',
        device: 'hm.0.valve',
        heating: true,
    },
];
const lookup = (id: string): ObservedState | undefined => observed.find(s => s.id === id);

function e(t: number, id: string, v: ioBroker.StateValue, o: Origin): RecordedEvent {
    return { t, id, v, o, s: '', b: t };
}

describe('analyse', () => {
    it('summarises the cleaned actions per day and averages over complete days only', () => {
        const events: RecordedEvent[] = [];
        for (let day = 0; day < 4; day++) {
            // Two manual actions a day and a heating valve switching on a cycle
            events.push(e(at(day, 7, 10 + day * 20), 'hue.0.lamp.on', true, 'device'));
            events.push(e(at(day, 22, day * 15), 'hue.0.lamp.on', false, 'ui'));
            for (let i = 0; i < 6; i++) {
                events.push(e(at(day, 1 + i * 3, 0), 'hm.0.valve.STATE', i % 2 === 0, 'device'));
            }
        }
        const result = analyse(events, stateInfo(observed), lookup, at(3, 23, 0));
        assert.deepEqual(
            result.days.map(d => [d.manual, d.automated]),
            [
                [2, 6],
                [2, 6],
                [2, 6],
                [2, 6],
            ],
        );
        assert.deepEqual(result.days[0].reasons, { device: 1, heating: 6, command: 1 });
        // Day 0 (first day) and day 3 (today) are not complete
        assert.equal(result.manualPerDay, 2);
        assert.equal(result.manualShare, 25);
        assert.deepEqual(result.learned.regulators, ['Floor heating']);
        assert.equal(result.recentManual.length, 8);
        assert.equal(describeManual(result.recentManual[0]), '22:45 Living room · Floor lamp → false (command)');
        assert.equal(
            describeManual({ ...result.recentManual[0], names: ['Floor lamp', 'All lights'], others: 1 }),
            '22:45 Living room · Floor lamp (+1) → false (command)',
        );
    });

    it('the first day of a later analysis window is complete – only the first day of the recording is not', () => {
        const events = [0, 1, 2, 3].map(day => e(at(day, 7, 0), 'hue.0.lamp.on', true, 'device'));
        const dates = (r: ReturnType<typeof analyse>): number => r.completeDates.length;
        // The recording started two days before the window: day 0 is complete, day 3 (today) is not
        const window = analyse(events, stateInfo(observed), lookup, at(3, 23, 0), '2026-11-29');
        assert.equal(dates(window), 3);
        // Without the start of the recording the first day counts as partial
        assert.equal(dates(analyse(events, stateInfo(observed), lookup, at(3, 23, 0))), 2);
    });

    it('handles no data', () => {
        const result = analyse([], new Map(), lookup);
        assert.deepEqual(result.days, []);
        assert.equal(result.manualPerDay, null);
        assert.equal(result.manualShare, null);
    });
});
