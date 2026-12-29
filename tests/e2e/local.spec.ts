/**
 * Using the app without a storage account: everything is kept in the
 * browser and works offline.
 */
import { expect, test } from "@playwright/test";
import { buildApkg, CZECH } from "../anki-fixture";
import { acceptDialogs, addCard } from "./helpers";

test("empty state", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByText("No cards yet")).toBeVisible();
    await expect(page.getByRole("link", { name: /Saved locally/ })).toBeVisible();
});

for (const recovery of ["reload", "finish loading"]) {
    test(`saved cards can be reviewed after stalled startup: ${recovery}`, async ({ page }) => {
        await addCard(page, { front: "pivo", back: "beer", group: "Czech" });
        await page.addInitScript((allowReload) => {
            const open = IDBFactory.prototype.open;
            IDBFactory.prototype.open = function (name, version) {
                const request = open.call(this, name, version);
                if (name === "rs-check" && (!allowReload || !sessionStorage.getItem("test:stalled-storage"))) {
                    if (allowReload) sessionStorage.setItem("test:stalled-storage", "1");
                    const resumed = new Promise<void>((resolve) => {
                        window.addEventListener("test:storage-ready", () => resolve(), { once: true });
                    });
                    request.addEventListener("success", (event) => {
                        // Hold the availability check until storage recovers or the page reloads.
                        event.stopImmediatePropagation();
                        void resumed.then(() => request.onsuccess?.call(request, event));
                    });
                }
                return request;
            };
        }, recovery === "reload");
        await page.clock.install();
        await page.goto("/");
        await expect(page.getByText("Loading…")).toBeVisible();
        await page.clock.fastForward(15_000);
        await expect(page.getByRole("alert")).toHaveText("Your cards are taking too long to load.");
        await expect(page.getByText("Loading…")).toHaveCount(0);
        const reload = page.getByRole("button", { name: "Reload cards" });
        if (recovery === "reload") {
            await reload.click();
        } else {
            await page.evaluate(() => window.dispatchEvent(new Event("test:storage-ready")));
        }
        await expect(reload).toHaveCount(0);
        await page.getByRole("region", { name: "Today" }).getByRole("link", { name: "Review Czech" }).click();
        await expect(page.getByText("pivo", { exact: true })).toBeVisible();
    });
}

test("add cards, edit, move between groups, delete", async ({ page }) => {
    acceptDialogs(page);
    await page.goto("/#/new?group=Czech food");
    await page.getByLabel("Front", { exact: true }).fill("pivo");
    await page.getByLabel("Back", { exact: true }).fill("beer");
    await page.getByRole("button", { name: "Save & add another" }).click();
    await expect(page.getByLabel("Front", { exact: true })).toBeFocused();
    await expect(page.getByLabel("Front", { exact: true })).toHaveValue("");
    await expect(page.getByLabel("Group")).toHaveValue("Czech food");
    await page.getByLabel("Front", { exact: true }).fill("chléb");
    await page.getByLabel("Back", { exact: true }).fill("bread");
    await page.getByRole("button", { name: "Save", exact: true }).click();

    await expect(page.getByRole("heading", { name: "Czech food" })).toBeVisible();
    await expect(page.getByText("pivo")).toBeVisible();

    // Survives a reload (IndexedDB).
    await page.reload();
    await expect(page.getByText("chléb")).toBeVisible();

    // Moving a card to another group doesn't leave a copy behind.
    await page.getByText("chléb").click();
    await page.getByLabel("Group", { exact: true }).fill("Bakery");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Bakery" })).toBeVisible();
    await expect(page.getByText("chléb")).toBeVisible();
    await page.goto("/");
    await expect(page.locator(".groups li")).toHaveCount(2);
    await page.reload();
    await expect(page.locator(".groups li")).toHaveCount(2);

    // Delete a card, then a group.
    await page.goto("/#/group/Czech%20food");
    await page.getByText("pivo").click();
    await page.getByRole("button", { name: "Delete" }).click();
    await expect(page.getByText("No cards in this group.")).toBeVisible();
    await page.goto("/#/group/Bakery");
    await page.getByRole("button", { name: "Group settings" }).click();
    await page.getByRole("button", { name: "Delete group" }).click();
    await expect(page.getByText("No cards yet")).toBeVisible();
    await page.reload();
    await expect(page.getByText("No cards yet")).toBeVisible();
});

