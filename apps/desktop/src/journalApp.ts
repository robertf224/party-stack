// This entry runs in the opaque frame. It ships in the downloadable package.
import { connect } from "@party-stack/web-apps";
import { observations, type Journal } from "./journal";
import "./journal.css";

async function main() {
    // Serving the same files at a public URL never grants journal access.
    if (parent === window || location.protocol !== "about:") {
        const tip = document.createElement("p");
        tip.textContent = "Open Field Guide in Daybreak to keep a sound log.";
        document.body.append(tip);
        return;
    }
    const app = await connect<Journal>({ writes: { defaultVisibility: "optimistic" } });
    const section = document.createElement("section");
    section.className = "journal";
    section.innerHTML =
        '<div class="head"><h2>My sound log</h2><span role="status" aria-live="polite"></span></div><div class="entry"><input maxlength="140" aria-label="What can you hear?" placeholder="What can you hear?"><button type="button">Add sound</button></div><ol aria-label="Listening notes"></ol>';
    document.querySelector("figure")!.after(section);
    const input = section.querySelector("input")!;
    const button = section.querySelector("button")!;
    const list = section.querySelector("ol")!;
    const state = section.querySelector("span")!;
    let pending = 0;
    const submit = async () => {
        const heard = input.value.trim();
        if (!heard || button.disabled) return;
        const time = Math.floor(Date.now() / 1000);
        button.disabled = true;
        const operation = ++pending;
        state.textContent = "Saving…";
        try {
            const id = await app.ontology.actions.record.enqueue({ id: crypto.randomUUID(), heard, time });
            // The frame is disposable. Wait for the persistent shell before
            // showing a save, even if the optimistic row already rendered.
            await app.ontology.outbox.wait(id, { until: "accepted" });
            if (input.value.trim() === heard) input.value = "";
            state.textContent = "Saved on device";
            app.navigate("/notes");
            input.focus();
            void app.ontology.outbox.wait(id).then(
                () => {
                    if (operation === pending) state.textContent = "Synced";
                },
                () => {
                    if (operation === pending) state.textContent = "Sync pending";
                }
            );
        } catch {
            state.textContent = "Couldn’t save. Try again.";
        } finally {
            button.disabled = false;
        }
    };
    button.onclick = () => void submit();
    input.onkeydown = (e) => {
        if (e.key === "Enter" && !e.isComposing) void submit();
    };
    const stop = app.ontology.liveQuery(observations).subscribe({
        onData(rows) {
            const time = new Intl.DateTimeFormat("en", { hour: "numeric", minute: "2-digit" });
            list.replaceChildren(
                ...rows
                    .toSorted((a, b) => b.time - a.time || b.id.localeCompare(a.id))
                    .map((row) => {
                        const item = document.createElement("li");
                        const label = document.createElement("time");
                        label.textContent = time.format(row.time * 1000);
                        const note = document.createElement("div");
                        note.textContent = row.heard;
                        item.append(label, note);
                        return item;
                    })
            );
            app.ready();
        },
        onError() {
            state.textContent = "Couldn’t load your notes.";
            app.ready();
        },
    });
    window.addEventListener("pagehide", stop, { once: true });
}
void main().catch(() => {
    const error = document.createElement("p");
    error.setAttribute("role", "alert");
    error.textContent = "Couldn’t open the sound log.";
    document.body.prepend(error);
});
