import * as utils from '@iobroker/adapter-core';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { Classifier, type ClassifierOptions } from './lib/classify';
import { findContextSources, type ContextSource } from './lib/context';
import { ContextLog, EventLog, SummaryLog, type ContextSample } from './lib/eventlog';
import { buildExport } from './lib/export';
import { mergeKnown, parseKnown, type KnownStates } from './lib/known';
import { findRelevant, parseList, type ObservedState, type RelevanceOptions } from './lib/relevance';
import { StatsCollector, dayKey, describe, manualShare } from './lib/stats';
import { analyse, describeManual, stateInfo } from './lib/analysis';
import type { Action } from './lib/cleanup';
import { summarizeDay, type DayRecord } from './lib/summary';
import { DEFAULT_FOLLOW_UP_OPTIONS, findFollowUps } from './lib/followups';
import {
    DEFAULT_SUGGESTION_OPTIONS,
    REJECT_REASONS,
    applyFeedback,
    combine,
    allowDevice,
    excludedDevices,
    excludedList,
    feedbackFor,
    feedbackSummary,
    findTimePatterns,
    select,
    type FeedbackAction,
    type FeedbackStore,
    type RejectReason,
    type Suggestion,
} from './lib/suggestions';

/** Slots for suggestions in the object tree (and in the instance settings) */
const SUGGESTION_SLOTS = 5;
const FEEDBACK_FILE = 'feedback.json';
/** Every state observed so far (see known.ts) */
const KNOWN_FILE = 'states.json';
const DAY_MS = 24 * 60 * 60 * 1000;
/** Long-term data: condensed days are kept about 3 years (seasons compared with the two years before) */
const SUMMARY_KEEP_DAYS = 3 * 366;

/** Write buffered events and update the statistics states */
const FLUSH_INTERVAL_MS = 60_000;
/** Look for new or removed devices */
const RESCAN_INTERVAL_MS = 60 * 60_000;
/** Nightly analysis: at this hour, once per day */
const ANALYSIS_HOUR = 3;
/** First analysis after a start: give the adapter time to settle */
const ANALYSIS_START_DELAY_MS = 2 * 60_000;
/** Sample the context values (outdoor temperature …) */
const CONTEXT_INTERVAL_MS = 15 * 60_000;

class Cortex extends utils.Adapter {
    private observed = new Map<string, ObservedState>();
    private known: KnownStates = {};
    private classifier?: Classifier;
    private log_?: EventLog;
    private context?: ContextLog;
    private summaries?: SummaryLog<DayRecord>;
    private lastContextSample = 0;
    private analysing = false;
    private location?: { latitude: number; longitude: number };
    private feedback: FeedbackStore = {};
    /** All suggestions of the last analysis and the ones shown in the slots */
    private candidates: Suggestion[] = [];
    private observations: Suggestion[] = [];
    private excluded: { device: string; name: string; at: number }[] = [];
    private shown: Suggestion[] = [];
    private completeDays = 0;
    private recordedDays = 0;
    private lastAnalysisDay = '';
    private analysisTimer?: ioBroker.Timeout;
    private contextSources: ContextSource[] = [];
    /** Presence and mode states, recorded on every change */
    private modes = new Map<string, ContextSource>();
    private subscribed = new Set<string>();
    private stats = new StatsCollector(dayKey(Date.now()));
    private flushTimer?: ioBroker.Interval;
    private rescanTimer?: ioBroker.Interval;
    private lang = 'en';
    private statsDirty = true;
    private readonly lookup = (id: string): ObservedState | undefined => this.observed.get(id);

    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({ ...options, name: 'cortex' });
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    private async onReady(): Promise<void> {
        this.lang = await this.systemLanguage();
        this.classifier = new Classifier(this.classifierOptions());
        this.log_ = new EventLog(utils.getAbsoluteInstanceDataDir(this));
        this.context = new ContextLog(utils.getAbsoluteInstanceDataDir(this));
        this.summaries = new SummaryLog(utils.getAbsoluteInstanceDataDir(this));

        // Meta object for the file storage of the instance (anonymous export)
        await this.setForeignObjectNotExistsAsync(this.namespace, {
            type: 'meta',
            common: { name: 'Cortex', type: 'meta.user' },
            native: {},
        });
        await this.ensureInstanceObjects();
        await this.loadFeedback();
        await this.loadKnown();
        await this.subscribeStatesAsync('suggestions.*');
        // Devices first: the restored statistics need their names
        await this.rescan();
        await this.restoreToday();
        await this.ensureRecordingSince();
        await this.log_.cleanup(this.retentionDays());
        await this.context.cleanup(this.retentionDays());
        await this.sampleContext();
        await this.setStateAsync('info.status', 'recording', true);
        // The status of the last run would be stale until the first analysis
        await this.setStateAsync(
            'suggestions.status',
            this.lang === 'de' ? 'Analyse startet in Kürze …' : 'Analysis starts shortly …',
            true,
        );
        await this.updateStatsStates();

        this.flushTimer = this.setInterval(() => void this.tick(), FLUSH_INTERVAL_MS);
        this.rescanTimer = this.setInterval(() => void this.rescan(), RESCAN_INTERVAL_MS);
        this.analysisTimer = this.setTimeout(() => void this.runAnalysis(), ANALYSIS_START_DELAY_MS);
    }