test("a group can be renamed, and renamed onto another group to merge them", async ({ page }) => {
    await addCard(page, { front: "pivo", back: "beer", group: "Nouns" });
    await addCard(page, { front: "pít", back: "to drink", group: "Verbs" });
    // Studied, to see that the schedule moves with the card.
    await page.goto("/#/review/Verbs");
    await page.getByRole("button", { name: /Show answer/ }).click();
    await page.getByRole("button", { name: /Easy/ }).click();
    await expect(page.getByText("Verbs done")).toBeVisible();

    await page.goto("/#/group/Nouns");
    // A group's name is in its settings, with the rest of what belongs to the group as a whole.
    await page.getByRole("button", { name: "Group settings" }).click();
    const settings = page.getByRole("dialog", { name: "Group settings" });
    await expect(settings.getByLabel("Name")).toHaveValue("Nouns");
    // Nothing to rename to yet.
    await expect(settings.getByRole("button", { name: "Rename", exact: true })).toBeDisabled();
    await settings.getByLabel("Name").fill("Czech");
    await settings.getByRole("button", { name: "Rename", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Czech" })).toBeVisible();
    await expect(page.locator(".cards li")).toHaveCount(1);

    // Onto a name that is taken, the cards join the ones already there.
    await page.goto("/#/group/Verbs");
    await page.getByRole("button", { name: "Group settings" }).click();
    await settings.getByLabel("Name").fill("Czech");
    await expect(page.getByText("“Czech” already has 1 card. The 1 card here will join it.")).toBeVisible();
    await settings.getByRole("button", { name: "Merge" }).click();
    await expect(page.getByRole("heading", { name: "Czech" })).toBeVisible();
    await expect(page.locator(".cards li")).toHaveCount(2);
    await expect(page.locator(".cards li").filter({ hasText: "pít" }).locator(".when")).toHaveText(/^in /);

    await page.goto("/");
    await expect(page.locator(".groups li")).toHaveCount(1);
    await page.reload();
    await expect(page.locator(".groups li")).toHaveCount(1);
    await expect(page.locator(".groups li")).toContainText("2 cards");
    // The reviews made before the merge are counted under the group the card is in now.
    await page.goto("/#/stats");
    const retention = page.locator("section", { has: page.getByRole("heading", { name: "Retention" }) });
    await expect(retention.getByRole("row", { name: "Czech" })).toContainText("100%");
    await expect(page.getByText("Verbs")).toHaveCount(0);
});

test("cards can be picked and moved to another group, a new one, and back", async ({ page }) => {
    await addCard(page, { front: "pivo", back: "beer", group: "Czech" });
    await addCard(page, { front: "voda", back: "water", group: "Czech" });
    await addCard(page, { front: "chléb", back: "bread", group: "Czech" });
    await addCard(page, { front: "pít", back: "to drink", group: "Verbs" });
    // Studied, to see that the schedule moves with the card.
    await page.goto("/#/review/Czech");
    await page.getByRole("button", { name: /Show answer/ }).click();
    await page.getByRole("button", { name: /Easy/ }).click();

    await page.goto("/#/group/Czech");
    await page.getByRole("button", { name: "Select", exact: true }).click();
    const bar = page.getByRole("toolbar", { name: "Selected cards" });
    await expect(bar).toContainText("Select cards");
    await expect(bar.getByRole("button", { name: "Move to…" })).toBeDisabled();
    // A tap on a row picks it instead of opening it.
    await page.locator(".cards li").filter({ hasText: "pivo" }).click();
    await page.locator(".cards li").filter({ hasText: "voda" }).click();
    await expect(page).toHaveURL(/#\/group\/Czech$/);
    await expect(bar).toContainText("2 selected");
    await bar.getByRole("button", { name: "Move to…" }).click();

    const dialog = page.getByRole("dialog", { name: "Move 2 cards" });
    // The group they're in isn't offered.
    await expect(dialog.getByRole("button", { name: /Czech/ })).toHaveCount(0);
    await dialog.getByRole("button", { name: /Verbs/ }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("status").filter({ hasText: "Moved 2 cards to Verbs" })).toBeVisible();
    await expect(page.locator(".cards li")).toHaveCount(1);

    // Undo puts them back.
    await page.getByRole("button", { name: "Undo" }).click();
    await expect(page.locator(".cards li")).toHaveCount(3);

    // Select all, then none, then a range with shift-click.
    await page.getByRole("button", { name: "Select", exact: true }).click();
    await bar.getByRole("button", { name: "Select all" }).click();
    await expect(bar).toContainText("3 selected");
    await bar.getByRole("button", { name: "Select none" }).click();
    await expect(bar).toContainText("Select cards");
    await page.locator(".cards li").filter({ hasText: "chléb" }).click();
    await page
        .locator(".cards li")
        .filter({ hasText: "voda" })
        .click({ modifiers: ["Shift"] });
    await expect(page.locator(".cards li").filter({ hasText: "pivo" }).getByRole("button")).toHaveAttribute(
        "aria-pressed",
        "true",
    );
    await expect(bar).toContainText("3 selected");
    // To a new group, named in the dialog.
    await bar.getByRole("button", { name: "Move to…" }).click();
    await page.getByLabel("Move to group").fill("Food");
    await page.getByRole("button", { name: "New group “Food”" }).click();
    await expect(page.getByText("No cards in this group.")).toBeVisible();
    // With no cards left here, focus goes to where they went.
    await expect(page.getByRole("status").getByRole("link", { name: "Food" })).toBeFocused();
    await page.getByRole("status").getByRole("link", { name: "Food" }).click();
    await expect(page.getByRole("heading", { name: "Food" })).toBeVisible();
    await expect(page.locator(".cards li")).toHaveCount(3);
    await expect(page.locator(".cards li .when").filter({ hasText: /^in / })).toHaveCount(1);
    // The note came along, and can still undo; then the move is made again.
    await page.getByRole("button", { name: "Undo" }).click();
    await expect(page.getByText("No cards in this group.")).toBeVisible();
    await page.goBack();
    await expect(page.locator(".cards li")).toHaveCount(3);
    await page.getByRole("button", { name: "Select", exact: true }).click();
    await bar.getByRole("button", { name: "Select all" }).click();
    await bar.getByRole("button", { name: "Move to…" }).click();
    await page.getByLabel("Move to group").fill("Food");
    await page.getByLabel("Move to group").press("Enter");
    await expect(page.getByRole("status").filter({ hasText: "Moved 3 cards to Food" })).toBeVisible();

    // From the page of every card, picked across groups; Enter takes the group typed.
    await page.goto("/#/cards");
    await page.getByRole("button", { name: "Select", exact: true }).click();
    await page.locator(".cards li").filter({ hasText: "pít" }).click();
    await page.locator(".cards li").filter({ hasText: "chléb" }).click();
    await bar.getByRole("button", { name: "Move to…" }).click();
    await page.getByLabel("Move to group").fill("Verbs");
    await page.getByLabel("Move to group").press("Enter");
    await expect(page.getByRole("status").filter({ hasText: "Moved 1 card to Verbs" })).toBeVisible();

    await page.reload();
    await page.goto("/");
    await expect(page.locator(".groups li")).toHaveCount(2);
    await expect(page.locator(".groups li").filter({ hasText: "Verbs" })).toContainText("2 cards");
    await expect(page.locator(".groups li").filter({ hasText: "Food" })).toContainText("2 cards");
});

test("Escape leaves picking, and closes the move dialog first", async ({ page }) => {
    await addCard(page, { front: "pivo", back: "beer", group: "Czech" });
    await page.goto("/#/group/Czech");
    await page.getByRole("button", { name: "Select", exact: true }).click();
    await page.locator(".cards li").first().click();
    await page.getByRole("button", { name: "Move to…" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toBeHidden();
    await expect(page.getByRole("toolbar", { name: "Selected cards" })).toContainText("1 selected");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("toolbar", { name: "Selected cards" })).toBeHidden();
    // Focus goes back to the button that started picking.
    await expect(page.getByRole("button", { name: "Select", exact: true })).toBeFocused();
    await page.locator(".cards li").first().click();
    await expect(page.getByRole("heading", { name: "Edit card" })).toBeVisible();
});

test("views narrow the cards, in a group and across all of them, and can be reviewed", async ({ page }) => {
    const DAY = 24 * 60 * 60 * 1000;
    const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
    const card = (id: string, frontText: string, backText: string, group: string) => ({
        "@id": id,
        "@type": "flashcard",
        frontText,
        backText,
        group,
        createdAt: ago(30),
        updatedAt: ago(30),
    });
    const cards = [
        // Studied, and due again since yesterday: in a review of the group, but not of its cards not started.
        {
            ...card("pes", "pes", "dog", "Animals"),
            review: {
                algorithm: "FSRS-7",
                due: ago(1),
                stability: 3,
                difficulty: 5,
                scheduledDays: 3,
                reps: 2,
                lapses: 0,
                state: 2,
                lastReview: ago(4),
                firstReview: ago(10),
            },
        },
        card("kocka", "kočka", "cat", "Animals"),
        card("kun", "kůň", "horse", "Animals"),
        card("voda", "voda", "water", "Drinks"),
    ];
    await page.goto("/#/import");
    await page.getByLabel("File").setInputFiles({
        name: "cards.json",
        mimeType: "application/json",
        buffer: Buffer.from(JSON.stringify(cards)),
    });
    await page.getByRole("button", { name: "Import 4 cards" }).click();
    await expect(page.locator(".groups li")).toHaveCount(2);

    await page.goto("/#/group/Animals");
    await expect(page.getByRole("link", { name: "Review 3 cards" })).toBeVisible();
    const views = page.getByRole("navigation", { name: "Views" });
    // Views with no cards in them aren't offered.
    await expect(views.getByRole("link")).toHaveText(["All 3", "Not started 2", "Learning 1"]);
    await views.getByRole("link", { name: "Learning" }).click();
    await expect(page.locator(".cards li")).toHaveCount(1);
    await expect(page.locator(".cards li")).toContainText("pes");
    await expect(views.getByRole("link", { name: "Learning" })).toHaveAttribute("aria-current", "page");
    // The view is part of the address, so it survives a reload.
    await page.reload();
    await expect(page.locator(".cards li")).toHaveCount(1);

    // A view's review keeps to the cards in it.
    await views.getByRole("link", { name: "Not started" }).click();
    await expect(page.locator(".cards li")).toHaveCount(2);
    await page.getByRole("link", { name: "Review 2 cards" }).click();
    await expect(page.getByRole("heading", { name: "Review: Animals · Not started" })).toBeVisible();
    await expect(page.getByText("2 cards left")).toBeVisible();
    await page.getByRole("link", { name: "End review" }).click();
    await expect(views.getByRole("link", { name: "Not started" })).toHaveAttribute("aria-current", "page");

    // The home page leads to every card in one list, where the same views run across the groups.
    await page.goto("/");
    await page.getByRole("link", { name: /All cards/ }).click();
    await expect(page.getByRole("heading", { name: "All cards" })).toBeVisible();
    await expect(views.getByRole("link")).toHaveText(["All 4", "Not started 3", "Learning 1"]);
    await views.getByRole("link", { name: "Not started" }).click();
    await expect(page.getByRole("heading", { name: "All cards" })).toBeVisible();
    await expect(page.locator(".cards li")).toHaveCount(3);
    await expect(page.locator(".cards li").filter({ hasText: "voda" })).toContainText("Drinks");
    await views.getByRole("link", { name: "All" }).click();
    await expect(page.locator(".cards li")).toHaveCount(4);
    // Reviewing them together is offered here, and each card then says which group it is from.
    await page.getByRole("link", { name: "Review 4 together" }).click();
    await expect(page.locator(".card .tag")).toHaveText("Animals");
    await page.getByRole("link", { name: "End review" }).click();
    await expect(page.getByRole("heading", { name: "All cards" })).toBeVisible();
});

test("review session schedules cards", async ({ page }) => {
    await addCard(page, { front: "pes", back: "dog", group: "Animals", hint: "barks", extra: "Pes štěká." });
    await addCard(page, { front: "kočka", back: "cat", group: "Animals" });
    await page.goto("/");
    await page.locator(".today").getByRole("link", { name: "Review Animals, 2 cards" }).click();
    await expect(page.getByText("2 cards left")).toBeVisible();

    // Cards come in creation order; the first one has a hint.
    await expect(page.locator(".side.front")).toHaveText("pes");
    await page.getByRole("button", { name: "Show hint" }).click();
    await expect(page.getByText("barks")).toBeVisible();
    await expect(page.getByText("Pes štěká.")).toHaveCount(0);
    await page.getByRole("button", { name: /Show answer/ }).click();
    await expect(page.locator(".side.back")).toHaveText("dog");
    // The extra comes with the answer.
    await expect(page.locator(".extra")).toHaveText("Pes štěká.");
    // Each grade shows the interval it would give.
    for (const grade of ["Again", "Hard", "Good", "Easy"]) {
        await expect(page.getByRole("button", { name: new RegExp(grade) })).toContainText(/\d|<1m/);
    }
    await page.getByRole("button", { name: /Easy/ }).click();

    await expect(page.getByText("1 card left")).toBeVisible();
    await page.getByRole("button", { name: /Show answer/ }).click();
    await page.getByRole("button", { name: /Good/ }).click();
    await expect(page.getByText("All caught up for today")).toBeVisible();

    await page.goto("/");
    await expect(page.getByText("You're all caught up")).toBeVisible();
    await expect(page.getByRole("link", { name: /^Review / })).toHaveCount(0);
    await page.goto("/#/group/Animals");
    await expect(page.locator(".when").first()).toHaveText(/^in /);
});

test("a card answered Again comes back before the review ends, and one answered Hard doesn't", async ({ page }) => {
    // Start at local noon so the next learning step is always due later today.
    await page.clock.install({ time: new Date(2026, 0, 15, 12) });
    await addCard(page, { front: "pes", back: "dog", group: "Animals" });
    await addCard(page, { front: "kočka", back: "cat", group: "Animals" });
    await page.goto("/#/review");
    await page.getByRole("button", { name: /Show answer/ }).click();
    await page.getByRole("button", { name: /Again/ }).click();

    // It leaves: the other card is next. With nothing else left, it comes back rather than ending the review.
    await expect(page.locator(".side.front")).toHaveText("kočka");
    await page.getByRole("button", { name: /Show answer/ }).click();
    await page.getByRole("button", { name: /Easy/ }).click();
    await expect(page.locator(".side.front")).toHaveText("pes");

    // Still wrong, and nothing else left: it comes straight back, until it is remembered.
    await page.getByRole("button", { name: /Show answer/ }).click();
    await page.getByRole("button", { name: /Again/ }).click();
    await expect(page.getByRole("button", { name: /Show answer/ })).toBeVisible();
    await expect(page.locator(".side.front")).toHaveText("pes");

    // Hard: remembered, so it keeps its schedule and the review is done. Its next step is minutes away,
    // so the day isn't over: caught up for now, and it says when to come back.
    await page.getByRole("button", { name: /Show answer/ }).click();
    await page.getByRole("button", { name: /Hard/ }).click();
    await expect(page.getByText("All caught up for now")).toBeVisible();
    await expect(page.getByText(/The next review is in \d+\sminutes?\./)).toBeVisible();
});

test("undo the last rating", async ({ page, isMobile }) => {
    await addCard(page, { front: "pes", back: "dog", group: "Animals" });
    await addCard(page, { front: "kočka", back: "cat", group: "Animals" });
    await page.goto("/#/review");
    await expect(page.getByRole("button", { name: /Undo/ })).toHaveCount(0);

    await page.getByRole("button", { name: /Show answer/ }).click();
    await page.getByRole("button", { name: /Easy/ }).click();
    await expect(page.getByText("1 card left")).toBeVisible();

    // Undo puts the card back at the front, question side up.
    await page.getByRole("button", { name: /Undo/ }).click();
    await expect(page.getByText("2 cards left")).toBeVisible();
    await expect(page.locator(".side.front")).toHaveText("pes");
    await expect(page.locator(".side.back")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Undo/ })).toHaveCount(0);

    // The undone rating isn't stored: both cards are still due.
    await page.goto("/");
    await expect(page.locator(".today").getByRole("link", { name: "Review Animals, 2 cards" })).toBeVisible();

    if (!isMobile) {
        await page.goto("/#/review");
        await page.keyboard.press("Space");
        await page.keyboard.press("3");
        await expect(page.getByText("1 card left")).toBeVisible();

        // Enter on a focused Undo button undoes instead of revealing the next answer.
        await page.getByRole("button", { name: /Undo/ }).focus();
        await page.keyboard.press("Enter");
        await expect(page.getByText("2 cards left")).toBeVisible();
        await expect(page.locator(".side.back")).toHaveCount(0);
        await page.keyboard.press("Space");
        await page.keyboard.press("3");
        await expect(page.getByText("1 card left")).toBeVisible();
        await page.keyboard.press("Space");
        await page.keyboard.press("3");
        await expect(page.getByText("All caught up for today")).toBeVisible();
        await page.keyboard.press("u");
        await expect(page.getByText("1 card left")).toBeVisible();
        await expect(page.locator(".side.front")).toHaveText("kočka");
    }
});

test("keyboard review", async ({ page, isMobile }) => {
    test.skip(isMobile, "keyboard shortcuts are a desktop feature");
    await addCard(page, { front: "voda", back: "water", group: "Drinks" });
    await page.goto("/#/review");
    await page.keyboard.press("Space");
    await expect(page.locator(".side.back")).toHaveText("water");
    await page.keyboard.press("4");
    await expect(page.getByText("All caught up for today")).toBeVisible();
});

test("works offline once loaded", async ({ page, context }) => {
    await addCard(page, { front: "chléb", back: "bread", group: "Bakery" });
    await page.evaluate(async () => {
        await navigator.serviceWorker.ready;
    });
    // The first load may not be controlled by the SW yet.
    await page.reload();
    await context.setOffline(true);
    await page.goto("/#/group/Bakery");
    await page.reload();
    await expect(page.getByText("chléb")).toBeVisible();
    await addCard(page, { front: "rohlík", back: "roll", group: "Bakery" });
    await expect(page.getByText("rohlík")).toBeVisible();
    await context.setOffline(false);
});

test("unknown card shows a message", async ({ page }) => {
    await page.goto("/#/card/nope/missing");
    await expect(page.getByText("This card doesn't exist.")).toBeVisible();
});

test("storage address that can't be discovered shows an error", async ({ page }) => {
    await page.goto("/#/account");
    await page.getByLabel("Connect your storage").fill("nobody@nonexistent.invalid");
    await page.getByRole("button", { name: "Connect" }).click();
    await expect(page.getByRole("alert")).toContainText("Could not find a storage server", { timeout: 20_000 });
    await expect(page.getByRole("button", { name: "Connect" })).toBeEnabled();
});

test("daily limit on new cards", async ({ page }) => {
    for (const [front, back] of [
        ["jedna", "one"],
        ["dva", "two"],
        ["tři", "three"],
    ]) {
        await addCard(page, { front, back, group: "Numbers" });
    }
    await page.goto("/#/account");
    await expect(page.getByLabel("New cards per day")).toHaveValue("20");
    await page.getByLabel("New cards per day").fill("2");
    await page.getByLabel("New cards per day").press("Enter");
    await page.getByLabel("New cards per day").blur();

    // The group says why its review is shorter than its count of new cards.
    await page.goto("/#/group/Numbers");
    await expect(page.getByText("3 cards, 2 to start today, 3 not started")).toBeVisible();
    await expect(
        page.getByText("More new cards wait for another day. The daily limit is 2 new cards across all groups."),
    ).toBeVisible();

    await page.goto("/");
    const start = page.locator(".today").getByRole("link", { name: /^Review Numbers/ });
    await expect(start).toHaveAccessibleName("Review Numbers, 2 cards");
    await start.click();
    for (let i = 0; i < 2; i++) {
        await page.getByRole("button", { name: /Show answer/ }).click();
        await page.getByRole("button", { name: /Easy/ }).click();
    }
    await expect(page.getByText("All caught up for today")).toBeVisible();
    await expect(page.getByText("You've reached today's limit of 2 new cards.")).toBeVisible();
    // Don't claim the next card is months away while a new one is waiting.
    await expect(page.getByText(/Next card is due/)).toHaveCount(0);

    await page.getByRole("link", { name: "Back to your cards" }).click();
    await page.getByRole("link", { name: /^Numbers/ }).click();
    await expect(
        page.getByText("No more new cards today. The daily limit is 2 new cards across all groups."),
    ).toBeVisible();

    // The setting is remembered, and today's count shows.
    await page.reload();
    await page.goto("/#/account");
    await expect(page.getByLabel("New cards per day")).toHaveValue("2");
    await expect(page.getByText("2 started today")).toBeVisible();

    // Raising the limit makes the waiting card available straight away.
    await page.getByLabel("New cards per day").fill("5");
    await page.getByLabel("New cards per day").blur();
    await page.goto("/");
    await expect(start).toHaveAccessibleName("Review Numbers, 1 card");
});

test("extra study past the daily limit", async ({ page }) => {
    for (const [front, back] of [
        ["jedna", "one"],
        ["dva", "two"],
        ["tři", "three"],
    ]) {
        await addCard(page, { front, back, group: "Numbers" });
    }
    await page.goto("/#/account");
    await page.getByLabel("New cards per day").fill("2");
    await page.getByLabel("New cards per day").blur();
    await page.goto("/");
    await page
        .locator(".today")
        .getByRole("link", { name: /^Review Numbers/ })
        .click();
    for (let i = 0; i < 2; i++) {
        await page.getByRole("button", { name: /Show answer/ }).click();
        await page.getByRole("button", { name: /Easy/ }).click();
    }
    // Today's are done. More can be studied on purpose, but leaving stays the main way on.
    await expect(page.getByRole("link", { name: "Back to your cards" })).toHaveClass(/primary/);
    await expect(page.getByRole("link", { name: "Study 1 extra card" })).toBeVisible();
    await page.goto("/");
    await expect(page.getByText("1 card not started yet: more start tomorrow, or study extra now.")).toBeVisible();
    await expect(page.getByRole("link", { name: "Study extra cards in Numbers" })).toBeVisible();

    // The group offers it too, and it opens a review of its own that a reload keeps.
    await page.goto("/#/group/Numbers");
    await page.getByRole("link", { name: "Study extra" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(/Numbers · Extra$/);
    await page.reload();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(/Numbers · Extra$/);
    // Only the card held back by the limit: the others were studied today, so they aren't brought back.
    await expect(page.getByText("1 card left")).toBeVisible();
    await expect(page.locator(".side.front")).toHaveText("tři");
    await page.getByRole("button", { name: /Show answer/ }).click();
    await page.getByRole("button", { name: /Easy/ }).click();
    await expect(page.getByText("Extra study done")).toBeVisible();
    await expect(page.getByRole("button", { name: /^Study/ })).toHaveCount(0);
    await page.goto("/");
    await expect(page.getByRole("link", { name: "Study extra cards in Numbers" })).toHaveCount(0);
});

test("reviews of a few cards at a time, and the home page counts new cards apart", async ({ page }) => {
    for (const [front, back] of [
        ["jedna", "one"],
        ["dva", "two"],
        ["tři", "three"],
    ]) {
        await addCard(page, { front, back, group: "Numbers" });
    }
    await page.goto("/");
    await expect(page.locator(".today .headline")).toHaveText("3 cards ready to review");
    await expect(page.getByText("3 new cards in Numbers")).toBeVisible();

    await page.goto("/#/account");
    await expect(page.getByLabel("Cards per review")).toHaveValue("");
    await page.getByLabel("Cards per review").fill("2");
    await page.getByLabel("Cards per review").blur();

    await page.goto("/#/group/Numbers");
    await expect(page.getByText("3 ready to review, 2 at a time: the review size is 2.")).toBeVisible();
    await page.goto("/");
    // Everything due is still counted; only the review is smaller.
    await expect(page.locator(".today .headline")).toHaveText("3 cards ready to review");
    await expect(page.getByText("3 new cards in Numbers, 2 at a time")).toBeVisible();
    await page.locator(".today").getByRole("link", { name: "Review Numbers, 2 cards" }).click();
    for (let i = 0; i < 2; i++) {
        await page.getByRole("button", { name: /Show answer/ }).click();
        await page.getByRole("button", { name: /Easy/ }).click();
    }
    await expect(page.getByText("1 more card is due.")).toBeVisible();
    // The next review starts straight away.
    await page.getByRole("button", { name: "Review 1 more card" }).click();
    await page.getByRole("button", { name: /Show answer/ }).click();
    await page.getByRole("button", { name: /Easy/ }).click();
    await expect(page.locator(".summary div").filter({ hasText: "Reviewed" }).locator("dd")).toHaveText("1");
    await expect(page.getByRole("button", { name: /more card/ })).toHaveCount(0);

    // Clearing the field turns the limit off again.
    await page.reload();
    await page.goto("/#/account");
    await expect(page.getByLabel("Cards per review")).toHaveValue("2");
    await page.getByLabel("Cards per review").fill("");
    await page.getByLabel("Cards per review").blur();
    await expect(page.getByLabel("Cards per review")).toHaveValue("");
});

test("cards can be studied back → front, or both ways", async ({ page }) => {
    // Back → front only.
    await page.goto("/#/new?group=Drinks");
    await page.getByLabel("Front", { exact: true }).fill("pivo");
    await page.getByLabel("Back", { exact: true }).fill("beer");
    await page.getByLabel("Front hint").fill("Dám si pivo.");
    await page.getByLabel("Back hint").fill("I'll have a beer.");
    await page.getByLabel("Study direction").selectOption("Back → front");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByTitle("Studied back → front")).toBeVisible();

    await page.getByRole("link", { name: "Review 1 card" }).click();
    await expect(page.getByText("Back → front")).toBeVisible();
    await expect(page.locator(".side.front")).toHaveText("beer");
    // Each side has its own hint: the one offered is the question's, here the back's.
    await page.getByRole("button", { name: "Show hint" }).click();
    await expect(page.locator(".asked .hint")).toHaveText("I'll have a beer.");
    await expect(page.getByText("Dám si pivo.")).toHaveCount(0);
    await page.getByRole("button", { name: /Show answer/ }).click();
    await expect(page.locator(".side.back")).toHaveText("pivo");
    // The answer comes with its own hint, and the question keeps the one it had.
    await expect(page.locator(".told .hint")).toHaveText("Dám si pivo.");
    await expect(page.locator(".asked .hint")).toHaveText("I'll have a beer.");
    await page.getByRole("button", { name: /Easy/ }).click();
    await expect(page.getByText("All caught up for today")).toBeVisible();

    // Undo works on the reversed schedule.
    await page.getByRole("button", { name: /Undo/ }).click();
    await expect(page.locator(".side.front")).toHaveText("beer");
    await page.getByRole("button", { name: /Show answer/ }).click();
    await page.getByRole("button", { name: /Easy/ }).click();
    await page.goto("/#/group/Drinks");
    await expect(page.locator(".when")).toHaveText(/^in /);

    // Switch it to both ways: front → back is new, and waits until tomorrow
    // because the other direction was just reviewed.
    await page.getByText("pivo").click();
    await expect(page.getByLabel("Study direction")).toHaveValue("reverse");
    await page.getByLabel("Study direction").selectOption("Both ways");
    await expect(page.getByText("Each direction has its own schedule.")).toBeVisible();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByTitle("Studied both ways")).toBeVisible();
    await expect(page.locator(".when")).toHaveText("tomorrow");
    await expect(page.getByRole("link", { name: /Review \d+\scards?/ })).toHaveCount(0);

    // A new card studied both ways shows one direction today: front → back.
    await page.goto("/#/new?group=Drinks");
    await page.getByLabel("Front", { exact: true }).fill("voda");
    await page.getByLabel("Back", { exact: true }).fill("water");
    await page.getByLabel("Study direction").selectOption("both");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("link", { name: "Review 1 card" }).click();
    await expect(page.locator(".side.front")).toHaveText("voda");
    await expect(page.getByText("Back → front")).toHaveCount(0);
    await page.getByRole("button", { name: /Show answer/ }).click();
    await page.getByRole("button", { name: /Easy/ }).click();
    await expect(page.getByText("All caught up for today")).toBeVisible();
    // The other direction of both cards is next, not the months-away reviews.
    await expect(page.getByText("2 cards held until tomorrow")).toBeVisible();
    await expect(page.getByText(/Next card is due/)).toHaveCount(0);

    // The editor shows a schedule for each direction, after a reload too.
    await page.goto("/#/group/Drinks");
    await page.reload();
    await page.getByText("voda").click();
    // Its schedule has a row for each direction: one studied today, one not yet.
    await expect(page.getByRole("row", { name: /Front → back/ })).toContainText(/in \d+/);
    await expect(page.getByRole("row", { name: /Back → front/ })).toContainText("not started");
});

test("new cards take a direction from the settings or their group, and many cards change at once", async ({ page }) => {
    // The settings' direction is what a new card starts with.
    await page.goto("/#/account");
    await page.getByLabel("Default study direction", { exact: true }).selectOption("Both ways");
    await page.goto("/#/new?group=Czech");
    await expect(page.getByLabel("Study direction")).toHaveValue("both");
    await page.getByLabel("Front", { exact: true }).fill("pivo");
    await page.getByLabel("Back", { exact: true }).fill("beer");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Czech" })).toBeVisible();
    // One card can still be studied another way.
    await page.goto("/#/new?group=Czech");
    await page.getByLabel("Front", { exact: true }).fill("voda");
    await page.getByLabel("Back", { exact: true }).fill("water");
    await page.getByLabel("Study direction").selectOption("Front → back");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByTitle("Studied both ways")).toHaveCount(1);

    // A group's own direction, offered to the cards already in it.
    await page.getByRole("button", { name: "Group settings" }).click();
    const own = page.getByLabel("Default study direction");
    await expect(own).toHaveValue("");
    await own.selectOption("Back → front");
    const offer = page.getByRole("status").filter({ hasText: "Study the 2 cards already here back → front too?" });
    await offer.getByRole("button", { name: "Change both" }).click();
    await expect(page.getByTitle("Studied back → front")).toHaveCount(2);
    await expect(page.getByRole("status").filter({ hasText: "2 cards now studied back → front" })).toBeVisible();
    // Undo gives each card back the direction it had.
    await page.getByRole("button", { name: "Undo" }).click();
    await expect(page.getByTitle("Studied both ways")).toHaveCount(1);
    await expect(page.getByTitle("Studied back → front")).toHaveCount(0);

    // New cards in the group take its direction, from the group page and after a reload.
    await page.reload();
    await page.getByRole("button", { name: "Group settings" }).click();
    await expect(own).toHaveValue("reverse");
    await page.keyboard.press("Escape");
    await page.getByRole("link", { name: "Add card" }).click();
    await expect(page.getByLabel("Study direction")).toHaveValue("reverse");
    // Typed into another group, it's that group's (here the settings') direction.
    await page.getByLabel("Group", { exact: true }).fill("Capitals");
    await expect(page.getByLabel("Study direction")).toHaveValue("both");
    // Left blank, the card goes in "default", so it's that group's direction.
    await page.getByLabel("Group", { exact: true }).fill("");
    await page.getByLabel("Front", { exact: true }).fill("ahoj");
    await page.getByLabel("Back", { exact: true }).fill("hi");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("heading", { name: "default" })).toBeVisible();
    await page.getByRole("button", { name: "Group settings" }).click();
    await own.selectOption("Back → front");
    // The one card here is offered the change; left as it is.
    await page.getByRole("button", { name: "Keep as they are" }).click();
    await page.getByRole("button", { name: "Close" }).click();
    await page.getByRole("link", { name: "Add card" }).click();
    await page.getByLabel("Group", { exact: true }).fill("");
    await expect(page.getByLabel("Study direction")).toHaveValue("reverse");

    // Picked cards change direction together.
    await page.goto("/#/group/Czech");
    await page.getByRole("button", { name: "Select", exact: true }).click();
    const bar = page.getByRole("toolbar", { name: "Selected cards" });
    await bar.getByRole("button", { name: "Select all" }).click();
    await bar.getByRole("button", { name: "Direction…" }).click();
    const dialog = page.getByRole("dialog", { name: "Study 2 cards" });
    await dialog.getByRole("button", { name: /Front → back/ }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("status").filter({ hasText: "1 card now studied front → back" })).toBeVisible();
    await expect(page.locator(".direction")).toHaveCount(0);
});

