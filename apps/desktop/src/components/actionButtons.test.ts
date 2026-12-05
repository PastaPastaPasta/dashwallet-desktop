import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync } from "vite";
import { describe, expect, it } from "vitest";

const SRC_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

// Files with plainBlue actions still owned by concurrent PRs; the test fails once an entry has
// zero offenders left so stale entries must be removed.
const OTHER_LANE_PREFIXES = [
  "screens/pay/",
  "screens/dex/",
  "screens/giftCards/",
  "screens/TransferSheet.tsx",
];

// Non-action chrome classes that share transparent + link-blue styling.
const CHROME_LINK_CLASSES = new Set(["status-button"]);

// Backend/model helpers that open an external browser page or docs URL.
const EXTERNAL_OPENER_RE =
  /\b(?:openProjectLink|openReleasesPage|openReleases|openNotes|openTxInExplorer|dexOpenExplorer)\s*\(|\bactions\.report\s*\(/;

interface JsxTag {
  name: string;
  line: number;
  attrs: Map<string, string>;
}

/** Collect CSS class names in app.css styled as transparent blue link text. */
function findLinkClasses(css: string): Set<string> {
  const classes = new Set<string>();
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const match of stripped.matchAll(/([^{}]+)\{([^{}]+)\}/g)) {
    const [, selectors, body] = match;
    if (!/background(?:-color)?\s*:\s*(?:transparent|none)\b/.test(body)) continue;
    if (!/color\s*:\s*var\(--dw-role-text-link\)/.test(body)) continue;
    for (const sel of selectors.split(",")) {
      const trimmed = sel.trim();
      if (trimmed.includes(":")) continue;
      for (const cls of trimmed.matchAll(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g)) {
        if (!CHROME_LINK_CLASSES.has(cls[1])) classes.add(cls[1]);
      }
    }
  }
  return classes;
}

function lineOf(src: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < src.length; i++) {
    if (src.charCodeAt(i) === 10) line++;
  }
  return line;
}

type AstNode = {
  type?: string;
  start?: number;
  end?: number;
  name?: { type?: string; name?: string } | string;
  value?: AstNode | string | null;
  expression?: AstNode;
  attributes?: AstNode[];
  [key: string]: unknown;
};

/** Parse TSX via Vite's Oxc parser and collect opening JSX elements for `a`, `button`, `DashButton`. */
function scanJsxTags(file: string, src: string): JsxTag[] {
  const parsed = parseSync(file, src, { lang: "tsx" });
  if (parsed.errors.length > 0) {
    throw new Error(`Failed to parse ${file}: ${parsed.errors[0].message}`);
  }
  const tags: JsxTag[] = [];
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const n = node as AstNode;
    if (n.type === "JSXOpeningElement" && n.name && typeof n.name === "object" && n.name.type === "JSXIdentifier") {
      const tagName = n.name.name;
      if (tagName === "a" || tagName === "button" || tagName === "DashButton") {
        const attrs = new Map<string, string>();
        for (const attr of n.attributes ?? []) {
          if (attr.type !== "JSXAttribute" || !attr.name || typeof attr.name !== "object" || typeof attr.name.name !== "string") continue;
          const attrName = attr.name.name;
          if (!attr.value) {
            attrs.set(attrName, "true");
          } else if (typeof attr.value === "object" && attr.value.type === "Literal" && typeof attr.value.value === "string") {
            attrs.set(attrName, attr.value.value);
          } else if (typeof attr.value === "object" && attr.value.type === "JSXExpressionContainer" && attr.value.expression) {
            const expr = attr.value.expression;
            if (typeof expr.start === "number" && typeof expr.end === "number") {
              attrs.set(attrName, src.slice(expr.start, expr.end).trim());
            }
          }
        }
        tags.push({ name: tagName, line: lineOf(src, n.start ?? 0), attrs });
      }
    }
    for (const k in n) {
      if (k === "type" || k === "start" || k === "end" || k === "loc") continue;
      const v = n[k];
      if (v && typeof v === "object") walk(v);
    }
  };
  walk(parsed.program);
  return tags;
}

