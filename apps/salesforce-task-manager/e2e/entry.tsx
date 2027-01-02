import { StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { TaskManager } from "../src/app/TaskManager";
import { close } from "./fixture";

const root = createRoot(document.getElementById("root")!);
root.render(
    <StrictMode>
        <Suspense fallback={null}>
            <TaskManager />
        </Suspense>
    </StrictMode>
);
Reflect.set(window, "finish", () => {
    root.unmount();
    return close();
});
