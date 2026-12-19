/**
 * Applies the cleanup to an anonymous export (development tool, not shipped).
 *
 *   TZ=Europe/Berlin npx tsx scripts/analyze-export.ts cortex-export-2026-11-28.jsonl.gz [--list]
 *
 * Times of day matter for schedules: run it in the time zone of the installation.
 */
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import type { RecordedEvent } from '../src/lib/classify';
import { cleanup, summarize, type StateInfo } from '../src/lib/cleanup';

interface Header {
    type: 'header';
    states: {
        key: string;
        instance: string;
        kind: 'action' | 'trigger';
        category: string;
        device?: string;
        heating?: boolean;
    }[];
}

const [file, ...flags] = process.argv.slice(2);
if (!file) {
    console.error('Usage: tsx scripts/analyze-export.ts <export.jsonl[.gz]> [--list]');
    process.exit(1);
}
const raw = readFileSync(file);
const text = file.endsWith('.gz') ? gunzipSync(raw).toString('utf8') : raw.toString('utf8');
const lines = text
    .trim()
    .split('\n')
    .map(l => JSON.parse(l) as Record<string, unknown>);
const header = lines[0] as unknown as Header;
const states = new Map<string, StateInfo>();
const category = new Map<string, string>();
for (const s of header.states) {
    states.set(s.key, {
        kind: s.kind,
        instance: s.instance,
        device: s.device ?? s.key,
        heating: s.heating,
        category: s.category,
    });
    category.set(s.key, s.category);
}
// In the export the anonymous key takes the place of the ID. Like the adapter, only events of known states count
const all = lines.slice(1).filter(l => l.type !== 'context');
const events = all
    .filter(l => states.has(l.key as string))
    .map(l => ({ ...(l as unknown as RecordedEvent), id: l.key as string }));
if (events.length < all.length) {
    console.log(`Left out: ${all.length - events.length} events of states not in the header (renamed or removed)`);
}

const result = cleanup(events, states);
const time = (t: number): string => new Date(t).toLocaleString('de-DE');
console.log(`Events: ${events.length}, ${time(events[0].t)} – ${time(events[events.length - 1].t)}`);
console.log('Actions:', JSON.stringify(summarize(result.actions)));
console.log('Learned:', JSON.stringify({ ...result.learned, regulators: result.learned.regulators.length }, null, 1));
// Senders Cortex could not assign (neither device, script nor user interface): candidates for the default lists
const unknown = new Map<string, number>();
for (const e of events.filter(ev => ev.o === 'other')) {
    unknown.set(e.s, (unknown.get(e.s) ?? 0) + 1);
}
console.log('Unknown senders:', unknown.size ? JSON.stringify(Object.fromEntries(unknown)) : 'none');
if (flags.includes('--list')) {
    for (const a of result.actions.filter(a => a.verdict !== 'automated')) {
        const what = [...new Set(a.events.map(e => `${category.get(e.id) ?? '?'}=${String(e.v)}`))]
            .slice(0, 4)
            .join(' ');
        console.log(`${time(a.start)}  ${a.reason.padEnd(8)} ${a.instances.join('+').padEnd(28)} ${what}`);
    }
}
