// Generates Gori banner HTML: 3 art directions (minimal, code, geometric) x 3 sizes.
// Usage: node docs/assets/banners/banners.mjs <outDir>
// Then capture each HTML file at its exact size with any headless Chromium, e.g.
//   chrome-headless-shell --hide-scrollbars --virtual-time-budget=6000 \
//     --window-size=1280,640 --screenshot=out.png file:///abs/path/code-1280x640.html
// (the time budget lets the Google Fonts load, including IBM Plex Sans KR).
// Shipped images in this folder:
//   github-social-preview.png  = code-1280x640       (upload in repo Settings → Social preview)
//   readme-banner.png          = minimal-1280x320    (top of README.md)
//   og-image.png               = geometric-1200x630  (landing page og:image)
// Brand rules: docs/brand-guidelines.md and design-system/gori/MASTER.md.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const out = process.argv[2] ?? 'html';
mkdirSync(out, { recursive: true });

const sizes = [
  { key: 'github-social', w: 1280, h: 640 },
  { key: 'readme', w: 1280, h: 320 },
  { key: 'og', w: 1200, h: 630 },
];

const EN = 'Korean services.<br>Connected to your agents.';
const KO = 'AI 에이전트를 현실 세계와 잇는 고리.';

const base = (
  w,
  h,
  body,
  extra = '',
) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600&family=IBM+Plex+Sans+KR:wght@400;500&family=JetBrains+Mono:wght@400;500&display=block" rel="stylesheet">
<style>
:root{--bg:#020617;--card:#0E1223;--muted:#1A1E2F;--fg:#F8FAFC;--mist:#94A3B8;--line:#334155;--green:#22C55E;
--sans:'IBM Plex Sans','IBM Plex Sans KR',sans-serif;--kr:'IBM Plex Sans KR','IBM Plex Sans',sans-serif;--mono:'JetBrains Mono',monospace}
*{margin:0;padding:0;box-sizing:border-box}
html,body{width:${w}px;height:${h}px;background:var(--bg);overflow:hidden}
.b{position:relative;width:${w}px;height:${h}px;color:var(--fg);font-family:var(--sans);overflow:hidden}
.wm{font-weight:600;letter-spacing:-0.01em;display:flex;align-items:center;gap:.32em}
.wm .ko{font-family:var(--kr);font-weight:400;color:var(--mist)}
.en{font-weight:600;letter-spacing:-0.02em;line-height:1.08}
.kr{font-family:var(--kr);color:var(--mist);line-height:1.5;word-break:keep-all}
.mono{font-family:var(--mono)}
.g{color:var(--green)}
${extra}
</style></head><body><div class="b">${body}</div></body></html>`;

// Open ring: a white ring with a gap; a short green link sits inside the gap,
// separated by small spaces, so it reads as "the link that closes the loop".
const ring = (size, stroke) => {
  const sw = stroke / (size / 100);
  const r = 50 - sw / 2;
  const c = 2 * Math.PI * r;
  const space = sw * 2.2;
  const green = c * 0.11;
  const gap = green + space * 2;
  const deg = (x) => (x / c) * 360;
  return `<svg width="${size}" height="${size}" viewBox="0 0 100 100" aria-hidden="true" style="display:block">
<circle cx="50" cy="50" r="${r}" fill="none" stroke="#F8FAFC" stroke-width="${sw}" stroke-linecap="round"
 stroke-dasharray="${c - gap} ${c}" transform="rotate(${-45 + deg(gap / 2)} 50 50)"/>
<circle cx="50" cy="50" r="${r}" fill="none" stroke="#22C55E" stroke-width="${sw}" stroke-linecap="round"
 stroke-dasharray="${green} ${c}" transform="rotate(${-45 - deg(green / 2)} 50 50)"/></svg>`;
};

// ---- Direction A: minimal wordmark ------------------------------------
function minimal({ w, h }) {
  const wide = w / h > 3;
  const pad = wide ? 64 : 88;
  const ringSize = wide ? 200 : 280;
  const right = wide ? 72 : 88;
  const head = Math.min(
    wide ? 50 : 64,
    Math.floor((w - right - ringSize - 56 - pad) / 11.7),
  );
  const body = `
<div style="position:absolute;left:${pad}px;top:0;bottom:0;display:flex;flex-direction:column;justify-content:center;gap:${wide ? 14 : 26}px">
  <div class="wm" style="font-size:${wide ? 30 : 36}px">Gori <span class="ko">고리</span></div>
  <div class="en" style="font-size:${head}px">${EN}</div>
  <div class="kr" style="font-size:${wide ? 24 : 30}px">${KO}</div>
</div>
<div style="position:absolute;right:${right}px;top:50%;transform:translateY(-50%)">${ring(ringSize, wide ? 8 : 11)}</div>`;
  return base(w, h, body);
}

// ---- Direction B: code as hero ----------------------------------------
function code({ w, h }) {
  const wide = w / h > 3;
  const pad = wide ? 56 : 72;
  const fs0 = wide ? 17 : 18;
  const cardW = wide ? 560 : Math.round(w * 0.4);
  const textW = w - pad * 2 - cardW - 48;
  const head = wide ? 40 : Math.min(52, Math.floor(textW / 11.8));
  const fs = Math.min(fs0, Math.floor((cardW - 56) / 26));
  const req = `<span class="g">POST</span> /v1/tools/<span style="color:var(--fg)">kakao_search.search_places</span>/execute`;
  const json = wide
    ? `{ <span class="k">"query"</span>: <span class="s">"성수 카페"</span> }`
    : `{ <span class="k">"query"</span>: <span class="s">"성수 카페"</span> }