test("statistics follow reviews", async ({ page }) => {
    const tile = (label: string) => page.locator(".tile").filter({ hasText: label }).locator("dd");
    await addCard(page, { front: "pes", back: "dog", group: "Animals" });
    await addCard(page, { front: "kočka", back: "cat", group: "Animals" });
    await page.goto("/");
    await page.getByRole("link", { name: "Stats" }).click();
    await expect(page.getByText("No reviews recorded yet.")).toBeVisible();
    await expect(tile("Reviews today")).toHaveText("0");

    await page.goto("/#/review");
    await page.getByRole("button", { name: /Show answer/ }).click();
    await page.getByRole("button", { name: /Easy/ }).click();
    await page.getByRole("button", { name: /Show answer/ }).click();
    await page.getByRole("button", { name: /Good/ }).click();
    await expect(page.getByText("All caught up for today")).toBeVisible();

    // An undone rating isn't counted.
    await page.getByRole("button", { name: /Undo/ }).click();
    await expect(page.getByText("1 card left")).toBeVisible();
    await page.goto("/#/stats");
    await expect(tile("Reviews today")).toHaveText("1");
    await expect(tile("Retention")).toHaveText("100%");

    await page.goto("/#/review");
    await page.getByRole("button", { name: /Show answer/ }).click();
    await page.getByRole("button", { name: /Again/ }).click();
    // Saved, and the card comes round again, its answer hidden.
    await expect(page.getByRole("button", { name: /Show answer/ })).toBeVisible();

    // Recorded, and still there after a reload.
    await page.goto("/#/stats");
    await page.reload();
    await expect(tile("Reviews today")).toHaveText("2");
    await expect(tile("Day streak")).toHaveText("1");
    await expect(tile("Retention")).toHaveText("50%");
    await expect(page.locator(".day.today.l4")).toBeVisible();
    await expect(page.getByRole("row", { name: /Animals/ })).toContainText("50%");
    await expect(page.getByText("2 new cards started in the last 30 days")).toBeVisible();
    // The card rated Easy is scheduled for a later day.
    await expect(page.getByText(/^\d+\scards? due by the end of today, 1 in the next 7 days$/)).toBeVisible();
});

