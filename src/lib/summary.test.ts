import { strict as assert } from 'node:assert';
import type { Action, StateInfo } from './cleanup';
import type { ContextSample } from './eventlog';
import { summarizeDay } from './summary';

const T0 = new Date(2026, 11, 1).getTime();
const at = (h: number, m: number, day = 0): number => T0 + day * 24 * 60 * 60 * 1000 + (h * 60 + m) * 60_000;
const states = new Map<string, StateInfo>([
    ['hue.0.lamp.on', { kind: 'action', instance: 'hue.0', device: 'hue.0.lamp', category: 'light' }],
]);

function action(t: number, v: boolean, verdict: Action['verdict'], reason: Action['reason']): Action {
    return {
        start: t,
        end: t,
        events: [{ t, id: 'hue.0.lamp.on', v, o: 'device', s: '', b: t }],
        ids: ['hue.0.lamp.on'],
        instances: ['hue.0'],
        origin: 'device',
        reason,
        verdict,
    };
}

describe('summarizeDay', () => {
    it('keeps the manual actions, counts the automated ones, outdoor values per hour and the modes', () => {
        const actions = [
            action(at(23, 50, -1), true, 'manual', 'button'),
            action(at(7, 0), true, 'manual', 'button'),
            action(at(7, 5), false, 'automated', 'external'),
            action(at(7, 6), false, 'automated', 'external'),
            action(at(18, 30), true, 'manual', 'command'),
        ];
        const context: ContextSample[] = [
            // Mode from the evening before: holds until it changes
            { t: at(22, 0, -1), k: 'mode.presence', id: 'presence', v: true },
            { t: at(6, 45), k: 'outdoor.temperature', id: 'weather.temp', v: 2.5 },
            { t: at(6, 45), k: 'room.temperature', id: 'bath.temp', v: 21 },
            { t: at(12, 0), k: 'outdoor.temperature', id: 'weather.temp', v: 6.5 },
        ];
        const day = summarizeDay('2026-12-01', actions, context, states);
        assert.equal(day.t, T0);
        assert.deepEqual(day.automated, { external: 2 });
        assert.deepEqual(
            day.manual.map(a => [a.t, a.v, a.r, a.dev, a.cat]),
            [
                [at(7, 0), true, 'button', 'hue.0.lamp', 'light'],
                [at(18, 30), true, 'command', 'hue.0.lamp', 'light'],
            ],
        );
        // Outdoor values hour by hour; modes with their value at midnight
        const hours = Array<number | null>(24).fill(null);
        hours[6] = 2.5;
        hours[12] = 6.5;
        assert.deepEqual(day.outdoor, { 'outdoor.temperature': hours });
        assert.deepEqual(day.modes, { start: { 'mode.presence': true }, changes: [] });
        // Range of the numeric values of the day; rooms only here
        assert.deepEqual(day.context, {
            'outdoor.temperature|weather.temp': { min: 2.5, max: 6.5, mean: 4.5, n: 2 },
            'room.temperature|bath.temp': { min: 21, max: 21, mean: 21, n: 1 },
        });
        assert.equal(day.partial, undefined);
        assert.equal(summarizeDay('2026-12-01', [], [], states, true).partial, true);
    });
});
