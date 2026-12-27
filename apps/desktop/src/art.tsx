import { FileText, LayoutGrid, ListChecks, Music2, ArrowDownToLine } from "lucide-react";
import type { AppId } from "./artifact";

export const icons = {
    library: LayoutGrid,
    issues: ListChecks,
    documents: FileText,
    music: Music2,
    downloads: ArrowDownToLine,
};
export type WindowId = keyof typeof icons;
export const names = {
    library: "App Library",
    issues: "Issues",
    documents: "Documents",
    music: "Music",
    downloads: "Downloads",
};

export function Icon({ id }: { id: WindowId }) {
    const Glyph = icons[id];
    return (
        <span className={"tile " + id} aria-hidden>
            <Glyph strokeWidth={2.25} />
        </span>
    );
}

export function Art({ id }: { id: AppId }) {
    return (
        <svg viewBox="0 0 260 166" className={"art " + id} aria-hidden preserveAspectRatio="xMidYMid slice">
            {id === "issues" ? (
                <>
                    <path fill="#506cd7" d="M0 137Q64 88 142 126T260 130V166H0Z" />
                    <circle cx={208} cy={44} r={22} fill="#ffdf76" />
                    <g stroke="#202f4f" strokeWidth="2.7" strokeLinejoin="round">
                        <g transform="rotate(-16 124 90)">
                            <rect x="54" y="30" width="110" height="108" rx="9" fill="#4556b9" />
                            <rect x="60" y="24" width="110" height="108" rx="9" fill="#bdcdff" />
                        </g>
                        <g transform="rotate(9 140 86)">
                            <rect x="83" y="31" width="110" height="112" rx="9" fill="#223065" />
                            <rect x="87" y="25" width="110" height="112" rx="9" fill="#fff9eb" />
                            <path
                                fill="#ffc453"
                                d="M122 35v-7a6 6 0 0 1 6-6h6a8 8 0 0 1 16 0h6a6 6 0 0 1 6 6v7Z"
                            />
                            {[0, 1, 2].map((i) => (
                                <g key={i} transform={"translate(102 " + (49 + i * 27) + ")"}>
                                    <rect
                                        width="15"
                                        height="15"
                                        rx="4"
                                        fill={i === 2 ? "#fff9eb" : "#8cd6a8"}
                                    />
                                    {i !== 2 && (
                                        <path
                                            d="m3 6 4 5L18 -2"
                                            strokeWidth="3"
                                            fill="none"
                                            strokeLinecap="round"
                                        />
                                    )}
                                    <path d="M26 5h53m-53 6h34" strokeLinecap="round" />
                                </g>
                            ))}
                        </g>
                    </g>
                </>
            ) : id === "documents" ? (
                <>
                    <path d="M0 130Q33 100 81 112T179 115Q226 103 260 54V166H0Z" fill="#ec8346" />
                    <g stroke="#432e2a" strokeWidth="2.7" strokeLinejoin="round" strokeLinecap="round">
                        <g transform="rotate(-11 127 88)">
                            <rect x="68" y="23" width="110" height="121" rx="10" fill="#9c392c" />
                            <rect x="71" y="18" width="110" height="121" rx="9" fill="#fff9eb" />
                            <path d="M94 19v118" stroke="#e27148" />
                            {[38, 58, 78, 98, 118].map((n) => (
                                <path key={n} d={"M65 " + n + "h15"} />
                            ))}
                            <path d="M106 40h41" strokeWidth="6" />
                            <path
                                d="M106 55h57m-57 11h45m-45 11h54m-54 11h33m-33 22q8-14 12-5t13 0"
                                fill="none"
                            />
                        </g>
                        <g transform="rotate(32 175 86)">
                            <path d="M165 25h19v87l-10 20-9-20Z" fill="#ffda64" />
                            <path d="M165 36h19V22a5 5 0 0 0-5-5h-9a5 5 0 0 0-5 5Z" fill="#f48382" />
                            <path d="M165 36h19v10h-19Z" fill="#d9e0e1" />
                            <path d="M165 112h19l-10 20Z" fill="#ffe9c0" />
                            <path d="M175 46v66m-4 14h6" />
                        </g>
                    </g>
                </>
            ) : (
                <>
                    <path d="M0 95q55 48 111 17T260 101V166H0Z" fill="#368974" />
                    <g stroke="#163837" strokeWidth="2.7" strokeLinejoin="round">
                        <circle cx={157} cy={81} r={60} fill="#172d39" />
                        {[50, 45, 39, 34].map((r) => (
                            <circle
                                key={r}
                                cx={157}
                                cy={81}
                                r={r}
                                fill="none"
                                stroke="#415e62"
                                strokeWidth="1.5"
                            />
                        ))}
                        <circle cx={157} cy={81} r={21} fill="#ffb45e" />
                        <circle cx={157} cy={81} r={4} fill="#fff8ed" />
                        <g transform="rotate(-9 105 88)">
                            <path fill="#214d4b" d="M42 30h115v115H42Z" />
                            <path fill="#f7e0ae" d="M45 26h115v115H45Z" />
                            <circle cx={110} cy={71} r={31} stroke="none" fill="#ef6f46" />
                            <path fill="#84c7ad" d="m45 114 57-48 58 47v28H45Z" />
                            <path fill="#236a63" d="m45 84 69 57H45Z" />
                            <path fill="#254651" d="m95 141 65-51v51Z" />
                            <path d="M57 40h26" strokeWidth="5" />
                        </g>
                    </g>
                </>
            )}
            <path
                fill="#fff6d2"
                d="M31 49q0-10 10-10-10 0-10-10 0 10-10 10 10 0 10 10M226 96q0-14 14-14-14 0-14-14 0 14-14 14 14 0 14 14"
            />
        </svg>
    );
}