test("import a CSV, skip duplicates on re-import, export", async ({ page }) => {
    const csv = 'front,back,hint\npes,dog,barks\nkočka,cat,\n"voda, studená",cold water,\n,missing front,\n';
    const file = { name: "Czech animals.csv", mimeType: "text/csv", buffer: Buffer.from(csv) };

    await page.goto("/");
    await page.getByRole("link", { name: "Import" }).click();
    await page.getByLabel("File").setInputFiles(file);
    // The group defaults to the file name.
    await expect(page.getByLabel("Group for cards without one")).toHaveValue("Czech animals");
    await expect(page.getByText("3 new cards in Czech animals")).toBeVisible();
    await expect(page.getByText("1 line couldn't be used: line 5 (front or back is empty)")).toBeVisible();
    await page.getByRole("button", { name: "Import 3 cards" }).click();

    await expect(page.getByRole("heading", { name: "Czech animals" })).toBeVisible();
    await expect(page.getByText("voda, studená")).toBeVisible();
    // The file gives no direction, so they're studied both ways.
    await expect(page.getByTitle("Studied both ways")).toHaveCount(3);

    // Importing the same file again adds nothing.
    await page.goto("/#/import");
    await page.getByLabel("File").setInputFiles(file);
    await expect(page.getByText("3 cards already here (skipped)")).toBeVisible();
    await expect(page.getByRole("button", { name: "Nothing to import" })).toBeDisabled();

    // CSV export round-trips the content.
    await page.goto("/#/account");
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Export CSV" }).click();
    const exported = await (await download).path();
    const { readFileSync } = await import("node:fs");
    const text = readFileSync(exported, "utf8");
    expect(text).toContain("pes,dog,barks,Czech animals,both,");
    expect(text).toContain('"voda, studená",cold water,,Czech animals,both,');
});

