// Writes <dir>/index.html (every sweep shot, grouped by state, sizes side by side) and
// <dir>/edges.txt (per shot, the page's blocks whose left or right edge differs from the header's).
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

const dir = process.argv[2];
const shots = [];
for (const sidebar of readdirSync(dir).filter((d) => d.startsWith("sidebar-"))) {
  for (const theme of readdirSync(join(dir, sidebar))) {
    for (const file of readdirSync(join(dir, sidebar, theme)).filter((f) => f.endsWith(".json"))) {
      const m = JSON.parse(readFileSync(join(dir, sidebar, theme, file), "utf8"));
      shots.push({ ...m, png: relative(dir, join(dir, sidebar, theme, file.replace(/\.json$/, ".png"))) });
    }
  }
}
shots.sort((a, b) => `${a.state} ${a.sidebar} ${a.theme} ${a.window.width}`.localeCompare(`${b.state} ${b.sidebar} ${b.theme} ${b.window.width}`, "en", { numeric: true }));

const lines = [];
for (const s of shots) {
  if (s.theme !== "light") continue;
  const at = `${s.state} ${s.size} sidebar-${s.sidebar}`;
  if (s.scrollWidth > s.window.width) lines.push(`${at}: page scrolls sideways (${s.scrollWidth} > ${s.window.width})`);
  for (const what of s.sideways ?? []) lines.push(`${at}: ${what} scrolls sideways`);
  if (s.sheet && s.main) {
    const paneCentre = (s.main.left + s.main.right) / 2;
    const sheetCentre = (s.sheet.left + s.sheet.right) / 2;
    if (Math.abs(paneCentre - sheetCentre) > 2) lines.push(`${at}: ${s.sheet.name} centre ${sheetCentre} vs pane centre ${paneCentre}`);
  }
  // Home has no page header: its column's content box is the edge.
  const edge = s.header ?? s.content ?? s.column;
  if (!edge) continue;
  const { left, right } = edge;
  for (const b of s.blocks) {
    if (b.depth > 2) continue;
    const dl = b.left - left;
    const dr = right - b.right;
    if (Math.abs(dl) > 1 || (Math.abs(dr) > 1 && b.width > (right - left) * 0.6)) lines.push(`${at}: ${b.name} left ${dl >= 0 ? "+" : ""}${dl}, right ${dr >= 0 ? "+" : ""}${dr} (w ${b.width} of ${right - left})`);
  }
}
writeFileSync(join(dir, "edges.txt"), lines.join("\n") + "\n");

const groups = Map.groupBy(shots, (s) => `${s.state} · sidebar ${s.sidebar} · ${s.theme}`);
const html = [`<!doctype html><meta charset="utf-8"><title>Layout sweep</title><style>body{font:13px system-ui;margin:16px}h2{font-size:14px;margin:24px 0 6px}div{display:flex;gap:8px;align-items:flex-start}figure{margin:0}img{width:400px;border:1px solid #888}figcaption{color:#666}</style>`];
for (const [title, group] of groups) {
  html.push(`<h2>${title}</h2><div>`);
  for (const s of group) html.push(`<figure><a href="${s.png}"><img loading="lazy" src="${s.png}"></a><figcaption>${s.size}</figcaption></figure>`);
  html.push(`</div>`);
}
writeFileSync(join(dir, "index.html"), html.join("\n"));
console.log(`${shots.length} shots; ${lines.length} edge notes in ${join(dir, "edges.txt")}`);
