const path = require('node:path');
const { expect } = require('chai');
const { gunzipSync } = require('node:zlib');
const fs = require('node:fs');
const { tests } = require('@iobroker/testing');

const LIGHT = '0_userdata.0.cortexTest.light';
const TEMPERATURE = '0_userdata.0.cortexTest.outdoorTemperature';
const HOLIDAY = '0_userdata.0.cortexTest.holiday';

function sendTo(harness, command, message) {
    return new Promise(resolve => harness.sendTo('cortex.0', command, message, resolve));
}

function readFile(harness, id, name) {
    return new Promise((resolve, reject) =>
        harness.objects.readFile(id, name, (err, data) => (err ? reject(err) : resolve(data))),
    );
}

async function waitForState(harness, id, predicate, timeoutMs = 30000) {
    const until = Date.now() + timeoutMs;
    for (;;) {
        const state = await harness.states.getStateAsync(id);
        if (state && predicate(state.val)) {
            return state.val;
        }
        if (Date.now() > until) {
            throw new Error(`${id} not reached, last value: ${state && state.val}`);
        }
        await new Promise(r => setTimeout(r, 500));
    }
}

// Starts the adapter in a real js-controller test instance
tests.integration(path.join(__dirname, '..'), {
    controllerVersion: 'latest',
    defineAdditionalTests({ suite }) {
        suite('Recorder with real objects', getHarness => {
            it('observes a light, classifies a command and exports it anonymously', async function () {
                this.timeout(120000);
                const harness = getHarness();
                await harness.objects.setObjectAsync(LIGHT, {
                    type: 'state',
                    common: { name: 'Test light', role: 'switch.light', type: 'boolean', read: true, write: true },
                    native: {},
                });
                await harness.objects.setObjectAsync('enum.rooms.cortex_test', {
                    type: 'enum',
                    common: { name: 'Test room', members: [LIGHT] },
                    native: {},
                });
                await harness.objects.setObjectAsync(TEMPERATURE, {
                    type: 'state',
                    common: { name: 'Outdoor', role: 'value.temperature', type: 'number', read: true, write: false },
                    native: {},
                });
                await harness.states.setStateAsync(TEMPERATURE, { val: 27.5, ack: true });
                await harness.objects.setObjectAsync(HOLIDAY, {
                    type: 'state',
                    common: { name: 'Holiday', role: 'state', type: 'boolean', read: true, write: true },
                    native: {},
                });
                await harness.states.setStateAsync(HOLIDAY, { val: false, ack: true });
                await harness.changeAdapterConfig('cortex', {
                    native: {
                        contextValues: [{ id: TEMPERATURE, kind: 'temperature' }],
                        modeValues: [{ id: HOLIDAY, kind: 'holiday' }],
                        // The test habit is a time of day: switch the (otherwise disabled) time suggestions on
                        timeSuggestions: true,
                    },
                });
                // Recorded days with a habit: the test light is switched off by hand every evening at about 21:45
                const dataDir = path.join(harness.testDir, 'iobroker-data', 'cortex.0');
                fs.mkdirSync(dataDir, { recursive: true });
                // Start from an empty log: earlier local runs leave days behind that would dilute the habit
                for (const file of fs.readdirSync(dataDir)) {
                    if (file.endsWith('.jsonl') || file === 'feedback.json' || file === 'states.json') {
                        fs.rmSync(path.join(dataDir, file), { force: true });
                    }
                }
                for (let d = 7; d >= 1; d--) {
                    const day = new Date();
                    day.setDate(day.getDate() - d);
                    day.setHours(21, 40 + (d % 3) * 3, 0, 0);
                    const pad = n => String(n).padStart(2, '0');
                    const file = `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}.jsonl`;
                    const event = { t: day.getTime(), id: LIGHT, v: false, o: 'device', s: '0_userdata', b: day.getTime() };
                    fs.writeFileSync(path.join(dataDir, file), `${JSON.stringify(event)}\n`);
                }

                // As after a manual npm install of a newer package: an object of the instance is missing
                await harness.objects.delObjectAsync('cortex.0.info.contextSources');
                await harness.startAdapterAndWait();

                await waitForState(harness, 'cortex.0.info.status', v => v === 'recording');
                expect(await waitForState(harness, 'cortex.0.info.observedActions', v => v >= 1)).to.equal(1);
                const observed = JSON.parse((await harness.states.getStateAsync('cortex.0.info.observedStates')).val);
                expect(observed[0]).to.include({ id: LIGHT, room: 'Test room', kind: 'action', category: 'light' });
                expect(await harness.objects.getObjectAsync('cortex.0.info.contextSources')).to.have.property('type', 'state');
                const contextSources = JSON.parse((await harness.states.getStateAsync('cortex.0.info.contextSources')).val);
                expect(contextSources.find(c => c.id === HOLIDAY)).to.include({ kind: 'mode.holiday' });
                await harness.states.setStateAsync(HOLIDAY, { val: true, ack: true });

                // Command from a user interface, then the confirmation of the "device"
                await harness.states.setStateAsync(LIGHT, { val: true, ack: false, from: 'system.adapter.web.0' });
                await new Promise(r => setTimeout(r, 300));
                await harness.states.setStateAsync(LIGHT, { val: true, ack: true, from: 'system.adapter.web.0' });
                await new Promise(r => setTimeout(r, 1000));

                const response = await sendTo(harness, 'export', {});
                expect(response.error).to.equal(undefined);
                const name = response.result.split('cortex.0/')[1];
                const { file } = await readFile(harness, 'cortex.0', name).then(data =>
                    Buffer.isBuffer(data) ? { file: data } : data,
                );
                const lines = gunzipSync(file).toString('utf8').trim().split('\n').map(l => JSON.parse(l));
                const [header, ...events] = lines;
                expect(header.states.filter(s => s.role === 'switch.light')).to.have.length(1);
                expect(JSON.stringify(lines)).not.to.contain('cortexTest');
                // Analysis on request: the command from the user interface is a manual action
                const analysis = await sendTo(harness, 'analyse', {});
                expect(analysis.error).to.equal(undefined);
                expect(analysis.result).to.match(/^Analysed \d+ events/);
                const recent = JSON.parse((await harness.states.getStateAsync('cortex.0.analysis.recentManual')).val);
                expect(recent[0]).to.include({ reason: 'command', room: 'Test room' });
                expect(recent[0].names).to.deep.equal(['Test light']);
                expect((await harness.states.getStateAsync('cortex.0.analysis.lastRun')).val).to.be.a('number');
                // The habit becomes a suggestion …
                await waitForState(harness, 'cortex.0.suggestions.count', v => v === 1);
                expect((await harness.states.getStateAsync('cortex.0.suggestions.1.title')).val).to.match(
                    /^Switch off Test light .*every day at 21:4\d$/,
                );
                expect((await harness.states.getStateAsync('cortex.0.suggestions.1.reason')).val).to.match(/ of \d+ days/);
                // … and disappears when it is rejected with a reason button of its slot
                await harness.states.setStateAsync('cortex.0.suggestions.1.never', { val: true, ack: false });
                await waitForState(harness, 'cortex.0.suggestions.count', v => v === 0);
                expect((await harness.states.getStateAsync('cortex.0.suggestions.1.title')).val).to.equal('');
                const feedback = JSON.parse(fs.readFileSync(path.join(dataDir, 'feedback.json'), 'utf8'));
                // Observations are written (here none: the test pattern is a time of day)
                expect((await harness.states.getStateAsync('cortex.0.suggestions.observationsJson')).val).to.equal('[]');
                expect((await harness.states.getStateAsync('cortex.0.suggestions.observationsHtml')).val).to.equal('');
                // Observed states are remembered (without names), so renamed objects keep the meaning of their events
                const known = JSON.parse(fs.readFileSync(path.join(dataDir, 'states.json'), 'utf8'));
                expect(known[LIGHT]).to.include({ category: 'light' });
                expect(known[LIGHT]).to.not.have.property('name');
                expect(Object.values(feedback)[0]).to.include({ status: 'rejected', reason: 'never', rejections: 1 });
                // The device is listed as never suggested; "Suggest again" brings the suggestion back
                await waitForState(harness, 'cortex.0.suggestions.excluded.1.name', v => typeof v === 'string' && v !== '');
                await harness.states.setStateAsync('cortex.0.suggestions.excluded.1.allow', { val: true, ack: false });
                await waitForState(harness, 'cortex.0.suggestions.count', v => v === 1);
                expect((await harness.states.getStateAsync('cortex.0.suggestions.excluded.1.name')).val).to.equal('');

                // Long-term data: every complete recorded day is condensed
                const condensed = fs.readdirSync(dataDir).filter(f => f.endsWith('.summary.jsonl'));
                expect(condensed.length).to.be.at.least(6);
                const day = JSON.parse(fs.readFileSync(path.join(dataDir, condensed[1]), 'utf8'));
                expect(day.manual.length).to.equal(1);
                expect(day.manual[0]).to.include({ id: LIGHT, v: false });

                // Names of the raw statistics are updated for existing installations
                const raw = await harness.objects.getObjectAsync('cortex.0.stats.manualActions');
                expect(raw.common.name.en).to.contain('(raw)');

                // Presence and modes are never exported
                expect(JSON.stringify(lines)).not.to.contain('mode.');
                // The test instance keeps its data directory between local runs: check the latest event
                const recorded = events.filter(e => e.type !== 'context');
                expect(recorded.length).to.be.greaterThan(0);
                expect(recorded.at(-1)).to.include({ o: 'ui', s: 'web', v: true });
                // Context value sampled at the start
                expect(events.filter(e => e.type === 'context').at(-1)).to.include({ k: 'outdoor.temperature', v: 27.5 });
            });
        });
    },
});
