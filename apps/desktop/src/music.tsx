import { useLiveQuery } from "@party-stack/ontology-react";
import { CircleCheck, Download, Pause, Play, RefreshCw, SkipBack, SkipForward } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { tracks, type Track } from "./model";
import type { AppProps, Downloads } from "./apps";

type MusicProps = AppProps & { downloads: Downloads };

function elapsed(t: number) {
    return (
        Math.floor(t / 60) +
        ":" +
        Math.floor(t % 60)
            .toString()
            .padStart(2, "0")
    );
}

export function Music(props: MusicProps) {
    const list = useLiveQuery(props.app.data.liveQuery(tracks));
    if (list.status !== "ready" || !list.data.length)
        return (
            <p className="empty">
                {list.status === "error" ? "Cannot load the collection." : "Loading soundscapes…"}
            </p>
        );
    return <Player {...props} rows={list.data.toSorted((a, b) => a.id.localeCompare(b.id))} />;
}

function Player({ app, downloads, online, rows, run, intent }: MusicProps & { rows: readonly Track[] }) {
    const [index, select] = useState(
        Math.max(
            0,
            rows.findIndex((row) => row.id === intent?.id)
        )
    );
    const [time, seek] = useState(0);
    const [length, duration] = useState(0);
    const [playing, play] = useState(false);
    const [loading, load] = useState(false);
    const audio = useRef<HTMLAudioElement>(null);
    const file = useRef<{ url: string; id: string }>(null);
    const request = useRef<AbortController>(null);
    const current = rows[index] ?? rows[0]!;
    const available = (track: Track) => online || downloads.audio.get(track.id) === "saved";
    const stop = () => {
        request.current?.abort();
        if (file.current) URL.revokeObjectURL(file.current.url);
        file.current = null;
    };
    useEffect(() => stop, []);
    const listen = (next: number) => {
        const track = rows[next]!;
        const player = audio.current!;
        if (!available(track)) return;
        if (next === index && !player.paused) {
            player.pause();
            return;
        }
        select(next);
        run(async () => {
            if (file.current?.id !== track.id) {
                player.pause();
                stop();
                const pending = new AbortController();
                request.current = pending;
                seek(0);
                duration(0);
                load(true);
                try {
                    const blob = await app.data.attachments.blob(track.audio, { signal: pending.signal });
                    if (pending.signal.aborted) return;
                    const url = URL.createObjectURL(blob);
                    file.current = { url, id: track.id };
                    player.src = url;
                } catch (error) {
                    if (pending.signal.aborted) return;
                    throw error;
                } finally {
                    if (!pending.signal.aborted) load(false);
                }
            }
            try {
                await player.play();
            } catch (error) {
                if (player.error || !(error instanceof DOMException && error.name === "AbortError"))
                    throw error;
            }
        });
    };
    const step = (by: number) => {
        for (let n = 1; n <= rows.length; n++) {
            const next = (index + by * n + rows.length) % rows.length;
            if (available(rows[next]!)) {
                if (next === index && audio.current) audio.current.currentTime = 0;
                if (next !== index || audio.current?.paused) listen(next);
                break;
            }
        }
    };
    return (
        <div className="player">
            <audio
                ref={audio}
                onTimeUpdate={(event) => seek(event.currentTarget.currentTime)}
                onLoadedMetadata={(event) => duration(event.currentTarget.duration)}
                onPlay={() => play(true)}
                onPause={() => play(false)}
                onEnded={() => step(1)}
            >
                <track
                    kind="captions"
                    label="English"
                    srcLang="en"
                    src={
                        "data:text/vtt;charset=utf-8," +
                        encodeURIComponent(
                            "WEBVTT\n\n00:00.000 --> 00:24.000\n[" +
                                [
                                    "Surf rolling onto the beach",
                                    "Rain on a station roof",
                                    "Wind in the pines",
                                ][index] +
                                "]\n"
                        )
                    }
                />
            </audio>
            <div className="playing">
                <div className={"sleeve scene-" + index}>
                    <span />
                    <i />
                </div>
                <div>
                    <small>Field recordings</small>
                    <h2>{current.title}</h2>
                    <p>{current.place}</p>
                </div>
            </div>
            <div className="timeline">
                <span>{elapsed(time)}</span>
                <input
                    type="range"
                    aria-label="Playback position"
                    step="0.05"
                    min={0}
                    max={length || 1}
                    value={Math.min(length, time)}
                    disabled={!length}
                    onChange={(event) => {
                        if (audio.current) audio.current.currentTime = Number(event.target.value);
                    }}
                />
                <span>{length ? elapsed(length) : "–:––"}</span>
            </div>
            <div className="transport">
                <button aria-label="Previous track" disabled={!rows.some(available)} onClick={() => step(-1)}>
                    <SkipBack />
                </button>
                <button
                    className="play"
                    aria-label={playing ? "Pause" : "Play"}
                    onClick={() => listen(index)}
                    disabled={!available(current) || loading}
                >
                    {loading ? <RefreshCw className="spin" /> : playing ? <Pause /> : <Play />}
                </button>
                <button aria-label="Next track" disabled={!rows.some(available)} onClick={() => step(1)}>
                    <SkipForward />
                </button>
            </div>
            <div className="playlist">
                {rows.map((track, i) => {
                    const status = downloads.audio.get(track.id);
                    return (
                        <div className="song" key={track.id} data-current={current.id === track.id}>
                            <button className="track" onClick={() => listen(i)} disabled={!available(track)}>
                                <span>{index === i && playing ? <Pause /> : "0" + (i + 1)}</span>
                                <span>
                                    {track.title}
                                    <small>{track.place}</small>
                                </span>
                            </button>
                            <button
                                className="icon"
                                aria-label={(status ? "Remove " : "Save ") + track.title}
                                title={status ? "Remove download" : "Save offline"}
                                disabled={!online && !status}
                                onClick={() =>
                                    run(() =>
                                        status ? downloads.remove(track.id) : downloads.download(track.id)
                                    )
                                }
                            >
                                {status === "saved" ? (
                                    <CircleCheck />
                                ) : status === "saving" ? (
                                    <RefreshCw className="spin" />
                                ) : (
                                    <Download />
                                )}
                            </button>
                            {status && <span className="saved">{status}</span>}
                        </div>
                    );
                })}
            </div>
        </div>
    );
}