test("import an Anki deck, choosing what goes on each side", async ({ page }) => {
    const file = {
        name: "Czech.apkg",
        mimeType: "application/octet-stream",
        buffer: Buffer.from(await buildApkg(CZECH)),
    };

    await page.goto("/#/import");
    await page.getByLabel("File").setInputFiles(file);
    // The group is named after the deck.
    await expect(page.getByLabel("Group", { exact: true })).toHaveValue("Czech");

    // Each note type gets a guessed mapping and an example card; lesson notes are left out.
    const vocabulary = page.locator(".type").filter({ hasText: "Vocabulary" });
    await expect(vocabulary.getByRole("checkbox")).toBeChecked();
    await expect(vocabulary.getByLabel(/^Front(?! hint)/)).toHaveValue("1");
    await expect(vocabulary.locator(".example").first()).toHaveText("káva → coffee");
    // The example sentence, in the word's language, is the front's hint.
    await expect(vocabulary.getByLabel("Front hint")).toHaveValue("6");
    await expect(vocabulary.getByLabel("Back hint")).toHaveValue("-1");
    await expect(vocabulary.locator(".example").nth(1)).toHaveText("Front hint: Jednu kávu, prosím.");
    // What else the card template shows goes with the answer: a label like the gender is no hint.
    await expect(vocabulary.locator(".extra-pick summary")).toContainText("Extra, shown with the answer: Gender");
    await expect(vocabulary.locator(".example.extra")).toHaveText("Gender: f.");
    const announcement = page.locator(".type").filter({ hasText: "Announcement" });
    await expect(announcement.getByRole("checkbox")).not.toBeChecked();
    await expect(announcement).toContainText("Left out: its backs are long text, like notes to read.");
    // A cloze becomes the whole sentence and its translation, or a card per gap.
    const cloze = page.locator(".type").filter({ hasText: "Cloze" });
    await expect(cloze.locator(".example")).toHaveText("Dobrý den. Co si dáte? → Hello. What will you have?");
    await expect(page.getByText("4 new cards in Czech")).toBeVisible();
    await cloze.getByLabel("Cards").selectOption({ label: "One per gap: the text with that gap hidden" });
    await expect(cloze.locator(".example")).toHaveText("[…]. Co si dáte? → Dobrý den");
    await expect(page.getByText("5 new cards in Czech")).toBeVisible();
    await cloze.getByLabel("Cards").selectOption({ label: "One per note: the whole text, gaps filled in" });

    await expect(page.getByText("4 new cards in Czech")).toBeVisible();
    await expect(page.getByText("1 note couldn't be used: note 5 (front or back is empty)")).toBeVisible();
    await expect(page.getByText("Anki's review progress isn't imported")).toBeVisible();

    // A group per deck instead, then back to one.
    await page.getByLabel("Put the cards in").selectOption({ label: "A group per deck (2 decks)" });
    await expect(page.getByText("4 new cards in Unit 01: Greetings, Unit 02: Food-Drink")).toBeVisible();
    await page.getByLabel("Put the cards in").selectOption({ label: "One group" });

    // Swapping the sides changes the cards.
    await vocabulary.getByLabel(/^Front(?! hint)/).selectOption({ label: "English" });
    await vocabulary.getByLabel(/^Back(?! hint)/).selectOption({ label: "Word" });
    await expect(vocabulary.locator(".example").first()).toHaveText("coffee → káva");
    await vocabulary.getByLabel(/^Front(?! hint)/).selectOption({ label: "Word" });
    await vocabulary.getByLabel(/^Back(?! hint)/).selectOption({ label: "English" });

    await page.getByRole("button", { name: "Import 4 cards" }).click();
    await expect(page.getByRole("heading", { name: "Czech" })).toBeVisible();
    // Studied the way new cards are by default: front to back (only other directions are marked).
    await expect(page.locator(".direction")).toHaveCount(0);

    // New cards come up in the deck's order, with the hint the mapping chose.
    await page.goto("/#/review/Czech");
    await expect(page.locator(".side.front")).toHaveText("káva");
    await expect(page.getByText("Gender: f.")).toHaveCount(0);
    await page.getByRole("button", { name: "Show hint" }).click();
    await expect(page.locator(".asked .hint")).toHaveText("Jednu kávu, prosím.");
    await page.getByRole("button", { name: /Show answer/ }).click();
    await expect(page.locator(".extra")).toHaveText("Gender: f.");
    await page.getByRole("button", { name: /Good/ }).click();

    // Importing it again adds nothing. Mapped another way, the cards already here take what is chosen now.
    await page.goto("/#/import");
    await page.getByLabel("File").setInputFiles(file);
    await expect(page.getByText("4 cards already here (skipped)")).toBeVisible();
    await expect(page.getByRole("button", { name: "Nothing to import" })).toBeDisabled();
    await page
        .locator(".type")
        .filter({ hasText: "Vocabulary" })
        .getByLabel("Front hint")
        .selectOption({ label: "None" });
    await expect(page.getByText("1 card already here gets the hints and extra chosen above")).toBeVisible();
    await expect(page.getByText("3 cards already here (skipped)")).toBeVisible();
    await page.getByRole("button", { name: "Update 1 card" }).click();
    await expect(page.getByRole("heading", { name: "Your cards" })).toBeVisible();

    // The card keeps the progress it had: it isn't new again, and the others still are.
    await page.goto("/#/review/Czech");
    await expect(page.locator(".side.front")).toHaveText("voda");
    await page.goto("/#/group/Czech");
    await expect(page.getByText("Jednu kávu, prosím.")).toHaveCount(0);
});