function isAllowedExternalPlainBlue(file: string, attrs: Map<string, string>): boolean {
  const onClick = attrs.get("onClick") ?? "";
  if (EXTERNAL_OPENER_RE.test(onClick)) return true;
  const variant = attrs.get("variant") ?? "";
  // StoreRefusal renders plainBlue only for the external GitHub report button.
  if (/\baction\s*===\s*["']report["']\s*\?\s*["']plainBlue["']/.test(variant)) return true;
  // ProjectLinksView in Settings > About opens external project URLs via its onOpen callback.
  if (file === "screens/settings/About.tsx" && (attrs.get("data-testid") ?? "").includes("settings-link-")) return true;
  return false;
}

function findOffenders(file: string, src: string, linkClasses: Set<string>): string[] {
  const offenders: string[] = [];
  for (const tag of scanJsxTags(file, src)) {
    const { name, line, attrs } = tag;
    if (name === "a") {
      const href = (attrs.get("href") ?? "").trim();
      const hasExternalHref = /^https?:\/\//i.test(href);
      const hasClick = attrs.has("onClick");
      if (!href || href === "#" || /^javascript:/i.test(href) || (hasClick && !hasExternalHref)) {
        offenders.push(`${file}:${line} <a> performs an action without an external href; use DashButton`);
      }
      continue;
    }
    if (name === "DashButton") {
      const variant = attrs.get("variant") ?? "";
      if (variant === "plainBlue" || /["']plainBlue["']/.test(variant)) {
        if (!isAllowedExternalPlainBlue(file, attrs)) {
          const id = attrs.get("data-testid") ? ` (${attrs.get("data-testid")})` : "";
          offenders.push(`${file}:${line} <DashButton variant="plainBlue">${id} performs an in-app action; use filledBlue, tintedBlue, or tintedGray`);
        }
      }
      continue;
    }
    if (name === "button") {
      const className = attrs.get("className") ?? "";
      const onClick = attrs.get("onClick") ?? "";
      if (!onClick || EXTERNAL_OPENER_RE.test(onClick)) continue;
      for (const cls of linkClasses) {
        if (new RegExp(`\\b${cls}\\b`).test(className)) {
          const id = attrs.get("data-testid") ? ` (${attrs.get("data-testid")})` : "";
          offenders.push(`${file}:${line} <button className="...${cls}...">${id} uses link styling for an in-app action; use DashButton`);
          break;
        }
      }
    }
  }
  return offenders;
}

function walkTsx(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsx(full));
    else if (entry.name.endsWith(".tsx") && !entry.name.endsWith(".test.tsx")) out.push(full);
  }
  return out;
}

describe("action buttons must not use bare link styling", () => {
  const linkClasses = findLinkClasses(readFileSync(join(SRC_ROOT, "styles/app.css"), "utf8"));

  it("catches in-app action handlers on link-styled elements", () => {
    const bad = `
      export function Sample() {
        return (
          <>
            <label>The file's full path</label>
            <a onClick={() => doThing()}>Click me</a>
            <a href="#" onClick={() => doThing()}>Hash action</a>
            <DashButton variant="plainBlue" data-testid="bad-action" onClick={() => doThing()}>Do it</DashButton>
            <DashButton variant={ok ? "filledBlue" : "plainBlue"} onClick={() => doThing()}>Conditional</DashButton>
            <DashButton
              variant="plainBlue"
              // comment between props must not hide this tag
              data-testid="bad-commented"
              onClick={() => doThing()}
            >
              Commented
            </DashButton>
            <button type="button" className="protocol-advisory-link" data-testid="bad-link" onClick={() => doThing()}>Details</button>
          </>
        );
      }
    `;
    const found = findOffenders("screens/Sample.tsx", bad, linkClasses);
    expect(found).toHaveLength(6);
  });

  it("allows real buttons and external/docs text links", () => {
    const good = `
      export function Sample() {
        return (
          <>
            <a href="https://www.dash.org">Dash</a>
            <DashButton variant="filledBlue" onClick={() => doThing()}>Primary</DashButton>
            <DashButton variant="tintedBlue" onClick={() => doThing()}>Secondary</DashButton>
            <DashButton variant="tintedGray" onClick={() => doThing()}>Cancel</DashButton>
            <DashButton variant="plainBlue" onClick={() => void backend.openProjectLink("issues")}>Report a problem</DashButton>
            <button type="button" className="protocol-advisory-link" onClick={() => void backend.openReleasesPage()}>Download update</button>
          </>
        );
      }
    `;
    expect(findOffenders("screens/Sample.tsx", good, linkClasses)).toEqual([]);
  });

  it("finds no bare link-styled action handlers in the renderer and keeps the allowlist fresh", () => {
    const offenders: string[] = [];
    const allowlistHits = new Map<string, number>(OTHER_LANE_PREFIXES.map((p) => [p, 0]));
    for (const full of walkTsx(SRC_ROOT)) {
      const rel = relative(SRC_ROOT, full).replace(/\\/g, "/");
      const found = findOffenders(rel, readFileSync(full, "utf8"), linkClasses);
      const allowEntry = OTHER_LANE_PREFIXES.find((prefix) => rel === prefix || rel.startsWith(prefix));
      if (allowEntry) {
        allowlistHits.set(allowEntry, (allowlistHits.get(allowEntry) ?? 0) + found.length);
        continue;
      }
      offenders.push(...found);
    }
    expect(offenders).toEqual([]);
    const staleAllowlist = [...allowlistHits.entries()].filter(([, count]) => count === 0).map(([prefix]) => prefix);
    expect(staleAllowlist).toEqual([]);
  }, 30_000);
});
