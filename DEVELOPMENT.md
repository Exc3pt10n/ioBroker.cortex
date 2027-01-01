# Development

Notes for contributors. User documentation: [README.md](README.md). Product concept (German): [docs/CONCEPT.md](docs/CONCEPT.md).

## Setup and checks

```bash
npm install
npm run build              # TypeScript → build/
npm test                   # unit and package tests
npm run test:integration   # adapter in a real js-controller test instance
npm run lint && npm run check
```

## Installing a test build without a release

```bash
npm run build && npm pack
# on the ioBroker host:
cd /opt/iobroker && npm install /path/to/iobroker.cortex-X.Y.Z.tgz
iobroker upload cortex      # admin pages and translations into the file storage
iobroker restart cortex.0
```

Objects of the instance (`instanceObjects`) are created by the adapter itself at start if they are missing.

## Checking the cleanup with an anonymous export

```bash
TZ=Europe/Berlin npx tsx scripts/analyze-export.ts cortex-export-YYYY-MM-DD.jsonl.gz --list
```

Prints the actions per verdict and reason, the learned parameters (afterrun delays, warning gap, regulators,
schedules) and, with `--list`, every action that remains manual. Use the time zone of the installation. Real exports
never go into the repository – tests use synthetic data with the same patterns.

## Architecture

```
ioBroker objects ──► relevance (roles, enum.rooms)  ──► subscriptions
ioBroker states  ──► classify (ack, from, ts, lc)   ──► eventlog (JSONL per day) ──► export (anonymous)
                                                    ├─► stats ──► cortex.0.stats.* (raw, today)
                                          nightly ─► cleanup / analysis ──► cortex.0.analysis.*
                                                                  ├─► followups / suggestions ──► cortex.0.suggestions.*
                                                                  └─► summary (long-term data)
```

## Project structure

```
src/
  main.ts           life cycle, subscriptions, timers, export command
  lib/relevance     which states are observed (pure function, tested)
  lib/classify      origin of a change: ui / device / external / script / button / other / sensor (tested)
  lib/context       context values, presence and modes: which states are recorded (tested)
  lib/known         remembers every observed state, so old events keep their meaning (tested)
  lib/eventlog      JSONL files per day in the instance data directory: events, context values, summaries (tested)
  lib/stats         daily statistics, derived from the log after a restart
  lib/export        anonymous export (hashed IDs, no names or rooms)
  lib/cleanup       actions from events, person or automation per action with a reason (tested)
  lib/analysis      nightly analysis: cleanup over the recorded days, results for cortex.0.analysis (tested)
  lib/summary       long-term data: one condensed line per day (tested)
  lib/suggestions   time patterns of manual actions, combination with follow-ups, feedback (tested)
  lib/followups     follow-ups: a manual action that regularly follows another change (tested)
  lib/sun           sunrise and sunset from date and location (tested)
scripts/
  analyze-export.ts applies the cleanup to an anonymous export (development tool)
admin/              jsonConfig of the instance settings and translations
docs/CONCEPT.md     product concept and roadmap
```
