import Flashcards from "remotestorage-module-flashcards";
import RemoteStorage from "remotestoragejs";
import { beforeEach, describe, expect, it } from "vitest";
import { folderListing, listedKeys, readCards } from "./cache";
import type { RSWithModules } from "./rs";

let rs: RSWithModules;

beforeEach(async () => {
    rs = new RemoteStorage({ modules: [Flashcards] }) as RSWithModules;
    rs.access.claim("flashcards", "rw");
    rs.caching.enable("/flashcards/");
    await new Promise<void>((resolve) => rs.on("ready", () => resolve()));
});

// Group names are whatever people type, spaces and all.
const big = "A Frequency Dictionary of Czech";

type Nodes = Record<string, unknown>;
const setNodes = (nodes: Nodes) => (rs.local as unknown as { setNodes(n: Nodes): Promise<void> }).setNodes(nodes);
const getNodes = (paths: string[]) =>
    (rs.local as unknown as { getNodes(p: string[]): Promise<Record<string, Record<string, unknown>>> }).getNodes(
        paths,
    );

/** A card as sync leaves it in the cache once it has been fetched. */
const fetched = (group: string, id: string) => ({
    path: `/flashcards/${group}/${id}`,
    common: {
        revision: `rev-${id}`,
        timestamp: 1,
        contentType: "application/json",
        body: JSON.stringify({ "@id": id, "@type": "flashcard", frontText: id, backText: id, group }),
    },
});
/** A card the server lists that hasn't been fetched yet. */
const listedOnly = (group: string, id: string) => ({
    path: `/flashcards/${group}/${id}`,
    common: { timestamp: 1 },
    remote: { revision: `rev-${id}`, timestamp: 1 },
});

/**
 * The cache as rs.js leaves it partway through syncing a group that is new
 * to this device, when the folder above still held a change made here: the
 * group is listed as not here yet (`false`), and stays that way.
 */
async function arrivePartly(): Promise<void> {
    const root = (await getNodes(["/flashcards/"]))["/flashcards/"];
    const here = (root.local as { itemsMap: Record<string, boolean> }).itemsMap;
    await setNodes({
        "/flashcards/": {
            path: "/flashcards/",
            common: { revision: "r2", timestamp: 1, itemsMap: { ...here, [`${big}/`]: true } },
            local: { itemsMap: { ...here, [`${big}/`]: false } },
        },
        [`/flashcards/${big}/`]: {
            path: `/flashcards/${big}/`,
            common: { revision: "r1", timestamp: 1, itemsMap: { c1: true, c2: true, c3: true } },
        },
        [`/flashcards/${big}/c1`]: fetched(big, "c1"),
        [`/flashcards/${big}/c2`]: fetched(big, "c2"),
        [`/flashcards/${big}/c3`]: listedOnly(big, "c3"),
    });
}