    /**
     * Creates missing objects of the instance. ioBroker creates them only when the instance is created or upgraded
     * through ioBroker – not when a newer package is installed with npm directly (testers, manual updates).
     */
    private async ensureInstanceObjects(): Promise<void> {
        try {
            const ioPackage = JSON.parse(await readFile(join(__dirname, '..', 'io-package.json'), 'utf8')) as {
                instanceObjects?: (ioBroker.SettableObject & { _id: string })[];
            };
            for (const { _id, ...obj } of ioPackage.instanceObjects ?? []) {
                if (await this.getObjectAsync(_id)) {
                    // Names, roles and units of a newer version; the value is kept
                    await this.extendObjectAsync(_id, { common: obj.common } as Partial<ioBroker.Object>);
                } else {
                    await this.setObjectNotExistsAsync(_id, obj);
                }
            }
        } catch (e) {
            this.log.warn(`Checking the objects of the instance failed: ${(e as Error).message}`);
        }
    }

    private classifierOptions(): ClassifierOptions {
        return {
            uiAdapters: parseList(this.config.uiAdapters),
            scriptAdapters: parseList(this.config.scriptAdapters),
            confirmWindowMs: clamp(this.config.confirmWindow, 1, 120, 10) * 1000,
            burstWindowMs: clamp(this.config.burstWindow, 0, 30, 2) * 1000,
            externalWindowMs: clamp(this.config.externalWindow, 0, 30, 3) * 1000,
        };
    }

    private retentionDays(): number {
        return clamp(this.config.retentionDays, 7, 365, 60);
    }

    private async systemLanguage(): Promise<string> {
        const config = await this.getForeignObjectAsync('system.config');
        const common = config?.common;
        const latitude = Number(common?.latitude);
        const longitude = Number(common?.longitude);
        if (common?.latitude !== undefined && Number.isFinite(latitude) && Number.isFinite(longitude)) {
            this.location = { latitude, longitude };
        }
        return common?.language || 'en';
    }

    private async loadKnown(): Promise<void> {
        const dir = utils.getAbsoluteInstanceDataDir(this);
        const main = parseKnown(await readFile(join(dir, KNOWN_FILE), 'utf8').catch(() => undefined));
        if (main) {
            this.known = main;
            return;
        }
        // A torn write must not wipe the history: fall back to the last good copy
        const backup = parseKnown(await readFile(join(dir, `${KNOWN_FILE}.bak`), 'utf8').catch(() => undefined));
        if (backup) {
            this.log.warn('states.json is unreadable – restored the known states from the backup');
            this.known = backup;
            return;
        }
        this.known = {};
    }

