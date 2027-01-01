/**
 * App state: every card in memory, kept in step with remoteStorage.
 *
 * - Loads from the local cache once remoteStorage is `ready`, so the app
 *   works offline and before any account is connected.
 * - Applies `change` events that arrive from sync (remote/conflict origin).
 * - Writes go through the flashcards module and are applied here directly.
 * - Settings live in the app's own folder, `/rememorize/`, not with the cards.
 */
import {
    type CardDirection,
    type Flashcard,
    type FlashcardInput,
    LOG_FOLDER,
    normalizeFlashcard,
    normalizeGroup,
    normalizeReviewLog,
    normalizeSettings,
    type ReviewLogEntry,
    SETTINGS_PATH,
    type Settings,
} from "remotestorage-module-flashcards";
import { folderListing, GROUP_METADATA, groupNameOf, listedCardIds, listedKeys, readCards } from "./cache";
import { defaultQuietFrom } from "./reminders";
import type { RSWithModules } from "./rs";
import { dueItems, type Grade, isNew, type ReviewItem, rate, startedBefore, startedOn, stateOf } from "./scheduler";
import {
    type AppSettings,
    appSettingsSchema,
    DEFAULT_CARDS_PER_REVIEW,
    DEFAULT_DIRECTION,
    DEFAULT_NEW_PER_DAY,
    DEFAULT_REMINDER_SERVER,
    DEFAULT_REMINDER_TIME,
    normalizeAppSettings,
    parseCardsPerReview,
    parseNewPerDay,
    parseReminderServer,
    parseReminderTime,
    SETTINGS_FILE,
    saveCardsPerReview,
    saveNewPerDay,
} from "./settings";

export type ConnectionStatus = "local" | "connecting" | "connected" | "unauthorized";

export interface GroupSummary {
    name: string;
    total: number;
    /** What a review of the group would show now: due reviews, then new cards, within the limits. */
    due: number;
    /** Reviews of cards already started that are due, whether or not one review takes them all. */
    reviews: number;
    /** New cards a review could start now if there were no daily limits. */
    fresh: number;
    /** Of those, the ones today's limit lets it start. Only set on the groups in `ready`. */
    starting?: number;
}

type ChangeEvent = { relativePath?: string; newValue?: unknown; origin?: string };

type BaseClient = ReturnType<RSWithModules["scope"]>;

const keyOf = (group: string, id: string) => `${group}/${id}`;

export class Library {
    #rs: RSWithModules;
    /** Rememorize's own folder, for its settings. */
    #app: BaseClient;
    #flashcards: BaseClient;
    #creatingGroups = new Map<string, Promise<string>>();
    #changedNamesWhileLoading: Map<string, string | undefined> | undefined;
    /**
     * Whether the app's settings hold a new-card limit yet. Until they do,
     * the one older versions kept in `/flashcards/.settings` applies.
     */
    #ownNewPerDay = false;
    /** Settings writes, one after another, so each reads what the last one wrote. */
    #settingsWrite: Promise<unknown> = Promise.resolve();
    #cards: Record<string, Flashcard> = $state({});
    /** The review log as stored: one list of reviews per UTC day. */
    #log: Record<string, ReviewLogEntry[]> = $state({});
    /** The log entry of the latest review made here, for undo. */
    #lastLogged: ReviewLogEntry | undefined;
    #loadGeneration = 0;
    /**
     * Cards changed while a load reads the cache, by key (`undefined` when
     * removed). The load lays them over what it read, which can be older.
     */
    #changedWhileLoading: Map<string, Flashcard | undefined> | undefined;
    /** Only during sync: the last listing, and changes to replay over a recount in progress. */
    #listing: Set<string> | undefined;
    #counting: Map<string, Flashcard | undefined> | undefined;
    /** Storage keys deleted here since the last successful sync. */
    #deleted = new Set<string>();
    /**
     * Cards that arrived by sync and aren't shown yet. While a sync runs they
     * are shown a few times a second, not one at a time: each change copies
     * every card and works out everything shown from them again, which with
     * thousands of cards made a first sync crawl on a phone.
     */
    #arriving = new Map<string, Flashcard | undefined>();
    #arrivingTimer: ReturnType<typeof setTimeout> | undefined;
    #countedAt = 0;

    loaded = $state(false);
    status: ConnectionStatus = $state("local");
    userAddress = $state("");
    syncing = $state(false);
    /**
     * Cards the storage lists, whether or not they have reached this device
     * yet. Counted from the cache when it's read and while a sync runs.
     */
    listed = $state(0);
    offline = $state(false);
    error = $state("");
    /** Ticks every minute so due counts stay current. */
    now = $state(new Date());

    /**
     * Most new cards to start per day, across all groups. Synced; change it
     * with `setNewPerDay()`.
     */
    newPerDay = $state(DEFAULT_NEW_PER_DAY);

    /**
     * Most cards in one review, reviews and new together, or `null` for no
     * limit. Another review can start straight after. Synced; change it with
     * `setCardsPerReview()`.
     */
    cardsPerReview: number | null = $state(DEFAULT_CARDS_PER_REVIEW);