describe("readCards", () => {
    it("reads the cards made here", async () => {
        const card = await rs.flashcards.store({ frontText: "pivo", backText: "beer", group: "Food & drink" });
        const { cards, listed } = await readCards(rs);
        expect([...cards.keys()]).toEqual([`Food & drink/${card["@id"]}`]);
        expect(cards.get(`Food & drink/${card["@id"]}`)).toEqual(card);
        expect(listed.size).toBe(1);
    });

    it("leaves out a card deleted here, and the review log", async () => {
        const card = await rs.flashcards.store({ frontText: "pivo", backText: "beer", group: "Food & drink" });
        await rs.flashcards.store({ frontText: "voda", backText: "water", group: "Food & drink" });
        await rs.flashcards.logReview({ at: "2026-01-01T10:00:00.000Z", cardId: card["@id"], rating: 3, state: 0 });
        await rs.flashcards.remove("Food & drink", card["@id"]);
        const { cards, listed } = await readCards(rs);
        expect([...cards.values()].map((c) => c.frontText)).toEqual(["voda"]);
        // Nor does it count as one still to arrive.
        expect(listed.size).toBe(1);
    });

    it("doesn't count a synced card deleted here as still to arrive", async () => {
        await setNodes({
            "/flashcards/": { path: "/flashcards/", common: { itemsMap: { [`${big}/`]: true } } },
            [`/flashcards/${big}/`]: { path: `/flashcards/${big}/`, common: { itemsMap: { c1: true, c2: true } } },
            [`/flashcards/${big}/c1`]: fetched(big, "c1"),
            [`/flashcards/${big}/c2`]: fetched(big, "c2"),
        });
        expect((await listedKeys(rs)).size).toBe(2);
        await rs.flashcards.remove(big, "c1");
        const { cards, listed } = await readCards(rs);
        expect([...cards.keys()]).toEqual([`${big}/c2`]);
        expect(listed.size).toBe(1);
        // A whole group deleted here goes too.
        await rs.flashcards.remove(big, "c2");
        expect(await readCards(rs)).toEqual({
            cards: new Map(),
            listed: new Set(),
            names: {},
            deleted: new Set([`${big}/c1`, `${big}/c2`]),
        });
    });

    it("leaves a pending delete out of a reopened library but counts a new download in the same folder", async () => {
        const path = `/flashcards/${big}/`;
        await setNodes({
            "/flashcards/": { path: "/flashcards/", common: { itemsMap: { [`${big}/`]: true } } },
            [path]: {
                path,
                common: { itemsMap: { gone: true, pending: true, here: true } },
                local: { itemsMap: { gone: false, pending: false, here: true } },
            },
            [`${path}gone`]: { ...fetched(big, "gone"), local: { body: false } },
            [`${path}pending`]: listedOnly(big, "pending"),
            [`${path}here`]: fetched(big, "here"),
        });
        const { cards, listed, deleted } = await readCards(rs);
        expect([...cards.keys()]).toEqual([`${big}/here`]);
        expect(listed.size).toBe(2);
        expect((await listedKeys(rs, deleted)).size).toBe(2);
    });

    it.each([false, true])("remembers an unlisted delete on reload, last card: %s", async (last) => {
        const path = `/flashcards/${big}/`;
        const ids = last ? ["gone"] : ["gone", "here"];
        await setNodes({
            "/": { path: "/", common: { itemsMap: { "flashcards/": true } } },
            "/flashcards/": { path: "/flashcards/", common: { itemsMap: { [`${big}/`]: true } } },
            [path]: { path, common: { itemsMap: Object.fromEntries(ids.map((id) => [id, true])) } },
            ...Object.fromEntries(ids.map((id) => [path + id, fetched(big, id)])),
        });
        await rs.local.delete(`${path}gone`, true);
        const { cards, listed, deleted } = await readCards(rs);
        expect(cards.size).toBe(ids.length - 1);
        expect(listed.size).toBe(ids.length - 1);
        // The refresh comes only after the app has reopened.
        if (last) {
            await rs.sync.handleResponse("/flashcards/", "get", {
                statusCode: 200,
                revision: "root2",
                body: { [`${big}/`]: { ETag: "r2" } },
            });
        }
        await rs.sync.handleResponse(path, "get", {
            statusCode: 200,
            revision: "r2",
            body: Object.fromEntries([...ids, "pending"].map((id) => [id, { ETag: `rev-${id}` }])),
        });
        expect((await listedKeys(rs, deleted)).size).toBe(ids.length);
    });

    it("finds the cards of a group that the cache's own listing leaves out", async () => {
        await rs.flashcards.store({ frontText: "pivo", backText: "beer", group: "Food & drink" });
        await arrivePartly();
        // What the app went by before: the group isn't there at all.
        expect(await rs.flashcards.listGroups(false)).toEqual(["Food & drink"]);
        expect(await rs.flashcards.getAll(false)).toHaveLength(1);

        const { cards, listed } = await readCards(rs);
        expect([...cards.values()].filter((c) => c.group === big).map((c) => c["@id"])).toEqual(["c1", "c2"]);
        expect(cards.size).toBe(3);
        // The one still to arrive counts towards the total.
        expect(listed.size).toBe(4);
        expect((await listedKeys(rs)).size).toBe(4);
    });

    it("tells cards that are here from ones still to arrive", async () => {
        await rs.flashcards.store({ frontText: "pivo", backText: "beer", group: "Food & drink" });
        await arrivePartly();
        expect(await folderListing(rs, big)).toEqual({ ids: ["c1", "c2", "c3"], pending: ["c3"] });
        expect(await folderListing(rs, "missing")).toEqual({ ids: [], pending: [] });
    });

    it("is empty before there is anything", async () => {
        expect(await readCards(rs)).toEqual({ cards: new Map(), listed: new Set(), names: {}, deleted: new Set() });
        expect((await listedKeys(rs)).size).toBe(0);
    });
});