    /** Writes via a temporary file and rename, so a crash mid-write never leaves a half-written file behind */
    private async writeAtomic(path: string, text: string): Promise<void> {
        const tmp = `${path}.tmp`;
        await writeFile(tmp, text, 'utf8');
        await rename(tmp, path);
    }

    /** Remembers the observed states as long as the log may contain their events */
    private async saveKnown(): Promise<void> {
        const goneBefore = Object.keys(this.known).filter(id => !this.observed.has(id)).length;
        this.known = mergeKnown(this.known, this.observed.values(), Date.now(), this.retentionDays() * DAY_MS);
        const gone = Object.keys(this.known).length - this.observed.size;
        if (gone > goneBefore) {
            this.log.info(
                `${gone} states are no longer observed (renamed or removed) – their recorded events keep their meaning`,
            );
        }
        const dir = utils.getAbsoluteInstanceDataDir(this);
        await mkdir(dir, { recursive: true });
        const text = JSON.stringify(this.known);
        await this.writeAtomic(join(dir, KNOWN_FILE), text);
        await this.writeAtomic(join(dir, `${KNOWN_FILE}.bak`), text);
    }

    private async loadFeedback(): Promise<void> {
        try {
            this.feedback = JSON.parse(
                await readFile(join(utils.getAbsoluteInstanceDataDir(this), FEEDBACK_FILE), 'utf8'),
            ) as FeedbackStore;
        } catch {
            this.feedback = {};
        }
    }

