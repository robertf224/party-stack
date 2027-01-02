import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { chromium } from "playwright";

const data = await mkdtemp(join(tmpdir(), "daybreak-"));
const server = spawn(process.execPath, ["dist/server/serve.js"], {
    env: { ...process.env, PORT: "0", DAYBREAK_DATA: data },
    stdio: ["ignore", "pipe", "inherit"],
});
const exited = once(server, "exit");
let context;
let page;
const errors = [];
const capture = process.env.CAPTURE;
try {
    const url = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("No boot message")), 20000);
        server.once("exit", (code) => {
            clearTimeout(timer);
            reject(new Error("Server exited: " + code));
        });
        createInterface({ input: server.stdout }).on("line", (line) => {
            if (line.startsWith("Daybreak http://")) {
                clearTimeout(timer);
                resolve(line.split(" ")[1]);
            } else console.log(line);
        });
    });
    const response = await fetch(url);
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const crossOrigin = await fetch(url + "/api/workspace", { headers: { Origin: "https://other.test" } });
    assert.equal(crossOrigin.status, 403);
    assert.match(html, /Documents/);
    assert.match(html, /id="page"/);
    async function boot(profile, offline = false) {
        context = await chromium.launchPersistentContext(join(data, profile), {
            // Headless Macs without an active display may stop producing frames at vsync.
            args: ["--disable-gpu", "--disable-gpu-vsync", "--disable-frame-rate-limit"],
            viewport: profile === "independent" ? { width: 390, height: 844 } : { width: 1320, height: 850 },
        });
        if (offline) await context.setOffline(true);
        page = context.pages()[0] ?? (await context.newPage());
        page.setDefaultTimeout(12000);
        page.on("pageerror", (error) => {
            console.error(error);
            errors.push(error.message);
        });
        page.on("console", (msg) => {
            if (!["warning", "error"].includes(msg.type())) return;
            if (msg.text().includes("ERR_INTERNET_DISCONNECTED")) return;
            errors.push(msg.text().slice(0, 230));
            console.log(errors.at(-1));
        });
    }
    await boot("primary");
    const direct = await page.goto(url + "/api/apps/guide@2");
    assert.equal(direct.status(), 200);
    assert.match(page.url(), /\/guide@2\/[a-f0-9]{64}\/index\.html$/);
    await page.getByText("Open Field Guide in Daybreak to keep a sound log.").waitFor();
    assert.equal(await page.evaluate(() => window.origin), "null");
    assert.equal(
        await page.evaluate(() => getComputedStyle(document.body).backgroundColor),
        "rgb(255, 249, 234)"
    );
    console.log("Served the revision's CSS and script with no origin or shell access.");
    await page.goto(url);
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    await page.getByRole("heading", { name: "Documents" }).waitFor();
    console.log("Server rendered. Service worker ready.");
    const button = (name, area = page) => area.getByRole("button", { name, exact: true });
    const dock = () => page.getByRole("navigation", { name: "Dock" });
    const shot = async (name) => {
        if (capture) await page.screenshot({ path: join(capture, name + ".png") });
    };
    await shot("welcome");
    await page.setViewportSize({ width: 390, height: 844 });
    await shot("mobile");
    await page.setViewportSize({ width: 1320, height: 850 });
    const install = async (name, shared = false) => {
        const card = page
            .getByRole("article")
            .filter({ has: page.getByRole("heading", { name, exact: true }) });
        await button("Install", card).click();
        const details = page.getByRole("dialog");
        if (shared) await details.getByRole("checkbox").check();
        await button("Install " + name, details).click();
        await button(name, dock()).waitFor();
        console.log("Installed " + name);
    };
    await button("About Music").click();
    assert.equal(await page.getByRole("dialog").getByRole("checkbox").count(), 0);
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    const launch = (name) => button(name, dock()).click();
    await install("Issues", true);
    await launch("Issues");
    await button("Browse apps").click();
    await install("Documents", true);
    await install("Music");
    await install("Field Guide");
    await shot("installed");
    const readGuide = async () => {
        await launch("Field Guide");
        const guide = page.frameLocator("iframe.web-app");
        await guide.getByRole("heading", { name: "Listening at dawn" }).waitFor();
        assert((await page.locator("iframe.web-app").boundingBox()).height > 430);
        await shot("guide-start");
        assert.equal(
            await page.locator("iframe.web-app").evaluate((el) => el.contentDocument === null),
            true
        );
        await guide.getByText("Across the water", { exact: true }).click();
        await guide.getByText(/Follow one bird/).waitFor();
        await shot("guide");
        await button("Close Field Guide").click();
    };
    await readGuide();
    const notebook = () => page.frameLocator("iframe.web-app");
    const updateGuide = async () => {
        await launch("App Library");
        await button("Manage Field Guide").click();
        await button("Update to v2").click();
        await page.getByRole("dialog").waitFor({ state: "hidden" });
        await launch("Field Guide");
        await button("Replica inspector")
            .waitFor()
            .catch(async (failure) => {
                await launch("App Library");
                await button("Manage Field Guide").click();
                console.error("Field Guide activation", await page.getByRole("dialog").innerText());
                throw failure;
            });
        await notebook().getByRole("heading", { name: "My sound log" }).waitFor();
        await button("Replica inspector").getByText("ready", { exact: true }).waitFor();
        const frame = page.locator("iframe.web-app");
        assert.equal(
            await frame.evaluate((el) => el.contentDocument === null && el.sandbox.value === "allow-scripts"),
            true
        );
        assert.equal(
            await frame
                .contentFrame()
                .locator("body")
                .evaluate(() => {
                    try {
                        return parent.document !== undefined;
                    } catch {
                        return false;
                    }
                }),
            false
        );
    };
    const addNote = async (heard, status) => {
        await notebook().getByRole("textbox", { name: "What can you hear?" }).fill(heard);
        await button("Add sound", notebook()).click();
        await notebook().getByText(heard, { exact: true }).waitFor();
        await notebook().getByText(status, { exact: true }).waitFor();
    };
    const onlineNote = "First ferry across the water";
    const offlineNote = "Branches tapping the window";
    await updateGuide();
    await addNote(onlineNote, "Synced");
    await button("Replica inspector").click();
    const inspector = page.getByRole("region", { name: "Replica activity" });
    await inspector.getByText("LiveQuery").waitFor();
    await inspector.getByText("Submit").waitFor();
    assert(!(await inspector.textContent()).includes(onlineNote));
    console.log("Installed interactive package. Isolated RPC and live inspector working.");
    await shot("journal");
    await button("Close Field Guide").click();
    await launch("Issues");
    await page.getByText("Record the station at sunrise").click();
    await page.getByText("First light", { exact: true }).first().waitFor();
    await shot("issues");
    await button("Open in Documents").click();
    const text = () => page.getByRole("textbox", { name: "Document text" });
    await page.getByRole("heading", { name: "First light" }).last().waitFor();
    await text().waitFor();
    await shot("documents");
    assert.equal(await button("Read").count(), 0);
    await button("Discuss").click();
    const comment = page.getByRole("textbox", { name: "Comment" });
    await comment.fill("Bring spare batteries.");
    await button("Post comment").click();
    await page.getByText("Bring spare batteries.", { exact: true }).waitFor();
    await button("Hide discussion").click();
    console.log("Opened a linked document and posted to its own discussion.");

    await launch("Music");
    await button("Save Breakwater").click();
    await page.getByText("saved", { exact: true }).first().waitFor();
    await shot("player");
    await button("Minimize Music").click();
    await launch("App Library");
    await button("Manage Documents").click();
    await button("Update to v2").click();
    await launch("Documents");
    await page.locator(".window-documents").getByText("v2").waitFor();
    await button("Read").click();
    await page.locator(".reader hr").waitFor();
    await page
        .locator(".reader")
        .getByText(/Meet by the west entrance/)
        .waitFor();
    await shot("reader");
    await button("Edit").click();
    console.log("Documents v2 supplied a reading view in the downloaded bundle.");
    const change = "Written during a train ride with no signal.";
    await context.setOffline(true);
    await page.getByText("Offline", { exact: true }).first().waitFor();
    await text().fill(change);
    await button("Save").click();
    await launch("Issues");
    await page.locator(".preview").getByText(change, { exact: true }).waitFor();
    const cached = await page.evaluate(async () => {
        const names = await caches.keys();
        const requests = await Promise.all(names.map(async (name) => (await caches.open(name)).keys()));
        return requests.flat().map((request) => new URL(request.url).pathname);
    });
    assert(cached.includes("/offline.html"));
    assert(
        cached.every((path) => ["/offline.html", "/dawn.svg"].includes(path) || path.startsWith("/assets/"))
    );
    console.log("Offline cross-app preview updated. Service worker retained only boot assets.");
    await context.close();
    await boot("primary", true);
    await page.goto(url);
    await launch("Documents");
    await page.getByRole("button", { name: "First light" }).click();
    assert.equal(await text().inputValue(), change);
    console.log("Reopened offline. Pending document edit restored.");
    await button("Read").click();
    await page.locator(".reader").getByText(change, { exact: true }).waitFor();
    await button("Edit").click();

    await page.locator(".window-documents").getByText("v2").waitFor();
    await launch("Music");
    await button("Play").click();
    await page.waitForFunction(() => document.querySelector("audio")?.currentTime > 0.1);
    await button("Pause").click();
    console.log("Played a saved track after cold offline launch.");
    await launch("Field Guide");
    await notebook().getByText(onlineNote, { exact: true }).waitFor();
    await addNote(offlineNote, "Saved on device");
    await shot("journal-offline");
    await button("Close Field Guide").click();
    await launch("Field Guide");
    await notebook().getByText(offlineNote, { exact: true }).waitFor();
    await button("Close Field Guide").click();
    await launch("App Library");
    for (const change of ["Restore v1", "Uninstall"]) {
        await button("Manage Field Guide").click();
        await button(change).click();
        await page.getByRole("alert").filter({ hasText: "Sync pending edits" }).waitFor();
        await button("Dismiss").click();
    }
    await launch("Field Guide");
    await notebook().getByText(offlineNote, { exact: true }).waitFor();
    await button("Close Field Guide").click();
    console.log("Offline app retained its unsynced note through attempted rollback and removal.");
    await shot("offline");
    await launch("Documents");
    await context.setOffline(false);
    await page.locator(".window-documents").getByText("No pending edits", { exact: true }).waitFor();

    await context.close();
    await boot("independent");
    await page.goto(url);
    await install("Documents");
    await launch("Documents");
    await button("First light").click();
    assert.equal(await text().inputValue(), change);
    await button("Discuss").click();
    await page.getByText("Bring spare batteries.", { exact: true }).waitFor();
    await button("Hide discussion").click();
    console.log("Verified committed edit from a separate profile.");
    await launch("App Library");
    await install("Field Guide");
    await updateGuide();
    await notebook().getByText(onlineNote, { exact: true }).waitFor();
    await notebook().getByText(offlineNote, { exact: true }).waitFor();
    console.log("Verified web app edits from a second profile with the original frame closed.");
    await button("Close Field Guide").click();
    // A release requested without connectivity cannot replace the working one yet.
    await context.setOffline(true);
    await launch("App Library");
    await button("Manage Documents").click();
    await button("Update to v2").click();
    // Close as soon as the sheet acknowledges the write. No extra reads
    // or waits should be needed to make the update durable.
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    await context.close();
    await boot("independent", true);
    await page.goto(url);
    await button("Manage Documents").click();
    await button("Cancel update").waitFor();
    await button("Close details").click();
    await launch("Documents");
    await page.locator(".window-documents").getByText("v1").waitFor();
    await context.setOffline(false);
    await page.locator(".window-documents").getByText("v2").waitFor();
    await button("Read").waitFor();
    await launch("App Library");
    await button("Manage Documents").click();
    await button("Restore v1").click();
    await launch("Documents");
    await page.locator(".window-documents").getByText("v1").waitFor();
    assert.equal(await button("Read").count(), 0);
    console.log("Upgraded across a cold offline restart and restored v1.");

    await button("New document").click();
    await page.getByRole("textbox", { name: "Document title" }).fill("Wind study");
    await button("Create").click();
    await button("Wind study").waitFor();
    await page.locator(".window-documents.front").getByRole("heading", { name: "Wind study" }).waitFor();
    await page.locator(".window-documents").getByText("No pending edits", { exact: true }).waitFor();
    await button("Discuss").click();
    await page.getByText("Start the discussion.", { exact: true }).waitFor();
    assert.equal(await page.getByText("Bring spare batteries.").count(), 0);
    await button("Hide discussion").click();
    console.log("Created a new document with an independent discussion.");
    await launch("App Library");
    await install("Issues");
    await launch("Issues");
    await button("New issue").click();
    await page.getByRole("textbox", { name: "Issue title" }).fill("Pack a windshield");
    await page.getByRole("combobox", { name: "Linked document" }).selectOption({ label: "Wind study" });
    await button("Add issue").click();
    await page.locator(".preview").getByText("Wind study", { exact: true }).waitFor();
    await button("Complete Pack a windshield").click();
    await page.getByRole("button", { name: "Complete Pack a windshield", pressed: true }).waitFor();
    await page.locator(".window-issues").getByText("No pending edits", { exact: true }).waitFor();
    await button("Open in Documents").click();
    await page.locator(".window-documents.front").getByRole("heading", { name: "Wind study" }).waitFor();
    console.log("Opened a new linked issue across private replicas.");
    await text().fill("The wind softened near the ridge.");
    await button("First light").click();
    await page.getByRole("button", { name: /^Wind study/ }).click();
    assert.equal(await text().inputValue(), "The wind softened near the ridge.");
    await button("Save").click();
    await page.locator(".dirty").waitFor({ state: "hidden" });
    await page.locator(".window-documents").getByText("No pending edits", { exact: true }).waitFor();
    await shot("mobile-documents");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    console.log("Restored a draft after switching documents in a phone-sized viewport.");
    await context.setOffline(true);
    await page.getByText("Offline", { exact: true }).first().waitFor();
    await text().fill("A local change to discard");
    await button("Save").click();
    await page.locator(".window-documents").getByText("1 pending", { exact: true }).waitFor();
    await launch("App Library");
    await button("Manage Documents").click();
    const pending = page.getByRole("region", { name: "Pending edits" });
    await button("Discard", pending).click();
    await button("Keep", pending).click();
    await button("Discard", pending).click();
    await button("Confirm discard", pending).click();
    await pending.waitFor({ state: "hidden" });
    await button("Uninstall").click();
    await button("Documents", dock()).waitFor({ state: "hidden" });
    console.log("Reviewed and discarded one unsent edit before removing the last app.");
    assert.deepEqual(errors, []);
} catch (error) {
    if (page && !page.isClosed()) {
        console.log((await page.locator("body").innerText()).slice(0, 1000));
        if (capture)
            await page.screenshot({ path: join(capture, "failed.png"), timeout: 1800 }).catch(() => {});
    }
    throw error;
} finally {
    await context?.close();
    server.kill();
    const timer = setTimeout(() => server.kill("SIGKILL"), 3500);
    await exited;
    clearTimeout(timer);
    await rm(data, { recursive: true, force: true });
}
