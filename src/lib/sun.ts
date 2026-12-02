/**
 * Sunrise and sunset from date and location – standard astronomical formulas (precision of about a minute), so that
 * patterns can refer to the sun instead of the clock ("20 minutes after sunset"). No dependency, no network.
 */

const RAD = Math.PI / 180;
const DAY_MS = 24 * 60 * 60 * 1000;
const J1970 = 2440588;
const J2000 = 2451545;
/** Sun below the horizon at sunrise/sunset, including refraction and the radius of the sun */
const SUNRISE_ALTITUDE = -0.833 * RAD;
const EARTH_OBLIQUITY = 23.4397 * RAD;

export interface SunTimes {
    /** Timestamps (ms); undefined in polar day or night */
    sunrise?: number;
    sunset?: number;
}

function toDays(ms: number): number {
    return ms / DAY_MS - 0.5 + J1970 - J2000;
}

function fromJulian(julian: number): number {
    return (julian + 0.5 - J1970) * DAY_MS;
}

/** Sunrise and sunset of the local day that contains the timestamp */
export function sunTimes(ms: number, latitude: number, longitude: number): SunTimes {
    const lw = -longitude * RAD;
    const phi = latitude * RAD;
    // Noon of the local day as reference
    const noon = new Date(ms);
    noon.setHours(12, 0, 0, 0);
    const days = toDays(noon.getTime());
    const cycle = Math.round(days - 0.0009 - lw / (2 * Math.PI));
    const approxTransit = 0.0009 + lw / (2 * Math.PI) + cycle;
    const meanAnomaly = RAD * (357.5291 + 0.98560028 * approxTransit);
    const center =
        RAD * (1.9148 * Math.sin(meanAnomaly) + 0.02 * Math.sin(2 * meanAnomaly) + 0.0003 * Math.sin(3 * meanAnomaly));
    const eclipticLongitude = meanAnomaly + center + RAD * 102.9372 + Math.PI;
    const declination = Math.asin(Math.sin(eclipticLongitude) * Math.sin(EARTH_OBLIQUITY));
    const transit = J2000 + approxTransit + 0.0053 * Math.sin(meanAnomaly) - 0.0069 * Math.sin(2 * eclipticLongitude);
    const cosHourAngle =
        (Math.sin(SUNRISE_ALTITUDE) - Math.sin(phi) * Math.sin(declination)) / (Math.cos(phi) * Math.cos(declination));
    if (cosHourAngle < -1 || cosHourAngle > 1) {
        return {};
    }
    const hourAngle = Math.acos(cosHourAngle);
    const set = J2000 + 0.0009 + (hourAngle + lw) / (2 * Math.PI) + cycle;
    const sunset = set + 0.0053 * Math.sin(meanAnomaly) - 0.0069 * Math.sin(2 * eclipticLongitude);
    const sunrise = transit - (sunset - transit);
    return { sunrise: fromJulian(sunrise), sunset: fromJulian(sunset) };
}