    /** When quiet hours end and a day's first reminder goes out ("HH:MM"). Synced; change it with `setReminderTime()`. */
    reminderTime = $state(DEFAULT_REMINDER_TIME);
    #quietFrom: string | undefined = $state();
    /** When quiet hours start ("HH:MM"). Synced; change it with `setQuietFrom()`. */
    get quietFrom(): string {
        return this.#quietFrom ?? defaultQuietFrom(this.reminderTime);
    }
    /** The server that sends reminders. Synced; change it with `setReminderServer()`. */
    reminderServer = $state(DEFAULT_REMINDER_SERVER);

    /** The direction new cards are studied in. Synced; change it with `setDirection()`. */
    direction: CardDirection = $state(DEFAULT_DIRECTION);
    /**
     * Groups whose new cards are studied in a direction of their own, by
     * name. Synced; change one with `setGroupDirection()`.
     */
    groupDirections: Record<string, CardDirection> = $state({});

    #groupNames: Record<string, string> = $state({});
    #groupPaths = $derived.by(() => {
        const active = new Set(Object.values(this.#cards).map((card) => card.group));
        const stored = Object.entries(this.#groupNames).sort(([a], [b]) => a.localeCompare(b));
        const names = new Map(stored.filter(([folder]) => active.has(folder)));
        for (const folder of active) if (!names.has(folder)) names.set(folder, folder);
        for (const [folder, name] of stored) if (!active.has(folder)) names.set(folder, name);
        const requested = new Set(names.values());
        const folders = new Map<string, string>();
        for (const [folder, name] of names) {
            // A group created elsewhere can arrive with the same name as a rename.
            // Keep both groups addressable, including when they contain the same card id.
            let display = name;
            if (folders.has(display)) {
                let suffix = 2;
                do {
                    display = `${name} (${suffix++})`;
                } while (folders.has(display) || requested.has(display));
            }
            names.set(folder, display);
            folders.set(display, folder);
        }
        return { names, folders };
    });

    #cardKeys = new WeakMap<Flashcard, string>();

    cardKey(card: Flashcard): string {
        return this.#cardKeys.get(card) ?? keyOf(this.#groupPaths.folders.get(card.group) ?? card.group, card["@id"]);
    }

    currentCard(card: Flashcard): Flashcard | undefined {
        const stored = this.#cards[this.cardKey(card)];
        return stored && this.#displayCard(stored);
    }

    #displayCard(card: Flashcard): Flashcard {
        const group = this.#groupPaths.names.get(card.group) ?? card.group;
        const displayed = group === card.group ? card : { ...card, group };
        this.#cardKeys.set(displayed, keyOf(card.group, card["@id"]));
        return displayed;
    }

