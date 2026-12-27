import { Maximize2, Minimize2, Minus, X } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { icons, names, type WindowId } from "./art";
import type { Intent } from "./artifact";

export interface WindowState {
    id: WindowId;
    hidden?: boolean;
    intent?: Intent;
}

export function Frame({
    state,
    front,
    focus,
    close,
    hide,
    children,
}: {
    state: WindowState;
    front: boolean;
    focus: () => void;
    close: () => void;
    hide: () => void;
    children: ReactNode;
}) {
    const { id } = state;
    const Glyph = icons[id];
    const [large, maximize] = useState(false);
    const [offset, move] = useState({ x: 0, y: 0 });
    const drag = useRef<{ x: number; y: number; maxX: number; maxY: number } | null>(null);
    const toggle = () => {
        move({ x: 0, y: 0 });
        maximize(!large);
    };
    return (
        <section
            aria-label={names[id]}
            hidden={state.hidden}
            className={["window", "window-" + id, front ? "front" : "", large ? "large" : ""].join(" ")}
            style={{ translate: offset.x + "px " + offset.y + "px" }}
            onPointerDownCapture={focus}
            onFocusCapture={focus}
        >
            <div
                className="bar"
                onDoubleClick={(event) => {
                    if (!(event.target as Element).closest("button")) toggle();
                }}
                onPointerDown={(event) => {
                    if (large || event.button !== 0 || (event.target as Element).closest("button")) return;
                    const panel = event.currentTarget.parentElement!;
                    const stage = panel.parentElement!;
                    drag.current = {
                        x: event.clientX - offset.x,
                        y: event.clientY - offset.y,
                        maxX: Math.max(0, (stage.clientWidth - panel.clientWidth) / 2),
                        maxY: Math.max(0, (stage.clientHeight - panel.clientHeight) / 2),
                    };
                    event.currentTarget.setPointerCapture(event.pointerId);
                }}
                onPointerMove={(event) => {
                    if (!drag.current) return;
                    const { x, y, maxX, maxY } = drag.current;
                    move({
                        x: Math.min(maxX, Math.max(-maxX, event.clientX - x)),
                        y: Math.min(maxY, Math.max(-maxY, event.clientY - y)),
                    });
                }}
                onLostPointerCapture={() => {
                    drag.current = null;
                }}
            >
                <div className="controls">
                    <button aria-label={"Close " + names[id]} onClick={close}>
                        <X />
                    </button>
                    <button aria-label={"Minimize " + names[id]} onClick={hide}>
                        <Minus />
                    </button>
                    <button aria-label={(large ? "Restore " : "Maximize ") + names[id]} onClick={toggle}>
                        {large ? <Minimize2 /> : <Maximize2 />}
                    </button>
                </div>
                <strong>
                    <Glyph size={16} />
                    {names[id]}
                </strong>
            </div>
            <div className="content">{children}</div>
        </section>
    );
}