    private async saveFeedback(): Promise<void> {
        const dir = utils.getAbsoluteInstanceDataDir(this);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, FEEDBACK_FILE), JSON.stringify(this.feedback, null, 1), 'utf8');
    }

    /** Suggestions from the actions of the last analysis; the user's feedback decides which are shown */
    private async updateSuggestions(completeDays: number): Promise<void> {
        this.shown = select(this.candidates, this.feedback, Date.now(), SUGGESTION_SLOTS);
        for (let slot = 1; slot <= SUGGESTION_SLOTS; slot++) {
            const s = this.shown[slot - 1];
            await this.setStateAsync(`suggestions.${slot}.title`, s?.title ?? '', true);
            await this.setStateAsync(`suggestions.${slot}.reason`, s?.reason ?? '', true);
            await this.setStateAsync(`suggestions.${slot}.savingsPerWeek`, s?.savingsPerWeek ?? null, true);
            await this.setStateAsync(`suggestions.${slot}.id`, s?.id ?? '', true);
        }
        await this.setStateAsync('suggestions.json', JSON.stringify(this.shown), true);
        // Observations: what Cortex is watching, below the thresholds of a suggestion – without feedback buttons
        const excluded = excludedDevices(this.feedback);
        const observations = this.observations
            .filter(o => !excluded.has(o.device) && !feedbackFor(o, this.feedback))
            .slice(0, SUGGESTION_SLOTS);
        await this.setStateAsync(
            'suggestions.observations',
            observations.map(o => `${o.title}\n${o.reason}`).join('\n\n'),
            true,
        );
        await this.setStateAsync('suggestions.observationsJson', JSON.stringify(observations), true);
        await this.setStateAsync(
            'suggestions.observationsHtml',
            observations.map(o => `<p><b>${escapeHtml(o.title)}</b><br>${escapeHtml(o.reason)}</p>`).join(''),
            true,
        );
        // Devices that are never suggested – each slot with a button to suggest it again
        this.excluded = excludedList(this.feedback).map(e => ({
            ...e,
            name: [...this.observed.values()].find(o => o.device === e.device)?.name ?? e.name,
        }));
        for (let slot = 1; slot <= SUGGESTION_SLOTS; slot++) {
            await this.setStateAsync(`suggestions.excluded.${slot}.name`, this.excluded[slot - 1]?.name ?? '', true);
        }
        await this.setStateAsync('suggestions.excludedJson', JSON.stringify(this.excluded), true);
        await this.setStateAsync('suggestions.count', this.shown.length, true);
        const accepted = Object.entries(this.feedback)
            .filter(([, f]) => f.status === 'accepted')
            .map(([id, f]) => ({ id, title: f.title, at: f.at }));
        await this.setStateAsync('suggestions.accepted', JSON.stringify(accepted), true);
        await this.setStateAsync('suggestions.status', this.suggestionStatus(completeDays), true);
    }

    private suggestionStatus(completeDays: number): string {
        const de = this.lang === 'de';
        if (this.shown.length) {
            return de
                ? `${this.shown.length} Vorschl${this.shown.length === 1 ? 'ag' : 'äge'} aus ${completeDays} Tagen`
                : `${this.shown.length} suggestion${this.shown.length === 1 ? '' : 's'} from ${completeDays} days`;
        }
        if (this.recordedDays < 14) {
            return de
                ? `Ich lerne seit ${this.recordedDays} Tagen. Erste Vorschläge ca. ab Tag 14.`
                : `Learning for ${this.recordedDays} days. First suggestions from about day 14.`;
        }
        return de ? 'Zurzeit kein neuer Vorschlag.' : 'No new suggestion at the moment.';
    }

    /**
     * Button of a slot or the feedback state: accept, reject (with a reason) or snooze a shown suggestion.
     * Slot buttons: accept, reject (= unwanted), wrong, never, snooze.
     */
    private async onSuggestionCommand(id: string, state: ioBroker.State): Promise<void> {
        const relative = id.slice(this.namespace.length + 1);
        let suggestion: Suggestion | undefined;
        let action: FeedbackAction | undefined;
        let reason: RejectReason = 'unwanted';
        const excludedSlot = /^suggestions\.excluded\.(\d)\.allow$/.exec(relative);
        if (excludedSlot && state.val) {
            await this.setStateAsync(relative, false, true);
            await this.allow(this.excluded[Number(excludedSlot[1]) - 1]?.device);
            return;
        }
        const slot = /^suggestions\.(\d)\.(accept|reject|wrong|never|snooze)$/.exec(relative);
        if (slot && state.val) {
            suggestion = this.shown[Number(slot[1]) - 1];
            const button = slot[2];
            if (button === 'wrong' || button === 'never') {
                action = 'reject';
                reason = button;
            } else {
                action = button as FeedbackAction;
            }
            await this.setStateAsync(relative, false, true);
        } else if (relative === 'suggestions.feedback' && typeof state.val === 'string') {
            try {
                const command = JSON.parse(state.val) as {
                    id?: string;
                    action?: string;
                    reason?: string;
                    device?: string;
                };
                if (command.action === 'allow') {
                    await this.setStateAsync(relative, state.val, true);
                    await this.allow(command.device);
                    return;
                }
                suggestion = this.shown.find(s => s.id === command.id);
                if (['accept', 'reject', 'snooze'].includes(command.action ?? '')) {
                    action = command.action as FeedbackAction;
                }
                if (command.reason !== undefined) {
                    if (REJECT_REASONS.includes(command.reason as RejectReason)) {
                        reason = command.reason as RejectReason;
                    } else {
                        this.log.warn(`Unknown reason "${command.reason}" – use ${REJECT_REASONS.join(', ')}`);
                        action = undefined;
                    }
                }
            } catch {
                this.log.warn(`Feedback is no valid JSON: ${state.val}`);
            }
            await this.setStateAsync(relative, state.val, true);
        }
        if (!suggestion || !action) {
            return;
        }
        this.feedback = applyFeedback(this.feedback, suggestion, action, Date.now(), reason);
        await this.saveFeedback();
        this.log.info(`Suggestion "${suggestion.title}": ${action}${action === 'reject' ? ` (${reason})` : ''}`);
        await this.updateSuggestions(this.completeDays);
    }

    /**
     * Condenses every complete recorded day that is not condensed yet (long-term data). Normally that is yesterday,
     * from the actions of the analysis; days outside the analysis window (first run, adapter stopped for a while) are
     * condensed from a cleanup of all recorded days – before the raw log is deleted.
     */
    private async writeSummaries(recorded: string[], window: string[], actions: Action[], now: number): Promise<void> {
        if (!this.summaries || !this.log_ || !this.context) {
            return;
        }
        try {
            const today = dayKey(now);
            const done = new Set(await this.summaries.days());
            const missing = recorded.filter(d => d !== today && !done.has(d));
            if (missing.length) {
                const info = stateInfo(Object.values(this.known));
                let source = actions;
                if (missing.some(d => !window.includes(d))) {
                    const events = [];
                    for (const day of recorded) {
                        events.push(...(await this.log_.readDay(day)));
                    }
                    source = analyse(events, info, this.lookup, now, recorded[0]).actions;
                }
                for (const date of missing) {
                    const [y, m, d] = date.split('-').map(Number);
                    const context = [
                        ...(await this.context.readDay(dayKey(new Date(y, m - 1, d - 1).getTime()))),
                        ...(await this.context.readDay(date)),
                    ];
                    this.summaries.append(summarizeDay(date, source, context, info, date === recorded[0]));
                }
                await this.summaries.flush();
                this.log.info(`Long-term data: condensed ${missing.length} day(s)`);
            }
            await this.summaries.cleanup(SUMMARY_KEEP_DAYS, now);
        } catch (e) {
            this.log.warn(`Condensing the long-term data failed: ${(e as Error).message}`);
        }
    }

    /** Suggest a device again that the user excluded with "never suggest this device" */
    private async allow(device: string | undefined): Promise<void> {
        const entry = this.excluded.find(e => e.device === device);
        if (!device || !entry) {
            this.log.warn(`Device "${device ?? ''}" is not excluded from suggestions`);
            return;
        }
        this.feedback = allowDevice(this.feedback, device);
        await this.saveFeedback();
        this.log.info(`Device "${entry.name}" may be suggested again`);
        await this.updateSuggestions(this.completeDays);
    }

    /** Statistics are derived from the log, so they survive a restart */
    private async restoreToday(): Promise<void> {
        const today = dayKey(Date.now());
        this.stats.reset(today);
        for (const event of await this.log_!.readDay(today)) {
            this.stats.addEvent(event, this.lookup);
        }
    }

    private async ensureRecordingSince(): Promise<void> {
        const since = await this.getStateAsync('info.recordingSince');
        if (!since?.val) {
            await this.setStateAsync('info.recordingSince', Date.now(), true);
        }
    }

    /** Finds the relevant states and adjusts the subscriptions */
    private async rescan(): Promise<void> {
        try {
            // Without a type only states are returned: channels and devices (names) and rooms are read separately
            const objects: Record<string, ioBroker.Object> = {
                ...(await this.getForeignObjectsAsync('*', 'state')),
                ...(await this.getForeignObjectsAsync('*', 'channel')),
                ...(await this.getForeignObjectsAsync('*', 'device')),
                ...(await this.getForeignObjectsAsync('*', 'folder')),
                ...(await this.getForeignObjectsAsync('enum.rooms.*', 'enum')),
                ...(await this.getForeignObjectsAsync('enum.functions.*', 'enum')),
            };
            const options: RelevanceOptions = {
                // States of user interfaces and voice assistants are their own settings, not devices
                ignoreAdapters: [...parseList(this.config.ignoreAdapters), ...parseList(this.config.uiAdapters)],
                include: parseList(this.config.include),
                exclude: parseList(this.config.exclude),
                lang: this.lang,
                namespace: this.namespace,
            };
            const next = findRelevant(objects, options);
            this.contextSources = findContextSources(objects, {
                configured: listOf(this.config.contextValues),
                modes: listOf(this.config.modeValues),
                autoRooms: this.config.contextRooms !== false,
                ignoreAdapters: options.ignoreAdapters,
                exclude: options.exclude,
                lang: this.lang,
            });
            await this.setStateAsync(
                'info.contextSources',
                JSON.stringify(
                    this.contextSources.map(c => ({ id: c.id, kind: c.kind, name: c.name, room: c.room ?? null })),
                ),
                true,
            );

            const modes = new Map(this.contextSources.filter(c => c.onChange).map(c => [c.id, c]));
            const newModes = [...modes.keys()].filter(id => !this.modes.has(id));
            this.observed = next;
            this.modes = modes;
            await this.saveKnown();
            const wanted = new Set([...next.keys(), ...modes.keys()]);
            const removed = [...this.subscribed].filter(id => !wanted.has(id));
            const added = [...wanted].filter(id => !this.subscribed.has(id));
            this.subscribed = wanted;
            if (removed.length) {
                await this.unsubscribeForeignStatesAsync(removed);
            }
            if (added.length) {
                await this.subscribeForeignStatesAsync(added);
            }
            // Current value of new presence/mode states, so the log knows the state from the start
            for (const id of newModes) {
                const state = await this.getForeignStateAsync(id);
                if (state && state.val !== null) {
                    this.context?.append({ t: Date.now(), k: modes.get(id)!.kind, id, v: state.val });
                }
            }

            const states = [...next.values()];
            const actions = states.filter(s => s.kind === 'action').length;
            await this.setStateAsync('info.observedActions', actions, true);
            await this.setStateAsync('info.observedTriggers', states.length - actions, true);
            await this.setStateAsync(
                'info.observedStates',
                JSON.stringify(
                    states.map(s => ({
                        id: s.id,
                        name: s.name,
                        room: s.room ?? null,
                        kind: s.kind,
                        category: s.category,
                        heating: s.heating ?? false,
                    })),
                ),
                true,
            );
            if (added.length || removed.length) {
                this.log.info(
                    `Observing ${actions} actions and ${states.length - actions} triggers (+${added.length}/-${removed.length})`,
                );
            }
        } catch (e) {
            this.log.error(`Search for relevant states failed: ${(e as Error).message}`);
        }
    }

    private onStateChange(id: string, state: ioBroker.State | null | undefined): void {
        if (state && !state.ack && id.startsWith(`${this.namespace}.suggestions.`)) {
            void this.onSuggestionCommand(id, state);
            return;
        }
        const mode = this.modes.get(id);
        if (mode && state && state.val !== null && state.lc === state.ts) {
            this.context?.append({ t: state.ts, k: mode.kind, id, v: state.val });
        }
        const observed = this.observed.get(id);
        if (!state || !observed || !this.classifier || !this.log_) {
            return;
        }
        const result = this.classifier.classify(observed, state);
        if (result.type === 'confirmation') {
            this.stats.addConfirmation();
        } else if (result.type === 'event') {
            const today = dayKey(result.event.t);
            if (today > this.stats.today.date) {
                this.stats.reset(today);
            }
            this.log_.append(result.event);
            this.stats.addEvent(result.event, this.lookup);
            this.log.debug(`${id}: ${result.event.o} (${result.event.s || 'no sender'})`);
        }
        this.statsDirty = true;
    }

    /** Periodic work: write the log, roll over the day, update states */
    private async tick(): Promise<void> {
        try {
            if (Date.now() - this.lastContextSample >= CONTEXT_INTERVAL_MS) {
                await this.sampleContext();
            }
            await this.log_?.flush();
            await this.context?.flush();
            const today = dayKey(Date.now());
            if (today !== this.stats.today.date) {
                this.stats.reset(today);
                this.statsDirty = true;
                await this.log_?.cleanup(this.retentionDays());
                await this.context?.cleanup(this.retentionDays());
            }
            await this.updateStatsStates();
        } catch (e) {
            this.log.warn(`Writing the event log failed: ${(e as Error).message}`);
        }
        const now = new Date();
        if (now.getHours() >= ANALYSIS_HOUR && this.lastAnalysisDay !== dayKey(now.getTime())) {
            await this.runAnalysis();
        }
    }

    private analysisDays(): number {
        return clamp(this.config.analysisDays, 7, 60, 14);
    }

    /**
     * Cleanup of the recorded days: which actions were manual, which automated, and what Cortex has learned.
     * Runs nightly, after a start and on request; never twice at the same time.
     */
    private async runAnalysis(): Promise<string> {
        if (this.analysing || !this.log_) {
            return 'Analysis is already running';
        }
        this.analysing = true;
        const started = Date.now();
        try {
            await this.log_.flush();
            const recorded = await this.log_.days();
            const days = recorded.slice(-this.analysisDays());
            const events = [];
            for (const day of days) {
                events.push(...(await this.log_.readDay(day)));
            }
            const result = analyse(events, stateInfo(Object.values(this.known)), this.lookup, started, recorded[0]);
            // Learning since: all complete days of the recording, not only those in the analysis window
            this.recordedDays = recorded.filter(d => d !== recorded[0] && d !== dayKey(started)).length;
            await this.writeSummaries(recorded, days, result.actions, started);
            this.lastAnalysisDay = dayKey(started);
            await this.setStateAsync('analysis.lastRun', started, true);
            await this.setStateAsync('analysis.manualPerDay', result.manualPerDay, true);
            await this.setStateAsync('analysis.manualShare', result.manualShare, true);
            await this.setStateAsync('analysis.days', JSON.stringify(result.days), true);
            await this.setStateAsync('analysis.learned', JSON.stringify(result.learned), true);
            await this.setStateAsync('analysis.recentManual', JSON.stringify(result.recentManual), true);
            await this.setStateAsync(
                'analysis.recentManualText',
                result.recentManual.slice(0, 15).map(describeManual).join('\n'),
                true,
            );
            const follows = findFollowUps(result.actions, result.sensorEvents, this.lookup, result.completeDates, {
                ...DEFAULT_FOLLOW_UP_OPTIONS,
                lang: this.lang,
                location: this.location,
            });
            this.observations = follows.filter(s => s.observation);
            // Times of day are optional: they are often only a stand-in for an event (getting up, going to bed)
            this.candidates = combine(
                this.config.timeSuggestions
                    ? findTimePatterns(result.actions, this.lookup, result.completeDates, {
                          ...DEFAULT_SUGGESTION_OPTIONS,
                          lang: this.lang,
                          location: this.location,
                      })
                    : [],
                follows.filter(s => !s.observation),
            );
            this.completeDays = result.completeDates.length;
            await this.updateSuggestions(this.completeDays);
            const message = `Analysed ${events.length} events of ${days.length} days in ${Date.now() - started} ms: ${
                result.manualPerDay ?? '–'
            } manual actions per day, ${this.shown.length} suggestion(s)`;
            this.log.info(message);
            return message;
        } catch (e) {
            this.log.error(`Analysis failed: ${(e as Error).message}`);
            throw e;
        } finally {
            this.analysing = false;
        }
    }

    private async sampleContext(): Promise<void> {
        this.lastContextSample = Date.now();
        for (const source of this.contextSources) {
            if (source.onChange) {
                continue;
            }
            try {
                const state = await this.getForeignStateAsync(source.id);
                const value = typeof state?.val === 'number' ? state.val : Number(state?.val);
                if (state && state.val !== null && state.val !== '' && Number.isFinite(value)) {
                    this.context?.append({ t: this.lastContextSample, k: source.kind, id: source.id, v: value });
                }
            } catch (e) {
                this.log.debug(`Reading context value ${source.id} failed: ${(e as Error).message}`);
            }
        }
    }

    private async updateStatsStates(): Promise<void> {
        if (!this.statsDirty) {
            return;
        }
        this.statsDirty = false;
        const today = this.stats.today;
        const { ui, device, script, external, other } = today.actions;
        const since = (await this.getStateAsync('info.recordingSince'))?.val;
        if (typeof since === 'number') {
            await this.setStateAsync('info.recordingDays', Math.floor((Date.now() - since) / 86_400_000), true);
        }
        await this.setStateAsync('stats.today', JSON.stringify(today), true);
        await this.setStateAsync('stats.manualActions', ui + device, true);
        await this.setStateAsync('stats.automatedActions', script + external, true);
        await this.setStateAsync('stats.unknownActions', other, true);
        await this.setStateAsync('stats.manualShare', manualShare(today), true);
        await this.setStateAsync('stats.unknownSenders', Object.keys(today.unknownSenders).sort().join(', '), true);
        const recent = this.stats.recentActions;
        await this.setStateAsync('stats.recent', JSON.stringify(recent), true);
        await this.setStateAsync('stats.recentText', recent.slice(0, 10).map(describe).join('\n'), true);
    }

    private async onMessage(obj: ioBroker.Message): Promise<void> {
        if (!obj?.command || !obj.callback) {
            return;
        }
        if (obj.command === 'analyse') {
            try {
                const message = await this.runAnalysis();
                this.sendTo(obj.from, obj.command, { result: message }, obj.callback);
            } catch (e) {
                this.sendTo(obj.from, obj.command, { error: (e as Error).message }, obj.callback);
            }
        }
        if (obj.command === 'export') {
            try {
                const path = await this.writeExport();
                this.sendTo(obj.from, obj.command, { result: `Saved in the file storage: ${path}` }, obj.callback);
            } catch (e) {
                this.sendTo(obj.from, obj.command, { error: (e as Error).message }, obj.callback);
            }
        }
    }

    /** Anonymous export of all recorded days into the ioBroker file storage (Admin → Files) */
    private async writeExport(): Promise<string> {
        await this.log_!.flush();
        await this.context!.flush();
        const events = [];
        for (const day of await this.log_!.days()) {
            events.push(...(await this.log_!.readDay(day)));
        }
        const context: ContextSample[] = [];
        for (const day of await this.context!.days()) {
            context.push(...(await this.context!.readDay(day)));
        }
        const states = Object.values(this.known).map(s => (this.observed.has(s.id) ? s : { ...s, gone: true }));
        const text = buildExport(states, events, context, await this.exportSecret(), {
            adapterVersion: this.version,
            created: new Date().toISOString(),
            settings: this.classifierOptions(),
            feedback: feedbackSummary(this.feedback),
        });
        const path = `export/cortex-export-${dayKey(Date.now())}.jsonl.gz`;
        await this.writeFileAsync(this.namespace, path, gzipSync(text));
        this.log.info(`Anonymous export with ${events.length} events saved as ${this.namespace}/${path}`);
        return `${this.namespace}/${path}`;
    }

    /** Random secret of this installation for anonymous IDs (stable across exports) */
    private async exportSecret(): Promise<string> {
        const existing = (await this.getStateAsync('info.exportSecret'))?.val;
        if (typeof existing === 'string' && existing) {
            return existing;
        }
        const secret = randomBytes(16).toString('hex');
        await this.setStateAsync('info.exportSecret', secret, true);
        return secret;
    }

    private async onUnload(callback: () => void): Promise<void> {
        try {
            if (this.flushTimer) {
                this.clearInterval(this.flushTimer);
            }
            if (this.rescanTimer) {
                this.clearInterval(this.rescanTimer);
            }
            if (this.analysisTimer) {
                this.clearTimeout(this.analysisTimer);
            }
            await this.log_?.flush();
            await this.context?.flush();
        } finally {
            callback();
        }
    }
}

/** Table from the settings; also accepts an object with numeric keys (merged configurations) */
function listOf<T>(value: T[] | Record<string, T> | undefined): T[] {
    if (Array.isArray(value)) {
        return value;
    }
    return value && typeof value === 'object' ? Object.values(value) : [];
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
    const n = Number(value);
    if (!Number.isFinite(n)) {
        return fallback;
    }
    return Math.min(max, Math.max(min, n));
}

/** Text for the HTML states of the admin: names come from the user's objects */
function escapeHtml(text: string): string {
    return text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
}

if (require.main !== module) {
    module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new Cortex(options);
} else {
    (() => new Cortex())();
}