<span class="p">→ 200</span>
{
  <span class="k">"data"</span>: {
    <span class="k">"documents"</span>: [
      { <span class="k">"place_name"</span>: <span class="s">"카페 고리"</span>, … }
    ]
  }
}`;
  const body = `
<div style="position:absolute;left:${pad}px;top:0;bottom:0;width:${textW}px;display:flex;flex-direction:column;justify-content:center;gap:${wide ? 12 : 22}px">
  <div class="wm" style="font-size:${wide ? 26 : 32}px">Gori <span class="ko">고리</span></div>
  <div class="en" style="font-size:${head}px">${EN}</div>
  <div class="kr" style="font-size:${wide ? 21 : 24}px">${KO}</div>
</div>
<div class="card" style="position:absolute;right:${pad}px;top:50%;transform:translateY(-50%);width:${cardW}px">
  <div class="bar"><i></i><i></i><i></i></div>
  <pre class="mono" style="font-size:${fs}px">${req}

${json}</pre>
</div>`;
  const extra = `.card{background:var(--card);border:1px solid var(--line);border-radius:14px;overflow:hidden}
.bar{display:flex;gap:7px;padding:12px 16px;border-bottom:1px solid var(--line)}
.bar i{width:10px;height:10px;border-radius:50%;background:var(--line)}
pre{padding:${wide ? '16px 20px' : '22px 26px'};line-height:1.55;color:var(--mist);white-space:pre;font-family:var(--mono),var(--kr)}
.k{color:var(--fg)}.s{color:var(--green)}.p{color:var(--mist)}`;
  return base(w, h, body, extra);
}

// ---- Direction C: geometric ring + grid -------------------------------
function geometric({ w, h }) {
  const wide = w / h > 3;
  const pad = wide ? 64 : 88;
  const ringSize = wide ? 190 : 280;
  const cx = w - (wide ? 250 : 260),
    cy = h / 2;
  const R = ringSize / 2;
  const nodes = wide
    ? [
        { x: cx - R - 90, y: cy - 60, t: 'naver' },
        { x: cx - R - 90, y: cy + 60, t: 'kakao' },
        { x: cx + R + 95, y: cy, t: 'agent' },
      ]
    : [
        { x: cx - R - 70, y: cy - R - 30, t: 'naver' },
        { x: cx - R - 70, y: cy + R + 30, t: 'kakao' },
        { x: cx + R + 30, y: cy - R - 60, t: 'agent' },
      ];
  const textRight = Math.min(...nodes.map((n) => n.x)) - 50 - 40;
  const head = Math.min(wide ? 44 : 58, Math.floor((textRight - pad) / 11.7));
  const lines = nodes
    .map(
      (n) =>
        `<line x1="${cx}" y1="${cy}" x2="${n.x}" y2="${n.y}" stroke="${n.t === 'agent' ? '#22C55E' : '#334155'}" stroke-width="1.5" ${n.t === 'agent' ? '' : 'stroke-dasharray="4 6"'}/>`,
    )
    .join('');
  const labels = nodes
    .map(
      (n) =>
        `<div class="node mono" style="left:${n.x}px;top:${n.y}px;${n.t === 'agent' ? 'color:var(--green);border-color:#22C55E' : ''}">${n.t}</div>`,
    )
    .join('');
  const body = `
<div class="grid"></div>
<svg width="${w}" height="${h}" style="position:absolute;inset:0" aria-hidden="true">${lines}</svg>
<div style="position:absolute;left:${cx - ringSize / 2}px;top:${cy - ringSize / 2}px;background:var(--bg);border-radius:50%">${ring(ringSize, wide ? 7 : 9)}</div>
${labels}
<div style="position:absolute;left:${pad}px;top:0;bottom:0;display:flex;flex-direction:column;justify-content:center;gap:${wide ? 12 : 24}px">
  <div class="mono" style="font-size:${wide ? 15 : 17}px;letter-spacing:.12em;color:var(--mist)">OPEN SOURCE · SELF-HOSTED</div>
  <div class="wm" style="font-size:${wide ? 30 : 36}px">Gori <span class="ko">고리</span></div>
  <div class="en" style="font-size:${head}px">${EN}</div>
  <div class="kr" style="font-size:${wide ? 22 : 28}px">${KO}</div>
</div>`;
  const extra = `.grid{position:absolute;inset:0;background-image:linear-gradient(#334155 1px,transparent 1px),linear-gradient(90deg,#334155 1px,transparent 1px);background-size:40px 40px;opacity:.35;
-webkit-mask-image:radial-gradient(ellipse at ${((cx / w) * 100).toFixed(0)}% 50%,#000 0%,transparent 60%)}
.node{position:absolute;transform:translate(-50%,-50%);font-size:${wide ? 14 : 17}px;color:var(--mist);background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:${wide ? '4px 10px' : '6px 14px'}}`;
  return base(w, h, body, extra);
}

const directions = { minimal, code, geometric };
for (const [name, fn] of Object.entries(directions)) {
  for (const s of sizes)
    writeFileSync(join(out, `${name}-${s.w}x${s.h}.html`), fn(s));
}
console.log('ok');
