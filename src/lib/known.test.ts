import { strict as assert } from 'node:assert';
import { analyse, stateInfo } from './analysis';
import type { RecordedEvent } from './classify';
import { mergeKnown, parseKnown } from './known';
import type { ObservedState } from './relevance';

const DAY = 24 * 60 * 60 * 1000;
const T0 = new Date(2026, 11, 1, 0, 0, 0).getTime();

const lamp: ObservedState = {
    id: 'hue.0.lamp.on',
    kind: 'action',
    category: 'light',
    role: 'switch.light',
    instance: 'hue.0',
    name: 'Floor lamp',
    room: 'Living room',
    device: 'hue.0.lamp',
};
const button = (id: string): ObservedState => ({
    id: `hue.0.${id}.button_event`,
    kind: 'trigger',
    category: 'button',
    role: 'button',
    instance: 'hue.0',
    name: 'Dimmer switch',
    device: `hue.0.${id}`,
});

describe('parseKnown', () => {
    it('accepts a well-formed file and rejects torn or foreign contents', () => {
        const known = mergeKnown({}, [lamp], T0, 60 * DAY);
        assert.deepEqual(parseKnown(JSON.stringify(known)), known);
        assert.equal(parseKnown(undefined), undefined);
        assert.equal(parseKnown('{"hue.0.lamp.on": {"id": "hue.0.lamp.on"'), undefined);
        assert.equal(parseKnown('[]'), undefined);
        assert.equal(parseKnown('"states"'), undefined);
        assert.equal(parseKnown('{"hue.0.lamp.on": {"role": "switch.light"}}'), undefined);
    });
});

describe('known states', () => {
    it('remembers states that are no longer observed, without names, and forgets them after the log is gone', () => {
        const first = mergeKnown({}, [lamp, button('Dimmer_switch')], T0, 60 * DAY);
        assert.equal(first[lamp.id].role, 'switch.light');
        assert.equal('name' in first[lamp.id] || 'room' in first[lamp.id], false);
        // The switch was renamed in its app: new ID, the old one is still known
        const renamed = mergeKnown(first, [lamp, button('Hall_switch')], T0 + DAY, 60 * DAY);
        assert.deepEqual(Object.keys(renamed).sort(), [
            'hue.0.Dimmer_switch.button_event',
            'hue.0.Hall_switch.button_event',
            'hue.0.lamp.on',
        ]);
        const later = mergeKnown(renamed, [lamp, button('Hall_switch')], T0 + 62 * DAY, 60 * DAY);
        assert.equal(later['hue.0.Dimmer_switch.button_event'], undefined);
    });

    it('a press of a renamed button still confirms the lamp; events of unknown states are left out', () => {
        const old = button('Dimmer_switch');
        const t = T0 + 19 * 60 * 60 * 1000;
        const events: RecordedEvent[] = [
            { t, id: old.id, v: 1002, o: 'button', s: '', b: t },
            { t: t + 800, id: lamp.id, v: true, o: 'device', s: '', b: t + 800 },
        ];
        const lookup = (id: string): ObservedState | undefined => (id === lamp.id ? lamp : undefined);
        const known = mergeKnown(mergeKnown({}, [lamp, old], T0, 60 * DAY), [lamp], T0 + DAY, 60 * DAY);
        const withKnown = analyse(events, stateInfo(Object.values(known)), lookup, T0 + 2 * DAY);
        assert.deepEqual(withKnown.days[0].reasons, { button: 1 });
        // Without knowing the old ID the press is no action of its own (it used to count as a manual action)
        const without = analyse(events, stateInfo([lamp]), lookup, T0 + 2 * DAY);
        assert.equal(without.days[0].manual, 1);
        assert.notEqual(without.days[0].reasons.button, 1);
    });
});
