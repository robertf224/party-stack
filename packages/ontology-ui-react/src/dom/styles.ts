/** The DOM catalog's styles, injected once by its shell. */
export const css = String.raw`
:root {
  --ou-bg: #f7f7f8; --ou-surface: #ffffff; --ou-sunken: #f0f0f2; --ou-border: #e4e4e8;
  --ou-text: #17171c; --ou-muted: #6b6b76; --ou-faint: #9c9ca6;
  --ou-accent: #5b5bd6; --ou-accent-soft: #ededfc;
  --ou-success: #1f8a4c; --ou-success-soft: #e3f5ea;
  --ou-warning: #b2610f; --ou-warning-soft: #fcefdc;
  --ou-danger: #cc3340; --ou-danger-soft: #fde8ea;
  --ou-neutral-soft: #eeeef1;
  --ou-radius: 10px; --ou-font: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --ou-bg: #111114; --ou-surface: #18181c; --ou-sunken: #1f1f24; --ou-border: #2b2b32;
    --ou-text: #ededf0; --ou-muted: #9b9ba6; --ou-faint: #6b6b76;
    --ou-accent: #8b8bf0; --ou-accent-soft: #25254a;
    --ou-success: #4cc27d; --ou-success-soft: #173323;
    --ou-warning: #f0a54a; --ou-warning-soft: #3a2a14;
    --ou-danger: #f0707b; --ou-danger-soft: #3d1a1e;
    --ou-neutral-soft: #26262d;
  }
}
* { box-sizing: border-box; }
html, body, #root { height: 100%; margin: 0; }
body { background: var(--ou-bg); color: var(--ou-text); font: 14px/1.45 var(--ou-font); -webkit-font-smoothing: antialiased; }
button { font: inherit; color: inherit; }
.ou-app { display: flex; height: 100%; }
.ou-nav { width: 220px; flex: none; border-right: 1px solid var(--ou-border); background: var(--ou-surface); padding: 16px 10px; display: flex; flex-direction: column; gap: 2px; }
.ou-nav h1 { font-size: 15px; margin: 2px 10px 14px; letter-spacing: -0.01em; }
.ou-nav button { text-align: left; border: 0; background: none; padding: 7px 10px; border-radius: 7px; cursor: pointer; color: var(--ou-muted); font-weight: 500; }
.ou-nav button:hover { background: var(--ou-sunken); color: var(--ou-text); }
.ou-nav button[aria-current="page"] { background: var(--ou-accent-soft); color: var(--ou-accent); }
.ou-main { flex: 1; min-width: 0; position: relative; }
.ou-screen { position: absolute; inset: 0; display: flex; flex-direction: column; }
.ou-screen[hidden] { display: none; }
.ou-header { flex: none; height: 52px; display: flex; align-items: center; gap: 8px; padding: 0 20px; border-bottom: 1px solid var(--ou-border); background: var(--ou-surface); }
.ou-header h2 { font-size: 15px; margin: 0; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ou-back { border: 0; background: var(--ou-sunken); border-radius: 7px; width: 28px; height: 28px; cursor: pointer; font-size: 16px; line-height: 1; }
.ou-loading { margin-left: auto; font-size: 12px; color: var(--ou-faint); }
.ou-body { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.ou-body > .ou-stack { flex: 1; }
.ou-error { margin: 10px 20px 0; padding: 8px 12px; border-radius: 8px; background: var(--ou-danger-soft); color: var(--ou-danger); display: flex; justify-content: space-between; }
.ou-scroll { flex: 1; min-height: 0; overflow: auto; }
.ou-stack { display: flex; min-width: 0; }
.ou-grid { display: grid; }
.ou-section { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.ou-section > header { display: flex; align-items: baseline; justify-content: space-between; }
.ou-section h3 { margin: 0; font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--ou-muted); font-weight: 600; }
.ou-card { background: var(--ou-surface); border: 1px solid var(--ou-border); border-radius: var(--ou-radius); min-width: 0; }
.ou-card[role="button"] { cursor: pointer; }
.ou-card[role="button"]:hover { border-color: var(--ou-faint); }
.ou-text-largeTitle { font-size: 26px; font-weight: 650; letter-spacing: -0.02em; }
.ou-text-title { font-size: 18px; font-weight: 600; letter-spacing: -0.01em; }
.ou-text-headline { font-weight: 600; }
.ou-text-caption { font-size: 12px; color: var(--ou-muted); }
.ou-text-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: var(--ou-muted); }
.ou-lines { display: -webkit-box; -webkit-box-orient: vertical; overflow: hidden; }
.ou-badge { display: inline-flex; align-items: center; height: 20px; padding: 0 7px; border-radius: 999px; font-size: 11.5px; font-weight: 600; white-space: nowrap; background: var(--ou-neutral-soft); color: var(--ou-muted); }
.ou-tone-accent { color: var(--ou-accent); } .ou-badge.ou-tone-accent { background: var(--ou-accent-soft); }
.ou-tone-success { color: var(--ou-success); } .ou-badge.ou-tone-success { background: var(--ou-success-soft); }
.ou-tone-warning { color: var(--ou-warning); } .ou-badge.ou-tone-warning { background: var(--ou-warning-soft); }
.ou-tone-danger { color: var(--ou-danger); } .ou-badge.ou-tone-danger { background: var(--ou-danger-soft); }
.ou-avatar { flex: none; border-radius: 999px; display: inline-flex; align-items: center; justify-content: center; color: white; font-weight: 600; }
.ou-stat { padding: 14px 16px; display: flex; flex-direction: column; gap: 2px; }
.ou-stat .ou-stat-value { font-size: 24px; font-weight: 650; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
.ou-stat .ou-stat-label { font-size: 12px; color: var(--ou-muted); font-weight: 500; }
.ou-progress { height: 6px; border-radius: 99px; background: var(--ou-sunken); overflow: hidden; }
.ou-progress > div { height: 100%; background: var(--ou-accent); border-radius: 99px; }
.ou-bars { display: flex; flex-direction: column; gap: 6px; }
.ou-bar { display: grid; grid-template-columns: minmax(90px, 30%) 1fr 48px; align-items: center; gap: 10px; font-size: 13px; border: 0; background: none; padding: 0; text-align: left; }
.ou-bar[role="button"] { cursor: pointer; }
.ou-bar-track { height: 18px; background: var(--ou-sunken); border-radius: 5px; overflow: hidden; }
.ou-bar-fill { height: 100%; background: var(--ou-accent); opacity: 0.8; border-radius: 5px; }
.ou-bar-fill.ou-tone-success { background: var(--ou-success); } .ou-bar-fill.ou-tone-warning { background: var(--ou-warning); } .ou-bar-fill.ou-tone-danger { background: var(--ou-danger); } .ou-bar-fill.ou-tone-neutral { background: var(--ou-faint); }
.ou-bar-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ou-muted); }
.ou-bar-value { text-align: right; font-variant-numeric: tabular-nums; font-weight: 600; }
.ou-list { flex: 1; min-height: 0; overflow: auto; position: relative; }
.ou-list.ou-inline { flex: none; overflow: visible; }
.ou-list-inner { position: relative; }
.ou-row { position: absolute; left: 0; right: 0; overflow: hidden; }
.ou-inline .ou-row { position: relative; }
.ou-item { display: flex; align-items: center; gap: 12px; padding: 0 20px; height: 100%; min-height: 56px; border-bottom: 1px solid var(--ou-border); background: var(--ou-surface); cursor: default; position: relative; touch-action: pan-y; transition: transform 160ms ease; }
.ou-item[data-press] { cursor: pointer; }
.ou-item[data-press]:hover { background: var(--ou-sunken); }
.ou-item-text { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.ou-item-title { font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ou-item-subtitle { font-size: 12.5px; color: var(--ou-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ou-item-trailing { display: flex; align-items: center; gap: 6px; flex: none; }
.ou-swipe { position: absolute; top: 0; bottom: 0; right: 0; display: flex; }
.ou-swipe.ou-leading { left: 0; right: auto; }
.ou-swipe button { border: 0; padding: 0 16px; font-weight: 600; color: white; cursor: pointer; background: var(--ou-faint); }
.ou-swipe button.ou-tone-danger { background: var(--ou-danger); } .ou-swipe button.ou-tone-success { background: var(--ou-success); } .ou-swipe button.ou-tone-accent { background: var(--ou-accent); } .ou-swipe button.ou-tone-warning { background: var(--ou-warning); }
.ou-row:hover .ou-hover-actions { opacity: 1; }
.ou-hover-actions { position: absolute; right: 12px; top: 50%; transform: translateY(-50%); display: flex; gap: 6px; opacity: 0; transition: opacity 120ms; z-index: 1; }
.ou-button { border: 1px solid var(--ou-border); background: var(--ou-surface); border-radius: 8px; padding: 0 12px; height: 32px; font-weight: 550; cursor: pointer; white-space: nowrap; }
.ou-button:hover { background: var(--ou-sunken); }
.ou-button.ou-primary { background: var(--ou-accent); border-color: var(--ou-accent); color: white; }
.ou-button.ou-primary:hover { filter: brightness(1.08); }
.ou-button.ou-plain { border-color: transparent; background: none; color: var(--ou-accent); }
.ou-button.ou-small { height: 26px; padding: 0 9px; font-size: 12.5px; }
.ou-button.ou-tone-danger.ou-primary { background: var(--ou-danger); border-color: var(--ou-danger); color: white; }
.ou-button:disabled { opacity: 0.5; cursor: default; }
.ou-input { height: 32px; border: 1px solid var(--ou-border); border-radius: 8px; padding: 0 10px; background: var(--ou-surface); color: var(--ou-text); font: inherit; min-width: 0; width: 100%; }
textarea.ou-input { height: 90px; padding: 8px 10px; resize: vertical; }
.ou-input:focus { outline: 2px solid var(--ou-accent-soft); border-color: var(--ou-accent); }
.ou-segmented { display: inline-flex; background: var(--ou-sunken); border-radius: 8px; padding: 2px; gap: 2px; flex: none; }
.ou-segmented button { border: 0; background: none; padding: 0 10px; height: 28px; border-radius: 6px; cursor: pointer; color: var(--ou-muted); font-weight: 550; white-space: nowrap; }
.ou-segmented button[aria-pressed="true"] { background: var(--ou-surface); color: var(--ou-text); box-shadow: 0 1px 2px rgba(0,0,0,0.08); }
.ou-toggle { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; user-select: none; white-space: nowrap; }
.ou-field { display: flex; flex-direction: column; gap: 5px; }
.ou-field label { font-size: 12px; color: var(--ou-muted); font-weight: 550; }
.ou-form { display: flex; flex-direction: column; gap: 14px; }
.ou-sheet-backdrop { position: fixed; inset: 0; background: rgba(10, 10, 20, 0.35); display: flex; justify-content: flex-end; z-index: 10; animation: ou-fade 160ms ease; }
.ou-sheet { width: min(440px, 100%); height: 100%; background: var(--ou-surface); border-left: 1px solid var(--ou-border); display: flex; flex-direction: column; animation: ou-slide 200ms cubic-bezier(.2,.8,.2,1); }
.ou-sheet > header { display: flex; align-items: center; justify-content: space-between; padding: 14px 20px; border-bottom: 1px solid var(--ou-border); }
.ou-sheet > header h2 { font-size: 15px; margin: 0; }
.ou-sheet > div { padding: 20px; overflow: auto; flex: 1; }
@keyframes ou-fade { from { opacity: 0; } }
@keyframes ou-slide { from { transform: translateX(40px); opacity: 0; } }
.ou-hero { display: flex; align-items: center; gap: 14px; }
.ou-hero-text { display: flex; flex-direction: column; min-width: 0; flex: 1; }
.ou-hero-title { font-size: 22px; font-weight: 650; letter-spacing: -0.02em; }
.ou-hero-subtitle { color: var(--ou-muted); }
.ou-empty { padding: 40px 20px; text-align: center; color: var(--ou-muted); }
.ou-screen-loading { padding: 40px 20px; text-align: center; color: var(--ou-faint); font-size: 13px; }
.ou-empty strong { display: block; color: var(--ou-text); margin-bottom: 4px; }
.ou-island { border: 1px dashed var(--ou-faint); border-radius: var(--ou-radius); display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; color: var(--ou-muted); background: repeating-linear-gradient(45deg, transparent 0 10px, var(--ou-sunken) 10px 20px); }
.ou-unknown { font-size: 12px; color: var(--ou-danger); }
::view-transition-group(*) { animation-duration: 260ms; animation-timing-function: cubic-bezier(.2,.8,.2,1); }
`;