test("an Anki deck in the newer format explains how to export it", async ({ page }) => {
    const buffer = Buffer.from(await buildApkg({ ...CZECH, newerFormat: true }));
    await page.goto("/#/import");
    await page.getByLabel("File").setInputFiles({ name: "new.apkg", mimeType: "application/octet-stream", buffer });
    await expect(page.getByRole("alert")).toContainText("Support older Anki versions");
});

test("cards can be taken out of an import in the preview", async ({ page }) => {
    const words = ["jedna", "dvě", "tři", "čtyři", "pět", "šest", "sedm"];
    const csv = words.map((w, i) => `${w},${i + 1}`).join("\n");
    await addCard(page, { front: "jedna", back: "one", group: "Numbers" });
    await page.goto("/#/import");
    await page
        .getByLabel("File")
        .setInputFiles({ name: "Numbers.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
    await expect(page.getByText("7 new cards in Numbers")).toBeVisible();
    await expect(page.getByText("1 new card has the same front as another card in the group")).toBeVisible();

    // The first five are listed; the rest are a tap away.
    const rows = page.locator(".summary tbody tr");
    await expect(rows).toHaveCount(5);
    await page.getByRole("button", { name: "Show all 7" }).click();
    await expect(rows).toHaveCount(7);

    await page.getByRole("button", { name: "Remove dvě" }).click();
    await page.getByRole("button", { name: "Remove sedm" }).click();
    await expect(rows).toHaveCount(5);
    await expect(page.getByText("5 new cards in Numbers")).toBeVisible();
    await expect(page.getByText("2 cards removed")).toBeVisible();

    // Removing can be taken back.
    await page.getByRole("button", { name: "Put back" }).click();
    await expect(page.getByText("7 new cards in Numbers")).toBeVisible();
    await page.getByRole("button", { name: "Remove dvě" }).click();
    // The warning is about the cards being imported: it goes with the card it was about.
    await page.getByRole("button", { name: "Remove jedna" }).click();
    await expect(page.getByText(/same front/)).toHaveCount(0);

    // Removed cards stay out when the group changes.
    await page.getByLabel("Group for cards without one").fill("Čísla");
    await expect(page.getByText("5 new cards in Čísla")).toBeVisible();
    await expect(page.getByText("2 cards removed")).toBeVisible();

    await page.getByRole("button", { name: "Import 5 cards" }).click();
    await expect(page.getByRole("heading", { name: "Čísla" })).toBeVisible();
    await expect(page.getByText("tři")).toBeVisible();
    await expect(page.getByText("dvě")).toHaveCount(0);
    await expect(page.getByText("jedna")).toHaveCount(0);
});

test("near-duplicates are added once, and cards sharing a front can be picked out", async ({ page }) => {
    const csv = "Není zač.,You're welcome.\nnení zač,you're welcome\nmoc,much\nmoc,power\npes,dog\n";
    await page.goto("/#/import");
    await page
        .getByLabel("File")
        .setInputFiles({ name: "Phrases.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
    // Capitals and punctuation don't make a different card.
    await expect(page.getByText("4 new cards in Phrases")).toBeVisible();
    await expect(page.getByText("1 card repeated in the file (added once)")).toBeVisible();

    // Two meanings of "moc", or a duplicate: shown together so one can be removed.
    await expect(page.getByText("2 new cards have the same front as another card in the group")).toBeVisible();
    await page.getByRole("button", { name: "Show them" }).click();
    const rows = page.locator(".summary tbody tr");
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toContainText("much");
    await page.getByRole("button", { name: "Back to the list" }).click();
    await expect(rows).toHaveCount(4);
    // Removing a card removes every spelling of it, not just the one shown.
    await page.getByRole("button", { name: "Remove Není zač." }).click();
    await expect(page.getByText("3 new cards in Phrases")).toBeVisible();
    await expect(page.getByText(/repeated in the file/)).toHaveCount(0);
    await page.getByRole("button", { name: "Show them" }).click();
    await page.getByRole("button", { name: "Remove moc" }).first().click();
    // Nothing left to compare: the whole list is back.
    await expect(page.getByText(/same front/)).toHaveCount(0);
    await expect(rows).toHaveCount(2);
    await expect(page.getByRole("button", { name: "Import 2 cards" })).toBeVisible();
});

test("a JSON backup restores cards with their review progress", async ({ page, browser }) => {
    await addCard(page, { front: "pivo", back: "beer", group: "Drinks" });
    await page.goto("/#/review");
    await page.getByRole("button", { name: /Show answer/ }).click();
    await page.getByRole("button", { name: /Easy/ }).click();
    await expect(page.getByText("All caught up for today")).toBeVisible();

    await page.goto("/#/account");
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Export backup (JSON)" }).click();
    const backup = await (await download).path();

    // A fresh browser (no cards) restores the backup.
    const fresh = await (await browser.newContext()).newPage();
    await fresh.goto("/#/import");
    await fresh.getByLabel("File").setInputFiles(backup);
    await expect(fresh.getByText("1 new card in Drinks")).toBeVisible();
    await expect(fresh.getByLabel("Group for cards without one")).toHaveCount(0);
    await fresh.getByRole("button", { name: "Import 1 card" }).click();
    await expect(fresh.getByRole("heading", { name: "Drinks" })).toBeVisible();
    // Still scheduled for later, not due again.
    await expect(fresh.locator(".when")).toHaveText(/^in /);
    await fresh.goto("/");
    await expect(fresh.getByText("You're all caught up")).toBeVisible();
    await expect(fresh.getByRole("link", { name: /^Review / })).toHaveCount(0);

    // Restoring it again changes nothing.
    await fresh.goto("/#/import");
    await fresh.getByLabel("File").setInputFiles(backup);
    await expect(fresh.getByText("1 card already here (skipped)")).toBeVisible();
});

test("a group can be shared without progress, and a newer copy updates the cards", async ({ page, browser }) => {
    await addCard(page, { front: "pivo", back: "beer", group: "Drinks" });
    await addCard(page, { front: "voda", back: "water", group: "Drinks" });
    await addCard(page, { front: "chléb", back: "bread", group: "Bakery" });
    await page.goto("/#/review/Drinks");
    await page.getByRole("button", { name: /Show answer/ }).click();
    await page.getByRole("button", { name: /Easy/ }).click();

    async function share() {
        await page.goto("/#/group/Drinks");
        await page.getByRole("button", { name: "Group settings" }).click();
        const download = page.waitForEvent("download");
        await page.getByRole("button", { name: "Export group" }).click();
        const file = await download;
        expect(file.suggestedFilename()).toBe("Drinks.json");
        await page.keyboard.press("Escape");
        return file.path();
    }

    // Someone else imports the group: only its cards, all new.
    const fresh = await (await browser.newContext()).newPage();
    await fresh.goto("/#/import");
    await fresh.getByLabel("File").setInputFiles(await share());
    await expect(fresh.getByText("2 new cards in Drinks")).toBeVisible();
    await fresh.getByRole("button", { name: "Import 2 cards" }).click();
    await expect(fresh.getByRole("heading", { name: "Drinks" })).toBeVisible();
    await fresh.goto("/");
    await expect(fresh.locator(".groups li")).toHaveCount(1);
    await fresh.goto("/#/review/Drinks");
    await fresh.getByRole("button", { name: /Show answer/ }).click();
    await fresh.getByRole("button", { name: /Easy/ }).click();

    // The sharer fixes a card and shares again.
    await page.goto("/#/group/Drinks");
    await page.getByText("pivo").click();
    await page.getByLabel("Back", { exact: true }).fill("a beer");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("a beer")).toBeVisible();

    await fresh.goto("/#/import");
    await fresh.getByLabel("File").setInputFiles(await share());
    await expect(fresh.getByText("1 card updated from the shared group")).toBeVisible();
    await expect(fresh.getByText("1 card already here (skipped)")).toBeVisible();
    await fresh.getByRole("button", { name: "Update 1 card" }).click();
    await expect(fresh.getByRole("heading", { name: "Your cards" })).toBeVisible();
    await fresh.goto("/#/group/Drinks");
    await expect(fresh.locator(".cards li")).toHaveCount(2);
    await expect(fresh.getByText("a beer")).toBeVisible();
    // Progress made here is kept.
    await expect(fresh.locator(".cards li .when").filter({ hasText: /^in / })).toHaveCount(1);
});

test("invalid import files show an error", async ({ page }) => {
    await page.goto("/#/import");
    await page
        .getByLabel("File")
        .setInputFiles({ name: "x.json", mimeType: "application/json", buffer: Buffer.from("{oops") });
    await expect(page.getByRole("alert")).toContainText("isn't valid JSON");
});

test("the navigation reaches each part of the app and marks where you are", async ({ page }) => {
    await page.goto("/");
    const nav = page.getByRole("navigation", { name: "Main" });
    await expect(nav.getByRole("link", { name: "Cards" })).toHaveAttribute("aria-current", "page");

    await nav.getByRole("link", { name: "Stats" }).click();
    await expect(page.getByRole("heading", { name: "Statistics" })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Stats" })).toHaveAttribute("aria-current", "page");

    await nav.getByRole("link", { name: "Settings" }).click();
    await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
    // Importing is reached from Settings, so it stays marked there.
    await page.getByRole("link", { name: "Import…" }).click();
    await expect(nav.getByRole("link", { name: "Settings" })).toHaveAttribute("aria-current", "page");
    await expect(page.locator(".crumb")).toHaveText("Settings");
    // The page's address says where it was opened from, so a reload leads back the same way.
    await page.reload();
    await expect(nav.getByRole("link", { name: "Settings" })).toHaveAttribute("aria-current", "page");
    await expect(page.locator(".crumb")).toHaveText("Settings");

    // Reached from the home page instead, it belongs to Cards and leads back there.
    await nav.getByRole("link", { name: "Cards" }).click();
    await page.getByRole("link", { name: "Import" }).click();
    await expect(nav.getByRole("link", { name: "Cards" })).toHaveAttribute("aria-current", "page");
    await expect(page.locator(".crumb")).toHaveText("Your cards");
});

test("the home page says what is due and what was done today", async ({ page }) => {
    await addCard(page, { front: "pes", back: "dog", group: "Animals" });
    await addCard(page, { front: "kočka", back: "cat", group: "Animals" });
    await page.goto("/");
    await expect(page.locator(".today .headline")).toHaveText("2 cards ready to review");
    await expect(page.getByText("2 new cards in Animals")).toBeVisible();
    await expect(page.getByText("0 days in a row")).toBeVisible();
    await expect(page.locator(".groups li")).toContainText("2 to start");

    // The group's own row starts its review too.
    await page.locator(".groups li").getByRole("link", { name: "Review Animals, 2 cards" }).click();
    await page.getByRole("button", { name: /Show answer/ }).click();
    await page.getByRole("button", { name: /Easy/ }).click();
    // A review started on the home page ends back there.
    await page.getByRole("link", { name: "End review" }).click();

    await expect(page.getByText("1 card ready to review")).toBeVisible();
    await expect(page.getByText("1 day in a row")).toBeVisible();
    await expect(page.getByText("1 reviewed today")).toBeVisible();
    await expect(page.locator(".groups li")).toContainText("1 to start");

    await page.locator(".today").getByRole("link", { name: "Review Animals, 1 card" }).click();
    await page.getByRole("button", { name: /Show answer/ }).click();
    await page.getByRole("button", { name: /Easy/ }).click();
    await page.getByRole("link", { name: "Back to your cards" }).click();
    await expect(page.getByText("You're all caught up")).toBeVisible();
    await expect(page.getByText(/The next card is due in /)).toBeVisible();
});

test("a review keeps to one group, and offers the next group when it ends", async ({ page }) => {
    await addCard(page, { front: "pes", back: "dog", group: "Animals" });
    await addCard(page, { front: "voda", back: "water", group: "Drinks" });
    await page.goto("/");
    await expect(page.locator(".today .headline")).toHaveText("2 cards ready to review");
    await expect(page.getByText("2 new cards across 2 groups")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Ready to review" })).toBeVisible();

    // The button starts with the first group, and only that group's card comes up.
    await page.locator(".today").getByRole("link", { name: "Start with Animals, 1 card" }).click();
    await expect(page.getByRole("heading", { name: "Review: Animals" })).toBeVisible();
    await expect(page.getByText("1 card left")).toBeVisible();
    await page.getByRole("button", { name: /Show answer/ }).click();
    await page.getByRole("button", { name: /Easy/ }).click();
    await expect(page.getByText("Animals done")).toBeVisible();

    // The next group is one tap away.
    await expect(page.getByText("Next up")).toBeVisible();
    await page.getByRole("link", { name: "Review Drinks, 1 card" }).click();
    await expect(page.locator(".side.front")).toHaveText("voda");
    await page.getByRole("button", { name: /Show answer/ }).click();
    await page.getByRole("button", { name: /Easy/ }).click();
    // The heading is still the group's; a line under it says the day is done.
    await expect(page.getByRole("heading", { name: "Drinks done" })).toBeVisible();
    await expect(page.getByText("All caught up for today.")).toBeVisible();
    await expect(page.getByText(/Next up/)).toHaveCount(0);

    // It all started on the home page, so that is where it ends.
    await page.getByRole("link", { name: "Back to your cards" }).click();
    await expect(page.getByText("You're all caught up")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Groups" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Ready to review" })).toHaveCount(0);
});

test("a review from the home page starts its group's share of today's new cards", async ({ page }) => {
    await addCard(page, { front: "pes", back: "dog", group: "Animals" });
    await addCard(page, { front: "voda", back: "water", group: "Drinks" });
    await addCard(page, { front: "pivo", back: "beer", group: "Drinks" });
    await page.goto("/#/account");
    await page.getByLabel("New cards per day").fill("2");
    await page.getByLabel("New cards per day").press("Enter");
    await page.getByLabel("New cards per day").blur();

    // Two new cards today: one for each group, though Drinks has two it could start.
    await page.goto("/");
    await expect(page.locator(".today .headline")).toHaveText("2 cards ready to review");
    await page.getByRole("link", { name: "Review Drinks, 1 card" }).click();
    await expect(page.getByText("1 card left")).toBeVisible();
    await page.getByRole("button", { name: /Show answer/ }).click();
    await page.getByRole("button", { name: /Easy/ }).click();
    await expect(page.getByRole("heading", { name: "Drinks done" })).toBeVisible();

    // The other group still has the card it was promised.
    await expect(page.getByText("1 card ready in 1 other group")).toBeVisible();
    await page.getByRole("link", { name: "Review Animals, 1 card" }).click();
    await expect(page.locator(".side.front")).toHaveText("pes");
});

test("tapping the card shows the answer, but its hint button only shows the hint", async ({ page }) => {
    await addCard(page, { front: "pes", back: "dog", group: "Animals", hint: "barks" });
    await page.goto("/#/review");
    await page.getByRole("button", { name: "Show hint" }).click();
    await expect(page.getByText("barks")).toBeVisible();
    await expect(page.locator(".side.back")).toHaveCount(0);

    const top = async () => (await page.locator(".side.front").boundingBox())?.y;
    // Measured once the card has finished being dealt in, which moves it.
    await page.locator(".faces").evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
    const before = await top();
    await page.locator(".side.front").click();
    await expect(page.locator(".side.back")).toHaveText("dog");
    // The question stays where it was; the answer appears below it.
    expect(await top()).toBe(before);
    // A second tap changes nothing; the rating buttons answer.
    await page.locator(".side.front").click();
    await expect(page.getByRole("button", { name: /Good/ })).toBeVisible();
});

test("a wrong card can be fixed while reviewing it, once its answer is shown", async ({ page }) => {
    await addCard(page, { front: "pes", back: "dgo", group: "Animals", hint: "Pes štěká." });
    await addCard(page, { front: "kočka", back: "cat", group: "Animals" });
    await page.goto("/#/review/Animals");
    // Not while the card is still a question: a tap there shows the answer, and nothing else.
    await expect(page.getByRole("button", { name: "Edit this card" })).toHaveCount(0);
    await page.getByRole("button", { name: /Show answer/ }).click();
    await expect(page.locator(".side.back")).toHaveText("dgo");

    // Leaving the editor changes nothing, and keys typed in it rate nothing.
    await page.getByRole("button", { name: "Edit this card" }).click();
    const editor = page.getByRole("dialog", { name: "Edit card" });
    await expect(editor.getByRole("button", { name: "Save" })).toBeDisabled();
    await editor.getByLabel("Back", { exact: true }).fill("3");
    await editor.getByRole("button", { name: "Cancel" }).press("3");
    await editor.getByRole("button", { name: "Cancel" }).click();
    await expect(editor).toHaveCount(0);
    await expect(page.locator(".side.back")).toHaveText("dgo");
    await expect(page.getByText("2 cards left")).toBeVisible();

    // Saved, the card says the new text, and is still there to rate.
    await page.getByRole("button", { name: "Edit this card" }).click();
    await editor.getByLabel("Back", { exact: true }).fill("dog");
    await editor.getByLabel("Back hint").fill("The dog barks.");
    await editor.getByRole("button", { name: "Save" }).click();
    await expect(editor).toHaveCount(0);
    await expect(page.locator(".side.back")).toHaveText("dog");
    await expect(page.locator(".told .hint")).toHaveText("The dog barks.");
    await expect(page.locator(".asked .hint")).toHaveText("Pes štěká.");
    await page.getByRole("button", { name: /Good/ }).click();
    await expect(page.locator(".side.front")).toHaveText("kočka");

    // The card keeps the rating it was given after the edit.
    await page.goto("/#/group/Animals");
    await expect(page.getByText("dog", { exact: true })).toBeVisible();
    await expect(page.getByText("dgo")).toHaveCount(0);
});

test("a long group can be searched by front, back or hint", async ({ page }) => {
    const rows = [
        "front,back,hint",
        ...Array.from({ length: 9 }, (_, i) => `word ${i},meaning ${i},`),
        "pes,dog,barks",
    ];
    const file = { name: "Animals.csv", mimeType: "text/csv", buffer: Buffer.from(rows.join("\n")) };
    await page.goto("/#/import");
    await page.getByLabel("File").setInputFiles(file);
    await page.getByRole("button", { name: "Import 10 cards" }).click();
    await expect(page.locator(".cards li")).toHaveCount(10);

    await page.getByLabel("Find a card").fill("MEANING 3");
    await expect(page.locator(".cards li")).toHaveCount(1);
    await expect(page.locator(".cards li")).toContainText("word 3");
    await page.getByLabel("Find a card").fill("barks");
    await expect(page.locator(".cards li")).toContainText("pes");
    await page.getByLabel("Find a card").fill("nothing like this");
    await expect(page.getByText("No cards match “nothing like this”.")).toBeVisible();

    // A short group has no search box.
    await addCard(page, { front: "voda", back: "water", group: "Drinks" });
    await expect(page.getByLabel("Find a card")).toHaveCount(0);
});

test("appearance follows the system until one is chosen, and the choice is remembered", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto("/#/account");
    const background = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const light = await background();
    await expect(page.getByRole("radio", { name: "System" })).toBeChecked();

    await page.getByRole("radio", { name: "Dark" }).check();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    const dark = await background();
    expect(dark).not.toBe(light);

    await page.reload();
    await expect(page.getByRole("radio", { name: "Dark" })).toBeChecked();
    expect(await background()).toBe(dark);

    // Back to the system's choice, which here is light.
    await page.getByRole("radio", { name: "System" }).check();
    await expect(page.locator("html")).not.toHaveAttribute("data-theme", /.*/);
    expect(await background()).toBe(light);
    await page.emulateMedia({ colorScheme: "dark" });
    expect(await background()).toBe(dark);
});

test("saving a card is in reach without scrolling, and deleting is kept apart from it", async ({ page }) => {
    acceptDialogs(page);
    await page.goto("/#/new?group=Animals");
    await page.getByLabel("Front", { exact: true }).fill("pes");
    await page.getByLabel("Back", { exact: true }).fill("dog");
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeInViewport({ ratio: 1 });
    await page.getByRole("button", { name: "Save", exact: true }).click();

    await page.getByText("pes").click();
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeInViewport({ ratio: 1 });
    await page.getByRole("button", { name: "Delete card" }).click();
    await expect(page.getByText("No cards in this group.")).toBeVisible();
});

test("a long answer leaves the question where it was and stays clear of the rating buttons", async ({ page }) => {
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");
    await addCard(page, { front: "pes", back: lines, group: "Animals" });
    await addCard(page, { front: lines, back: "kočka", group: "Animals" });
    // Without the card's entrance, so its position can be read straight away.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/#/review");
    const front = page.locator(".side.front");
    const before = (await front.boundingBox())?.y;
    await page.getByRole("button", { name: /Show answer/ }).click();
    await expect(page.locator(".side.back")).toContainText("line 20");
    expect((await front.boundingBox())?.y).toBe(before);

    const answer = await page.locator(".side.back").boundingBox();
    const buttons = await page.locator(".grades").boundingBox();
    expect((answer?.y ?? 0) + (answer?.height ?? 0)).toBeLessThanOrEqual(buttons?.y ?? 0);

    // Rating it, from wherever the buttons were scrolled to, starts the next card (a long one) at the top.
    await page.getByRole("button", { name: /Again/ }).click();
    await expect(front).toContainText("line 20");
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test("on a small phone, a field that takes focus scrolls clear of the Save bar", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 430 });
    await page.goto("/#/new");
    await page.getByLabel("Front", { exact: true }).focus();
    for (const label of ["Back", "Front hint", "Back hint", "Extra", "Group", "Study direction"]) {
        await page.keyboard.press("Tab");
        const field = page.getByLabel(label, { exact: label === "Back" });
        await expect(field).toBeFocused();
        // The line being typed on: a tall text box may run on under the bar below it.
        const box = await field.boundingBox();
        const bar = await page.locator("form .buttons").boundingBox();
        const line = (box?.y ?? 0) + Math.min(box?.height ?? 0, 44);
        expect(line, `${label} is above the Save bar`).toBeLessThanOrEqual(bar?.y ?? 0);
    }

    // And back up the form: clear of the header at the top.
    const header = await page.locator("header").boundingBox();
    for (const label of ["Group", "Extra", "Back hint", "Front hint", "Back", "Front"]) {
        await page.keyboard.press("Shift+Tab");
        const field = page.getByLabel(label, { exact: label === "Back" || label === "Front" });
        await expect(field).toBeFocused();
        const box = await field.boundingBox();
        expect(box?.y ?? 0, `${label} is below the header`).toBeGreaterThanOrEqual(
            (header?.y ?? 0) + (header?.height ?? 0),
        );
    }
});