    cards = $derived(Object.values(this.#cards).map((card) => this.#displayCard(card)));

    /**
     * Cards still on their way from storage, while a sync runs. Already
     * synced cards stay on this device, so a sync that stops (the app is
     * closed or in the background) carries on from here next time. Not
     * counted until the cards already here have been read.
     */
    toSync = $derived(this.syncing && this.loaded ? Math.max(0, this.listed - this.cards.length) : 0);

    /** Every recorded review, oldest first. */
    log = $derived(
        Object.values(this.#log)
            .flat()
            .sort((a, b) => a.at.localeCompare(b.at)),
    );

    /** New cards started today (first reviewed today). */
    startedToday = $derived(startedOn(this.cards, this.now));

    /** How many more new cards can be started today. */
    newRemaining = $derived(Math.max(0, this.newPerDay - this.startedToday));

    groups: GroupSummary[] = $derived.by(() => {
        const byName = new Map<string, Flashcard[]>();
        for (const card of this.cards) {
            const list = byName.get(card.group) ?? [];
            list.push(card);
            byName.set(card.group, list);
        }
        return [...byName.entries()]
            .map(([name, cards]) => {
                const queue = this.dueIn(cards);
                return {
                    name,
                    total: cards.length,
                    due: queue.length,
                    reviews: this.reviewsIn(cards),
                    fresh: this.freshIn(cards),
                };
            })
            .sort((a, b) => a.name.localeCompare(b.name));
    });

    /**
     * Groups with something to review now, in the order they are offered: the ones
     * with reviews due first, then the ones with only new cards to start.
     *
     * `due` is what a review of each would show. Today's new cards are shared by
     * every group, and the counts add up to what there is to study today. A group
     * whose new cards all have to wait isn't offered.
     *
     * The new cards go first to the groups that were being learned before today,
     * then by name. Nothing studied today changes that order, so a group keeps its
     * share from one review to the next.
     */
    ready: GroupSummary[] = $derived.by(() => {
        let slots = this.newRemaining;
        const size = this.cardsPerReview ?? Number.POSITIVE_INFINITY;
        const ready: GroupSummary[] = [];
        const underway = new Set(
            this.groups.filter((g) => startedBefore(this.cardsIn(g.name), this.now)).map((g) => g.name),
        );
        // `groups` is in name order, and the sort keeps it within each half.
        const inTurn = [...this.groups].sort((a, b) => Number(underway.has(b.name)) - Number(underway.has(a.name)));
        for (const group of inTurn) {
            const starting = Math.min(group.fresh, slots);
            slots -= starting;
            const today = group.reviews + starting;
            if (today > 0) ready.push({ ...group, due: Math.min(today, size), starting });
        }
        return ready.sort((a, b) => Number(b.reviews > 0) - Number(a.reviews > 0) || a.name.localeCompare(b.name));
    });

    /** Cards that a review of everything would show now (new cards capped). */
    dueCount = $derived(this.dueIn(this.cards).length);

    /** New cards held back today by the daily new-card limit. */
    newWaiting = $derived(
        Math.max(0, dueItems(this.cards, this.now).filter((i) => isNew(i.card, i.reverse)).length - this.newRemaining),
    );

    constructor(rs: RSWithModules, options: { newPerDay?: number; cardsPerReview?: number | null } = {}) {
        this.#rs = rs;
        this.#app = rs.scope("/rememorize/");
        this.#flashcards = rs.scope("/flashcards/");
        this.#flashcards.declareType("group", {
            type: "object",
            properties: { name: { type: "string" } },
            required: ["name"],
        });
        this.#app.declareType("settings", appSettingsSchema);
        if (options.newPerDay !== undefined) this.newPerDay = options.newPerDay;
        if (options.cardsPerReview !== undefined) this.cardsPerReview = options.cardsPerReview;
        // Connected before Rememorize had its own folder: the token doesn't cover it yet.
        rs.on("scope-change-required", () => this.#checkAccess());
        rs.on("ready", () => void this.load());
        rs.on("connecting", () => {
            this.status = "connecting";
        });
        rs.on("authing", () => {
            this.status = "connecting";
        });
        rs.on("connected", () => {
            this.status = "connected";
            this.error = "";
            this.#checkAccess();
            this.userAddress = rs.remote?.userAddress ?? "";
            void this.load();
        });
        rs.on("not-connected", () => {
            this.status = "local";
        });
        rs.on("disconnected", () => {
            this.status = "local";
            this.userAddress = "";
            this.#endSync();
            this.listed = 0;
            this.#deleted.clear();
            clearTimeout(this.#arrivingTimer);
            this.#arrivingTimer = undefined;
            this.#arriving.clear();
            // Disconnecting wipes the local cache; caching has to be
            // re-enabled for the next session.
            rs.caching.enable("/flashcards/");
            rs.caching.enable("/rememorize/");
            this.#cards = {};
            this.#log = {};
            // Saved with the account, and gone from this browser with it.
            this.reminderTime = DEFAULT_REMINDER_TIME;
            this.#quietFrom = undefined;
            this.reminderServer = DEFAULT_REMINDER_SERVER;
            this.direction = DEFAULT_DIRECTION;
            this.groupDirections = {};
            this.#groupNames = {};
            void this.load();
        });
        rs.on("network-offline", () => {
            this.offline = true;
        });
        rs.on("network-online", () => {
            this.offline = false;
        });
        rs.on("sync-started", () => {
            // Said again as a sync starts more requests; one count per sync is enough.
            if (!this.syncing) void this.#countListed();
            this.syncing = true;
        });
        // A folder listing may have just arrived, and with it more cards to come.
        rs.on("sync-req-done", () => {
            if (Date.now() - this.#countedAt > 1000) void this.#countListed();
        });
        rs.on("sync-done", (result) => {
            this.#showArrived();
            this.#endSync();
            if ((result as { completed?: boolean } | undefined)?.completed !== false) this.#deleted.clear();
            // An older version's limit may only just have arrived; both folders have synced by now.
            void this.#migrateSettings().catch(() => {});
        });
        rs.on("error", (e: unknown) => this.#onError(e));
        rs.flashcards.on("change", (e) => this.#applyChange(e as ChangeEvent));
        this.#app.on("change", (e) => this.#applyAppChange(e as ChangeEvent));
    }

    /** Start the clock that keeps due counts fresh. Returns a stop function. */
    startClock(intervalMs = 60_000): () => void {
        const id = setInterval(() => {
            this.now = new Date();
        }, intervalMs);
        return () => clearInterval(id);
    }

    /** Reload every card, and the settings, from the local cache. */
    async load(): Promise<void> {
        const generation = ++this.#loadGeneration;
        const changed = new Map<string, Flashcard | undefined>();
        this.#changedWhileLoading = changed;
        const changedNames = new Map<string, string | undefined>();
        this.#changedNamesWhileLoading = changedNames;
        try {
            // Not `flashcards.getAll()`: it goes by the cache's listings, which can leave a whole group out (see cache.ts).
            const [{ cards, listed, names, deleted }, settings, log] = await Promise.all([
                readCards(this.#rs),
                this.#app.getObject(SETTINGS_FILE, false),
                this.#rs.flashcards.getReviewLog(false),
            ]);
            if (generation !== this.#loadGeneration) return;
            this.#applySettings(normalizeAppSettings(settings));
            await this.#migrateSettings().catch(() => {});
            const days: Record<string, ReviewLogEntry[]> = {};
            for (const entry of log) days[logDay(entry)] = [...(days[logDay(entry)] ?? []), entry];
            this.#log = days;
            const next: Record<string, Flashcard> = Object.fromEntries(cards);
            for (const key of deleted) if (!changed.has(key)) this.#deleted.add(key);
            for (const key of this.#deleted) {
                if (cards.has(key) && !changed.has(key)) this.#deleted.delete(key);
                else listed.delete(key);
            }
            this.#useListing(listed, changed);
            // Cards that sync or this tab changed while the cache was being read.
            for (const [key, card] of changed) {
                if (card) next[key] = card;
                else delete next[key];
            }
            this.#groupNames = names;
            for (const [folder, name] of changedNames) this.#applyGroupName(folder, name);
            this.#cards = next;
        } catch (e) {
            this.error = `Could not load cards: ${messageOf(e)}`;
        } finally {
            if (generation === this.#loadGeneration) {
                this.loaded = true;
                this.#changedWhileLoading = undefined;
                this.#changedNamesWhileLoading = undefined;
            }
        }
    }

    /**
     * The queue for one review of some cards: due reviews, then new cards, within the limits.
     * `share` holds the new cards to fewer than today's limit leaves: a group's share of them (see `ready`).
     */
    dueIn(cards: Flashcard[], now = this.now, share = Number.POSITIVE_INFINITY): ReviewItem[] {
        const fresh = Math.min(share, this.#freshLeft(now));
        return dueItems(cards, now, fresh, this.cardsPerReview ?? Number.POSITIVE_INFINITY);
    }

    /** Everything due in these cards now, however many reviews that takes (the new-card limit still applies). */
    todayIn(cards: Flashcard[], now = this.now, share = Number.POSITIVE_INFINITY): ReviewItem[] {
        return dueItems(cards, now, Math.min(share, this.#freshLeft(now)));
    }

    // Today's allowance at `now`, not at the last clock tick (matters just after midnight).
    #freshLeft(now: Date): number {
        return Math.max(0, this.newPerDay - startedOn(this.cards, now));
    }

    /**
     * New cards a review of these could start now, ignoring the daily limit.
     * Counted the way the queue counts: a card studied both ways is one, and
     * a direction waiting for tomorrow isn't one yet.
     */
    freshIn(cards: Flashcard[], now = this.now): number {
        return dueItems(cards, now).filter((i) => isNew(i.card, i.reverse)).length;
    }

    /** Due reviews of these, however many reviews they take. */
    reviewsIn(cards: Flashcard[], now = this.now): number {
        return dueItems(cards, now, 0).length;
    }

    find(group: string, id: string): Flashcard | undefined {
        const folder = this.#groupPaths.folders.get(group);
        const card = folder === undefined ? undefined : this.#cards[keyOf(folder, id)];
        return card && this.#displayCard(card);
    }

    cardsIn(group: string): Flashcard[] {
        return this.cards.filter((c) => c.group === group);
    }

    groupNames(): string[] {
        return this.groups.map((g) => g.name);
    }

    /** Create or update a card. Pass `previousGroup` when editing an existing card. */
    async save(input: FlashcardInput, previousGroup?: string): Promise<Flashcard> {
        this.#showArrived();
        const group = normalizeGroup(input.group);
        const previousFolder = previousGroup === undefined ? undefined : this.#groupPaths.folders.get(previousGroup);
        const folder = this.#groupPaths.folders.get(group) ?? (await this.#createGroup(group));
        const card = await this.#rs.flashcards.store({ ...input, group: folder }, { previousGroup: previousFolder });
        const changes: [string, Flashcard | undefined][] = [];
        if (previousFolder !== undefined) changes.push([keyOf(previousFolder, card["@id"]), undefined]);
        changes.push([keyOf(card.group, card["@id"]), card]);
        this.#changeCards(changes);
        return this.#displayCard(card);
    }

    /** Give an existing card the hints and extra chosen when importing an Anki deck again. */
    async refreshNotes(input: FlashcardInput, group: string): Promise<void> {
        // A review or deletion may have arrived since the import was planned.
        this.#showArrived();
        const current = input["@id"] ? this.find(group, input["@id"]) : undefined;
        if (!current) return;
        const { hint, backHint, extra } = input;
        await this.save({ ...current, hint, backHint, extra }, group);
    }

    #createGroup(name: string): Promise<string> {
        if (name === SETTINGS_PATH || name === LOG_FOLDER) {
            throw new Error(`"${name}" can't be used as a group name.`);
        }
        const pending = this.#creatingGroups.get(name);
        if (pending) return pending;
        const folder = crypto.randomUUID();
        const creating = this.#saveGroupName(folder, name)
            .then(() => folder)
            .finally(() => this.#creatingGroups.delete(name));
        this.#creatingGroups.set(name, creating);
        return creating;
    }

    async #saveGroupName(folder: string, name: string): Promise<void> {
        await this.#flashcards.storeObject("group", `${folder}/${GROUP_METADATA}`, { name });
        this.#applyGroupName(folder, name);
    }

    async #removeGroupName(folder: string): Promise<void> {
        if (!Object.hasOwn(this.#groupNames, folder)) return;
        await this.#flashcards.remove(`${folder}/${GROUP_METADATA}`);
        this.#applyGroupName(folder, undefined);
    }

    #applyGroupName(folder: string, name: string | undefined): void {
        this.#changedNamesWhileLoading?.set(folder, name);
        if (name === undefined) delete this.#groupNames[folder];
        else this.#groupNames = { ...this.#groupNames, [folder]: name };
    }

    /** The direction a new card in this group is studied in: the group's own, else the one in the settings. */
    directionFor(group: string): CardDirection {
        return Object.hasOwn(this.groupDirections, group) ? this.groupDirections[group] : this.direction;
    }

    /**
     * Study cards in another direction. Each keeps the schedule it has for
     * each direction. Returns the cards changed, with the direction each had.
     */
    async setCardDirection(
        cards: Flashcard[],
        direction: CardDirection,
    ): Promise<{ id: string; group: string; direction: CardDirection }[]> {
        this.#showArrived();
        const changed = [];
        for (const { group, "@id": id } of cards) {
            // As it is now: sync may have changed, moved or deleted it since the list was made.
            const card = this.find(group, id);
            const was = card?.direction ?? "forward";
            if (!card || was === direction) continue;
            await this.save({ ...card, direction }, group);
            changed.push({ id, group, direction: was });
        }
        return changed;
    }

    /** Change the direction new cards are studied in, on every device. */
    async setDirection(value: CardDirection): Promise<void> {
        await this.#changeSettings({ direction: value });
    }

    /**
     * Give a group's new cards a direction of their own, on every device, or
     * (with `undefined`) go back to the one in the settings.
     */
    async setGroupDirection(group: string, value: CardDirection | undefined): Promise<void> {
        await this.#changeGroupDirections({ [group]: value });
    }

    /**
     * Change some groups' directions (`undefined` takes one out), applied at
     * once and put back if the write fails. Other groups are kept as stored,
     * so a change made on another device meanwhile isn't lost.
     */
    async #changeGroupDirections(changes: Record<string, CardDirection | undefined>): Promise<void> {
        const previous = this.groupDirections;
        const apply = (base: Record<string, CardDirection>) => {
            const next = { ...base };
            for (const [group, value] of Object.entries(changes)) {
                if (value === undefined) delete next[group];
                else next[group] = value;
            }
            return next;
        };
        this.groupDirections = apply(previous);
        try {
            await this.#queueSettings(async (stored) => ({
                groupDirections: apply(normalizeAppSettings(stored).groupDirections ?? {}),
            }));
        } catch (e) {
            this.groupDirections = previous;
            throw e;
        }
    }

    /** Change the daily new-card limit on every device. */
    async setNewPerDay(value: number): Promise<void> {
        await this.#changeSettings({ newCardsPerDay: parseNewPerDay(value) });
    }

    /** Change the most cards in one review (`null` for no limit) on every device. */
    async setCardsPerReview(value: number | null): Promise<void> {
        await this.#changeSettings({ cardsPerReview: parseCardsPerReview(value) });
    }

    /** Change the time of a day's first reminder on every device. */
    async setReminderTime(value: string): Promise<void> {
        await this.#changeSettings({ reminderTime: parseReminderTime(value) });
    }

    /** Change when quiet hours start on every device. Anything that isn't a time changes nothing. */
    async setQuietFrom(value: string): Promise<void> {
        const quietFrom = parseReminderTime(value, "");
        if (quietFrom) await this.#changeSettings({ quietFrom });
    }

    /** Send reminders through another server on every device. Blank goes back to the usual one. */
    async setReminderServer(value: string): Promise<void> {
        const server = parseReminderServer(value);
        if (!server) throw new Error("That isn't a web address.");
        // The usual one is saved as none, so it stays the usual one if a later version has another.
        await this.#changeSettings({ reminderServer: server === DEFAULT_REMINDER_SERVER ? "" : server });
    }

    async #changeSettings(changes: AppSettings): Promise<void> {
        // Only what this call changes is put back if it fails, not a setting saved alongside it.
        const previous: AppSettings = {};
        if ("newCardsPerDay" in changes) previous.newCardsPerDay = this.newPerDay;
        if ("cardsPerReview" in changes) previous.cardsPerReview = this.cardsPerReview;
        if ("reminderTime" in changes) previous.reminderTime = this.reminderTime;
        if ("quietFrom" in changes) previous.quietFrom = this.quietFrom;
        if ("reminderServer" in changes) previous.reminderServer = this.reminderServer;
        if ("direction" in changes) previous.direction = this.direction;
        const hadOwn = this.#ownNewPerDay;
        // Applied before the write finishes, so it holds even if the page is left straight away.
        this.#applySettings(changes);
        try {
            await this.#saveSettings(changes);
        } catch (e) {
            this.#applySettings(previous);
            this.#ownNewPerDay = hadOwn;
            throw e;
        }
    }

    /** Write some settings, keeping the others as stored. */
    #saveSettings(changes: AppSettings): Promise<void> {
        return this.#queueSettings(async () => changes);
    }

    /**
     * Move the new-card limit an older version saved next to the cards into
     * the app's folder, unless the app has one of its own by then.
     */
    async #migrateSettings(): Promise<void> {
        // Read before the app's own settings, so a limit that syncs down meanwhile is seen and kept.
        const legacy = (await this.#rs.flashcards.getSettings(false)).newCardsPerDay;
        if (legacy === undefined) return;
        await this.#queueSettings(async (stored) => {
            if (normalizeAppSettings(stored).newCardsPerDay !== undefined) return undefined;
            this.#applyLegacySettings(legacy);
            this.#ownNewPerDay = true;
            return { newCardsPerDay: parseNewPerDay(legacy) };
        });
    }

    /** Read the stored settings, then write `change(stored)` over them (nothing if undefined), after earlier writes. */
    #queueSettings(change: (stored: unknown) => Promise<AppSettings | undefined>): Promise<void> {
        const run = this.#settingsWrite.then(async () => {
            const stored = await this.#app.getObject(SETTINGS_FILE, false);
            const changes = await change(stored);
            if (!changes) return;
            // Fields this version doesn't know (from a newer app) are kept as they are.
            const base = typeof stored === "object" && stored !== null ? stored : {};
            await this.#app.storeObject("settings", SETTINGS_FILE, {
                ...base,
                ...changes,
                updatedAt: new Date().toISOString(),
            });
        });
        this.#settingsWrite = run.catch(() => {});
        return run;
    }

    /** Rename a group. Onto the name of a group that exists, its cards join the ones there. */
    async renameGroup(from: string, to: string, allowMerge = true): Promise<void> {
        if (to === from) return;
        this.#showArrived();
        if (!to || normalizeGroup(to) !== to || to === SETTINGS_PATH || to === LOG_FOLDER) {
            throw new Error(`"${to}" can't be used as a group name.`);
        }
        const folder = this.#groupPaths.folders.get(from);
        if (folder === undefined) return;
        if (this.cardsIn(to).length > 0) {
            if (!allowMerge) throw new Error(`"${to}" now exists. Choose whether to merge the groups.`);
            // Cards still downloading would stay behind and come back as their own group.
            await this.#requireArrived(folder, from);
            this.#showArrived();
            await this.moveCards(this.cardsIn(from), to);
            await this.#removeGroupName(folder);
            if (Object.hasOwn(this.groupDirections, from)) {
                await this.#changeGroupDirections({ [from]: undefined }).catch(() => {});
            }
            return;
        }
        await this.#saveGroupName(folder, to);
        if (Object.hasOwn(this.groupDirections, from)) {
            await this.#changeGroupDirections({ [from]: undefined, [to]: this.groupDirections[from] }).catch(() => {});
        }
    }

    /**
     * Move cards to a group, each keeping its schedule. Cards already in it
     * stay as they are. Check the whole batch first, then stop if a new collision appears.
     */
    async moveCards(cards: Flashcard[], to: string): Promise<void> {
        this.#showArrived();
        const moving = cards.filter((c) => c.group !== to);
        // A card is stored under its id, so one with the same id in the other group would be overwritten.
        // Cards still downloading, and cards that arrived but aren't shown yet, are missing from
        // memory, but their ids are already in the folder listing.
        const destOccupied = async (): Promise<Set<string>> => {
            this.#showArrived();
            const destFolder = this.#groupPaths.folders.get(to);
            if (destFolder === undefined) return new Set();
            return new Set(await listedCardIds(this.#rs, destFolder));
        };
        const refuse = (card: Flashcard) => {
            throw new Error(`"${to}" already has a card with the same id as "${card.frontText}".`);
        };
        const occupied = await destOccupied();
        this.#showArrived();
        for (const card of moving) {
            if (this.find(to, card["@id"]) || occupied.has(card["@id"])) refuse(card);
            occupied.add(card["@id"]);
        }
        for (const [index, card] of moving.entries()) {
            // The first save follows the check immediately. Later ones may race a new listing.
            if (index > 0) {
                const latest = await destOccupied();
                this.#showArrived();
                if (this.find(to, card["@id"]) || latest.has(card["@id"])) refuse(card);
            }
            await this.save({ ...card, group: to }, card.group);
        }
    }

    async remove(card: Flashcard): Promise<void> {
        const folder = this.#groupPaths.folders.get(card.group);
        if (folder === undefined) return;
        await this.#rs.flashcards.remove(folder, card["@id"]);
        this.#changeCards([[keyOf(folder, card["@id"]), undefined]]);
    }

    async removeGroup(group: string): Promise<void> {
        this.#showArrived();
        const folder = this.#groupPaths.folders.get(group);
        if (folder === undefined) return;
        // A card listed by the server but not fetched yet is hidden from the
        // folder listing. Deleting the rest would push those deletes, then the
        // missing cards would download and the group would come back without
        // the ones already here.
        const ids = await this.#requireArrived(folder, group);
        for (const id of ids) await this.#rs.flashcards.remove(folder, id);
        this.#showArrived();
        // A card saved since the listing was never removed from storage.
        // Keep it visible along with the group's name and study direction.
        this.#changeCards(ids.map((id) => [keyOf(folder, id), undefined]));
        if (this.cardsIn(group).length > 0) return;
        await this.#removeGroupName(folder);
        if (this.groupDirections[group] !== undefined) {
            await this.#changeGroupDirections({ [group]: undefined }).catch(() => {});
        }
    }

    /** Record a review of one direction of a card and store the rescheduled card. */
    async review(card: Flashcard, grade: Grade, now = new Date(), reverse = false): Promise<Flashcard> {
        const saved = await this.save(rate(card, grade, now, reverse), card.group);
        const entry: ReviewLogEntry = {
            at: now.toISOString(),
            cardId: card["@id"],
            group: card.group,
            rating: grade,
            state: stateOf(card, reverse)?.state ?? 0,
        };
        if (reverse) entry.reverse = true;
        // Whatever happens next, the review before this one can no longer be undone.
        this.#lastLogged = undefined;
        try {
            await this.#rs.flashcards.logReview(entry);
            this.#log = { ...this.#log, [logDay(entry)]: [...(this.#log[logDay(entry)] ?? []), entry] };
            this.#lastLogged = entry;
        } catch {
            // The log only feeds statistics; the review itself is saved.
        }
        return saved;
    }

    /**
     * Undo a review: put the card's scheduling back to how it was in
     * `before`, keeping any other edits made since (e.g. synced from another
     * device). A move keeps the card's id and creation time.
     */
    async undoReview(before: Flashcard, reverse = false): Promise<Flashcard> {
        let current = this.currentCard(before);
        if (!current || current.createdAt !== before.createdAt) {
            const matches = this.cards.filter(
                (card) => card["@id"] === before["@id"] && card.createdAt === before.createdAt,
            );
            current = matches.length === 1 ? matches[0] : undefined;
        }
        if (!current) throw new Error("This card was deleted, so its rating can't be undone.");
        const field = reverse ? "reverseReview" : "review";
        const { [field]: _review, reviewedCount: _count, reviewedAt: _at, ...rest } = current;
        const restored: Flashcard = { ...rest };
        if (before[field]) restored[field] = before[field];
        if (before.reviewedCount !== undefined) restored.reviewedCount = before.reviewedCount;
        if (before.reviewedAt) restored.reviewedAt = before.reviewedAt;
        // rate() drops the legacy v1 field; put it back too.
        if (before.familiarity !== undefined) restored.familiarity = before.familiarity;
        const saved = await this.save(restored, current.group);
        // Only the review made here is taken out of the log, not a later one synced from elsewhere.
        const undone = this.#lastLogged;
        if (undone?.cardId === before["@id"] && !undone.reverse === !reverse) {
            this.#lastLogged = undefined;
            try {
                await this.#rs.flashcards.unlogReview(undone);
                const day = (this.#log[logDay(undone)] ?? []).filter(
                    (e) => e.at !== undone.at || e.cardId !== undone.cardId || !e.reverse !== !undone.reverse,
                );
                this.#log = { ...this.#log, [logDay(undone)]: day };
            } catch {
                // As in review(): statistics only.
            }
        }
        return saved;
    }

    connect(userAddress: string): void {
        this.error = "";
        this.status = "connecting";
        try {
            this.#rs.connect(userAddress.trim());
        } catch (e) {
            this.status = "local";
            this.error = messageOf(e);
        }
    }

    disconnect(): void {
        this.#rs.disconnect();
    }

    reconnect(): void {
        this.error = "";
        this.#rs.reconnect();
    }

    /** Until settings have been saved to storage, the values this browser last used stay. */
    #applySettings(settings: AppSettings): void {
        // Remembered per browser so the limits are right before storage has loaded.
        if (settings.newCardsPerDay !== undefined) {
            this.#ownNewPerDay = true;
            this.newPerDay = parseNewPerDay(settings.newCardsPerDay);
            saveNewPerDay(this.newPerDay);
        }
        if (settings.cardsPerReview !== undefined) {
            this.cardsPerReview = parseCardsPerReview(settings.cardsPerReview);
            saveCardsPerReview(this.cardsPerReview);
        }
        if (settings.reminderTime !== undefined) this.reminderTime = parseReminderTime(settings.reminderTime);
        if (settings.quietFrom !== undefined) this.#quietFrom = parseReminderTime(settings.quietFrom, this.quietFrom);
        if (settings.reminderServer !== undefined) {
            this.reminderServer = parseReminderServer(settings.reminderServer) ?? DEFAULT_REMINDER_SERVER;
        }
        if (settings.direction !== undefined) this.direction = settings.direction;
        if (settings.groupDirections !== undefined) this.groupDirections = settings.groupDirections;
    }

    /** The new-card limit as older versions stored it, which counts only until the app has its own. */
    #applyLegacySettings(value: Settings["newCardsPerDay"]): void {
        if (this.#ownNewPerDay || value === undefined) return;
        this.newPerDay = parseNewPerDay(value);
        saveNewPerDay(this.newPerDay);
    }

    /**
     * Ask to sign in again if the connection was made before Rememorize had
     * its own folder. Checked a tick late: rs.js says `connected` just before
     * it records the scope a new sign-in granted, and replays its
     * scope-change event to late listeners even once it's resolved.
     */
    #checkAccess(): void {
        setTimeout(() => {
            if (!this.#rs.scopeChangeRequired || this.status !== "connected") return;
            this.status = "unauthorized";
            this.error = "Rememorize now keeps its settings in a folder of its own. Sign in again to give it access.";
        }, 0);
    }

    #applyAppChange(event: ChangeEvent): void {
        if (event.relativePath === SETTINGS_FILE) this.#applySettings(normalizeAppSettings(event.newValue));
    }

    #applyChange(event: ChangeEvent): void {
        const path = event.relativePath ?? "";
        if (path === SETTINGS_PATH) {
            this.#applyLegacySettings(normalizeSettings(event.newValue).newCardsPerDay);
            return;
        }
        if (path.startsWith(`${LOG_FOLDER}/`)) {
            this.#log = { ...this.#log, [path.slice(LOG_FOLDER.length + 1)]: normalizeReviewLog(event.newValue) };
            return;
        }
        const slash = path.indexOf("/");
        if (slash <= 0 || path.endsWith("/")) return;
        const group = path.slice(0, slash);
        const id = path.slice(slash + 1);
        if (id === GROUP_METADATA) {
            this.#applyGroupName(group, groupNameOf(event.newValue));
            return;
        }
        if (id.includes("/")) return;
        const card = event.newValue === undefined ? undefined : normalizeFlashcard(event.newValue);
        this.#arriving.set(keyOf(group, id), card && { ...card, group });
        if (!this.syncing) this.#showArrived();
        else this.#arrivingTimer ??= setTimeout(() => this.#showArrived(), 250);
    }

    /** Show the cards held back from a sync now: before anything that reads the cards to change them. */
    #showArrived(): void {
        this.#changeCards([]);
    }

    /** Add, replace or (with `undefined`) remove cards by key, after any that arrived by sync before them. */
    #changeCards(changes: [string, Flashcard | undefined][]): void {
        clearTimeout(this.#arrivingTimer);
        this.#arrivingTimer = undefined;
        if (!this.#arriving.size && !changes.length) return;
        const next = { ...this.#cards };
        const apply = (key: string, card: Flashcard | undefined, local: boolean) => {
            if (card) {
                this.#listing?.add(key);
                next[key] = card;
                this.#deleted.delete(key);
            } else {
                this.#listing?.delete(key);
                delete next[key];
                if (local && (this.syncing || this.#rs.remote?.connected)) this.#deleted.add(key);
            }
            this.#changedWhileLoading?.set(key, card);
            this.#counting?.set(key, card);
        };
        for (const [key, card] of this.#arriving) apply(key, card, false);
        this.#arriving.clear();
        for (const [key, card] of changes) apply(key, card, true);
        if (this.#listing) this.listed = this.#listing.size;
        this.#cards = next;
    }

    /**
     * Refuse while `folder` still lists cards that haven't arrived. Returns
     * the ids that are here (and any already deleted here).
     */
    async #requireArrived(folder: string, name: string): Promise<string[]> {
        const { ids, pending } = await folderListing(this.#rs, folder);
        if (pending.length > 0) {
            const waiting =
                pending.length === 1 ? "1 card hasn't arrived yet" : `${pending.length} cards haven't arrived yet`;
            throw new Error(`"${name}" is still syncing, so this has to wait. ${waiting}.`);
        }
        return ids;
    }

    #endSync(): void {
        this.syncing = false;
        this.#listing = undefined;
        this.#counting = undefined;
    }

    /** A listing taken halfway through a move or group delete may already include some of the changes. */
    #useListing(listed: Set<string>, changed: Map<string, Flashcard | undefined>): void {
        for (const [key, card] of changed) {
            if (card) listed.add(key);
            else listed.delete(key);
        }
        if (this.syncing) this.#listing = listed;
        this.listed = listed.size;
    }

    /** Count the cards the storage lists, as far as the cache knows. */
    async #countListed(): Promise<void> {
        if (this.#counting) return;
        const changed = new Map<string, Flashcard | undefined>();
        this.#counting = changed;
        try {
            const listed = await listedKeys(this.#rs, this.#deleted);
            if (this.#counting === changed) this.#useListing(listed, changed);
        } catch {
            // Only a progress count: the next sync request tries again.
        } finally {
            if (this.#counting === changed) {
                this.#counting = undefined;
                this.#countedAt = Date.now();
            }
        }
    }

    #onError(e: unknown): void {
        const name = typeof e === "object" && e !== null && "name" in e ? String(e.name) : "";
        if (name === "Unauthorized") {
            this.status = "unauthorized";
            this.error = "Your storage needs you to sign in again.";
            return;
        }
        if (name === "DiscoveryError") {
            this.status = "local";
            this.error = `Could not find a storage server for that address. ${messageOf(e)}`;
            return;
        }
        if (name === "SyncError") {
            // Usually transient (offline, server hiccup); sync retries on its own.
            this.#endSync();
            return;
        }
        if (this.status === "connecting") this.status = "local";
        this.error = messageOf(e);
    }
}

/** The log document an entry is stored in: its UTC day. */
const logDay = (entry: ReviewLogEntry) => entry.at.slice(0, 10);

function messageOf(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
}
