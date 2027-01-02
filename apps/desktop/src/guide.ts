export const guideStyles = String.raw`
*{box-sizing:border-box}
body{margin:0 auto;background:#fff9ea;color:#2d3347;font:16px/1.5 system-ui,sans-serif;padding:24px clamp(18px,5vw,48px);max-width:720px}
small{font-weight:700;font-size:12px;letter-spacing:.15em;color:#865230}
h1{font:500 clamp(32px,8vw,54px)/1.1 Georgia,serif;letter-spacing:-.035em;margin:10px 0}
p{margin:0 0 12px}
figure{margin:16px 0;border-radius:9px;overflow:hidden;background:#f4ab72}
svg{width:100%;display:block}
details{padding:12px 0;border-top:1px solid #d8c8ae}
summary{display:flex;gap:12px;align-items:center;cursor:pointer;list-style:none;font:600 18px/1.6 Georgia,serif}
summary::-webkit-details-marker{display:none}
summary::before{content:"";background:var(--color);width:12px;height:12px;border-radius:50%}
summary::after{content:"+";margin-left:auto}
details[open] summary::after{content:"−"}
details p{margin:7px 24px 5px;font-size:15px}
`;
export const guide = String.raw`
<html lang="en"><head><meta charset="utf-8"><title>Field Guide</title>
</head><body>
<small>FIELD GUIDE &nbsp; / &nbsp; NO. 01</small><h1>Listening at dawn</h1>
<p>Close your eyes for a minute. How many layers can you hear?</p>
<figure>
<svg viewBox="0 0 480 124" role="img" aria-label="Sunrise on the lake">
<circle cx="289" cy="75" r="61" fill="#ffe295"/>
<path fill="#bf655e" d="M0 18 64 41 126 23 212 71 287 62 356 75 406 40 480 48V124H0"/>
<path fill="#625573" d="M0 45 49 31 139 80 195 66 268 91 380 63 480 80v44H0"/>
<path fill="#7eabaf" d="M0 89H480V124H0z"/>
<path stroke="#fff0bd" stroke-width="3" stroke-linecap="round" d="M249 95h58m-34 8h60m-45 7h-27m33 7h11"/>
<path fill="#214652" d="M0 73h41L60 18l16 57h17l12-36 14 45 94 40H0zm480-30-27 35-22-54-18 68-57 32h124Z"/>
<path stroke="#333343" fill="none" stroke-width="3" stroke-linecap="round" d="M170 30q7-1 15 8 8-11 16-10m10-12q5-2 10 4 6-6 11-6"/>
</svg></figure>
<details open style="--color:#b55446"><summary>Closest to you</summary><p>Start with your breathing, a boot on loose gravel, or the brush of a sleeve. Wait until the little sounds separate.</p></details>
<details style="--color:#447376"><summary>Across the water</summary><p>Follow one bird call to its end. Listen for the echo and a second voice answering from the far trees.</p></details>
<details style="--color:#625573"><summary>Beyond the ridge</summary><p>Listen for any sound that seems too far away to locate. Try again in five minutes and notice what has changed.</p></details>
</body></html>
`;
