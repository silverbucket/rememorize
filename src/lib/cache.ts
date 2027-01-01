/**
 * Cards read straight from remoteStorage.js's local cache, not through its
 * folder listings.
 *
 * The listings can't be relied on to find what is in the cache. When a group
 * new to this device arrives while the folder above it still holds a change
 * made here (a card reviewed just before the app was closed is enough), rs.js
 * lists the group as not here yet and never corrects that. `getAll()` and
 * `getListing()` then skip the whole group, however many of its cards have
 * arrived: reopened partway through a big sync, the app showed none of them,
 * counted up from zero as more came in, and had no total to count towards.
 *
 * So the nodes are read themselves. A folder's node names everything in it,
 * arrived or not, and that takes three reads however many cards there are,
 * where `getAll()` takes one for every card.
 */
import { type Flashcard, LOG_FOLDER, normalizeFlashcard } from "remotestorage-module-flashcards";
import type { RSWithModules } from "./rs";

const ROOT = "/flashcards/";
export const GROUP_METADATA = ".group/metadata";

export function groupNameOf(value: unknown): string | undefined {
    if (typeof value !== "object" || value === null || !("name" in value)) return undefined;
    const { name } = value;
    if (typeof name === "string" && name && !name.includes("/")) return name;
}

/** One side of a cached node: what the server has (`common`), or a change made here (`local`). */
type Version = { body?: unknown; contentType?: string; itemsMap?: Record<string, unknown> };
type Node = { common?: Version; local?: Version };
type NodeStore = { getNodes(paths: string[]): Promise<Record<string, Node | undefined>> };

/**
 * Everything a folder holds: here already, or listed and still to be fetched.
 * Where changes were made here the folder has a listing of its own, which
 * leaves out what was deleted here and keeps, marked `false`, what the server
 * lists that hasn't arrived. Those are the ones rs.js's own listings hide.
 */
const itemsIn = (folder: Node | undefined): string[] =>
    Object.keys(folder?.local?.itemsMap ?? folder?.common?.itemsMap ?? {});

/** A document as it stands here: a change made here first, and nothing once it's deleted here. */
function bodyOf(node: Node | undefined): unknown {
    if (node?.local?.body === false) return undefined;
    const latest = node?.local?.body && node.local.contentType ? node.local : node?.common;
    if (!latest?.body || !latest.contentType) return undefined;
    if (typeof latest.body !== "string") return latest.body;
    try {
        return JSON.parse(latest.body);
    } catch {
        return undefined;
    }
}

/**
 * A listed card can be deleted or moved: its contents are here, or this
 * device already deleted it. One that is only listed would be fetched again
 * after a delete, which brings it back.
 */
function present(node: Node | undefined): boolean {
    if (!node) return false;
    if (node.local?.body === false) return true;
    return bodyOf(node) !== undefined;
}

/** Before the server refreshes a folder, local deletes are missing only from its local listing. */
function removedFrom(folder: Node | undefined): string[] {
    const local = folder?.local?.itemsMap;
    return local ? Object.keys(folder?.common?.itemsMap ?? {}).filter((name) => !Object.hasOwn(local, name)) : [];
}

/** On load, recover deletes even if the last card took the whole group out of the local listing. */
async function cardListing(store: NodeStore, deleted?: Set<string>) {
    const root = (await store.getNodes([ROOT]))[ROOT];
    const paths = (names: string[]) =>
        names.filter((name) => name.endsWith("/") && name !== `${LOG_FOLDER}/`).map((name) => ROOT + name);
    const folders = paths(itemsIn(root));
    const all = deleted ? [...folders, ...paths(removedFrom(root))] : folders;
    const groups = all.length ? await store.getNodes(all) : {};
    if (deleted) {
        for (const folder of all) {
            for (const id of removedFrom(groups[folder])) {
                if (!id.endsWith("/")) deleted.add(folder.slice(ROOT.length) + id);
            }
        }
    }
    const listed = new Set<string>();
    for (const folder of folders) {
        const prefix = folder.slice(ROOT.length);
        for (const id of itemsIn(groups[folder])) {
            if (!id.endsWith("/")) listed.add(prefix + id);
        }
    }
    return { folders, listed };
}

const storeOf = (rs: RSWithModules) => rs.local as unknown as NodeStore;

/**
 * A folder refreshed before a delete is pushed lists that card again with
 * the same flag as a new download. Use the known deletes to tell them apart
 * without fetching every card on each progress update.
 */
export async function listedKeys(rs: RSWithModules, deleted?: ReadonlySet<string>): Promise<Set<string>> {
    const { listed } = await cardListing(storeOf(rs));
    if (deleted) for (const key of deleted) listed.delete(key);
    return listed;
}

/** Cards in the cache, the full listing including downloads, and local deletes awaiting sync. */
export async function readCards(rs: RSWithModules): Promise<{
    cards: Map<string, Flashcard>;
    listed: Set<string>;
    names: Record<string, string>;
    deleted: Set<string>;
}> {
    const store = storeOf(rs);
    const deleted = new Set<string>();
    const { folders, listed } = await cardListing(store, deleted);
    const paths = Array.from(listed, (key) => ROOT + key);
    const metadata = folders.map((folder) => folder + GROUP_METADATA);
    const nodes = folders.length > 0 ? await store.getNodes([...paths, ...metadata]) : {};
    const names = Object.fromEntries(
        folders.flatMap((folder) => {
            const name = groupNameOf(bodyOf(nodes[folder + GROUP_METADATA]));
            return name === undefined ? [] : [[folder.slice(ROOT.length, -1), name]];
        }),
    );
    const cards = new Map<string, Flashcard>();
    for (const path of paths) {
        const key = path.slice(ROOT.length);
        if (nodes[path]?.local?.body === false) {
            deleted.add(key);
            listed.delete(key);
            continue;
        }
        const card = normalizeFlashcard(bodyOf(nodes[path]));
        if (!card) continue;
        cards.set(key, { ...card, group: key.slice(0, key.indexOf("/")) });
    }
    return { cards, listed, names, deleted };
}

/** All occupied ids, including downloads, without reading each card's contents. */
export async function listedCardIds(rs: RSWithModules, folder: string): Promise<string[]> {
    const path = `${ROOT}${folder}/`;
    const node = (await storeOf(rs).getNodes([path]))[path];
    return itemsIn(node).filter((name) => !name.endsWith("/"));
}

/**
 * Every card id a group's folder lists, and which of those are not here yet.
 *
 * A group deleted or merged before the missing ones arrive loses the cards
 * already here (that delete is pushed) and then downloads the rest again.
 */
export async function folderListing(rs: RSWithModules, folder: string): Promise<{ ids: string[]; pending: string[] }> {
    const store = storeOf(rs);
    const folderPath = `${ROOT}${folder}/`;
    const ids = await listedCardIds(rs, folder);
    if (ids.length === 0) return { ids, pending: [] };
    const paths = ids.map((id) => folderPath + id);
    const nodes = await store.getNodes(paths);
    const pending = ids.filter((id) => !present(nodes[folderPath + id]));
    return { ids, pending };
}
