import { strict as assert } from 'node:assert';
import { sunTimes } from './sun';

/** Minutes of the day in UTC */
const utcMinutes = (ms: number | undefined): number => {
    const d = new Date(ms!);
    return d.getUTCHours() * 60 + d.getUTCMinutes();
};

describe('sunTimes', () => {
    it('Berlin around the solstices (reference values ± 3 min)', () => {
        // 21.12.2026: sunrise 08:15 CET (07:15 UTC), sunset 15:54 CET (14:54 UTC)
        const winter = sunTimes(Date.UTC(2026, 11, 21, 11), 52.52, 13.405);
        assert.ok(Math.abs(utcMinutes(winter.sunrise) - (7 * 60 + 15)) <= 3, `sunrise ${utcMinutes(winter.sunrise)}`);
        assert.ok(Math.abs(utcMinutes(winter.sunset) - (14 * 60 + 54)) <= 3, `sunset ${utcMinutes(winter.sunset)}`);
        // 21.06.2026: sunrise 04:43 CEST (02:43 UTC), sunset 21:33 CEST (19:33 UTC)
        const summer = sunTimes(Date.UTC(2026, 5, 21, 11), 52.52, 13.405);
        assert.ok(Math.abs(utcMinutes(summer.sunrise) - (2 * 60 + 43)) <= 3, `sunrise ${utcMinutes(summer.sunrise)}`);
        assert.ok(Math.abs(utcMinutes(summer.sunset) - (19 * 60 + 33)) <= 3, `sunset ${utcMinutes(summer.sunset)}`);
    });

    it('polar night has no sunrise', () => {
        assert.deepEqual(sunTimes(Date.UTC(2026, 11, 21, 11), 78.22, 15.65), {});
    });
});
