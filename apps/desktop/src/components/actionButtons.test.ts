import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync } from "vite";
import { describe, expect, it } from "vitest";

const SRC_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

// Explicit allowlist of non-action chrome and data-table row-open classes that share transparent
// link styling. The staleness check fails if an entry stops matching CSS/TSX.
const ALLOWED_LINK_CLASSES = new Set([
  "status-button", // 24 px desktop footer status-bar chrome
  "table-open", // Data-table master-detail row trigger (Activity table date, Peers address)
]);

// Explicit allowlist of bare class names always treated as link styling.
const FORBIDDEN_LINK_CLASS_NAMES = new Set(["link", "text-link"]);

// Backend/model helpers that open an external browser page, explorer, or docs URL.
const EXTERNAL_OPENER_RE =
  /\b(?:openProjectLink|openReleasesPage|openReleases|openNotes|openTxInExplorer|dexOpenExplorer|giftCardOpenTerms)\s*\(|\bactions\.report\s*\(/;

interface JsxTag {
  name: string;
  line: number;
  attrs: Map<string, string>;
}

/** Collect CSS class names across all renderer stylesheets styled as bare transparent link text
 *  (transparent/none background without a visible border, combined with link-blue colour or
 *  underlined text). */
function findLinkClasses(stylesheets: string[]): Set<string> {
  const propsByClass = new Map<string, { transparentBg: boolean; linkBlue: boolean; underlined: boolean; hasBorder: boolean }>();
  for (const css of stylesheets) {
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
    for (const match of stripped.matchAll(/([^{}]+)\{([^{}]+)\}/g)) {
      const [, selectors, body] = match;
      let transparentBg = false;
      let linkBlue = false;
      let underlined = false;
      let hasBorder = false;
      for (const rawDecl of body.split(";")) {
        const colon = rawDecl.indexOf(":");
        if (colon === -1) continue;
        const prop = rawDecl.slice(0, colon).trim().toLowerCase();
        const val = rawDecl.slice(colon + 1).trim();
        if ((prop === "background" || prop === "background-color") && /^(?:transparent|none)\b/i.test(val)) {
          transparentBg = true;
        } else if (prop === "color" && /var\(--dw-role-text-link\)/.test(val)) {
          linkBlue = true;
        } else if ((prop === "text-decoration" || prop === "text-decoration-line") && /\bunderline\b/i.test(val)) {
          underlined = true;
        } else if (prop === "border" && !/^(?:0|0px|none)\b/i.test(val)) {
          hasBorder = true;
        }
      }
      if (!transparentBg && !linkBlue && !underlined && !hasBorder) continue;
      for (const sel of selectors.split(",")) {
        const trimmed = sel.trim();
        // Match standalone class rules (e.g. `.foo` or `button.foo`), skipping pseudo-states,
        // combinators, and modifier compounds like `.gift-preset-btn.is-selected`.
        const single = trimmed.match(/^(?:[a-z][a-z0-9-]*)?\.([a-zA-Z_-][a-zA-Z0-9_-]*)$/);
        if (!single) continue;
        const cls = single[1];
        const entry = propsByClass.get(cls) ?? { transparentBg: false, linkBlue: false, underlined: false, hasBorder: false };
        if (transparentBg) entry.transparentBg = true;
        if (linkBlue) entry.linkBlue = true;
        if (underlined) entry.underlined = true;
        if (hasBorder) entry.hasBorder = true;
        propsByClass.set(cls, entry);
      }
    }
  }
  const classes = new Set<string>(FORBIDDEN_LINK_CLASS_NAMES);
  for (const [cls, props] of propsByClass) {
    if (props.transparentBg && !props.hasBorder && (props.linkBlue || props.underlined) && !ALLOWED_LINK_CLASSES.has(cls)) {
      classes.add(cls);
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

/** Parse TSX via Vite's Oxc parser and collect JSX opening elements with their attributes. */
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
      if (typeof tagName === "string") {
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

function hasClassToken(className: string, cls: string): boolean {
  return new RegExp(`(?<![a-zA-Z0-9_-])${cls}(?![a-zA-Z0-9_-])`).test(className);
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

    const variant = attrs.get("variant") ?? "";
    if (variant === "link" || /["']link["']/.test(variant)) {
      const id = attrs.get("data-testid") ? ` (${attrs.get("data-testid")})` : "";
      offenders.push(`${file}:${line} <${name} variant="link">${id} uses link variant for an action; use DashButton`);
      continue;
    }

    if (name === "DashButton") {
      if (variant === "plainBlue" || /["']plainBlue["']/.test(variant)) {
        if (!isAllowedExternalPlainBlue(file, attrs)) {
          const id = attrs.get("data-testid") ? ` (${attrs.get("data-testid")})` : "";
          offenders.push(`${file}:${line} <DashButton variant="plainBlue">${id} performs an in-app action; use filledBlue, tintedBlue, tintedGray, or tintedWhite`);
        }
      }
      continue;
    }

    const onClick = attrs.get("onClick") ?? "";
    if (!onClick || EXTERNAL_OPENER_RE.test(onClick)) continue;

    if (attrs.get("role") === "link") {
      const id = attrs.get("data-testid") ? ` (${attrs.get("data-testid")})` : "";
      offenders.push(`${file}:${line} <${name} role="link">${id} performs an in-app action; use DashButton`);
      continue;
    }

    const className = attrs.get("className") ?? "";
    for (const cls of linkClasses) {
      if (hasClassToken(className, cls)) {
        const id = attrs.get("data-testid") ? ` (${attrs.get("data-testid")})` : "";
        offenders.push(`${file}:${line} <${name} className="...${cls}...">${id} uses link styling for an in-app action; use DashButton`);
        break;
      }
    }
  }
  return offenders;
}

function walkFiles(dir: string, predicate: (name: string) => boolean): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, predicate));
    else if (predicate(entry.name)) out.push(full);
  }
  return out;
}

describe("action buttons must not use bare link styling", () => {
  const cssFiles = walkFiles(SRC_ROOT, (name) => name.endsWith(".css") && name !== "tokens.generated.css");
  const stylesheets = cssFiles.map((f) => readFileSync(f, "utf8"));
  const linkClasses = findLinkClasses(stylesheets);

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
            <CustomButton variant="link" onClick={() => doThing()}>Link variant</CustomButton>
            <button type="button" className="text-link" onClick={() => doThing()}>Text link</button>
            <button type="button" className="link" onClick={() => doThing()}>Bare link</button>
            <button type="button" className="protocol-advisory-link" data-testid="bad-link" onClick={() => doThing()}>Details</button>
            <span role="link" onClick={() => doThing()}>Role link</span>
          </>
        );
      }
    `;
    const found = findOffenders("screens/Sample.tsx", bad, linkClasses);
    expect(found).toHaveLength(10);
  });

  it("detects transparent underlined button classes from any stylesheet", () => {
    const customLinkClasses = findLinkClasses([
      `.hero-note-link { background: transparent; border: 0; color: inherit; text-decoration: underline; }`,
    ]);
    const bad = `
      export function Sample() {
        return <button type="button" className="hero-note-link" onClick={() => openSheet()}>What can I do?</button>;
      }
    `;
    expect(findOffenders("screens/Sample.tsx", bad, customLinkClasses)).toHaveLength(1);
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
            <DashButton variant="tintedWhite" onClick={() => doThing()}>On dark surface</DashButton>
            <DashButton variant="plainBlue" onClick={() => void backend.openProjectLink("issues")}>Report a problem</DashButton>
            <DashButton variant="plainBlue" onClick={() => void backend.giftCardOpenTerms()}>Terms</DashButton>
            <DashButton variant="plainBlue" onClick={() => void backend.dexOpenExplorer(url)}>Explorer</DashButton>
            <button type="button" className="protocol-advisory-link" onClick={() => void backend.openReleasesPage()}>Download update</button>
          </>
        );
      }
    `;
    expect(findOffenders("screens/Sample.tsx", good, linkClasses)).toEqual([]);
  });

  it("finds no bare link-styled action handlers in the renderer and keeps the allowlist fresh", () => {
    const offenders: string[] = [];
    const allowedClassHits = new Map<string, number>([...ALLOWED_LINK_CLASSES].map((c) => [c, 0]));
    for (const full of walkFiles(SRC_ROOT, (name) => name.endsWith(".tsx") && !name.endsWith(".test.tsx"))) {
      const rel = relative(SRC_ROOT, full).replace(/\\/g, "/");
      const src = readFileSync(full, "utf8");
      offenders.push(...findOffenders(rel, src, linkClasses));
      for (const cls of ALLOWED_LINK_CLASSES) {
        if (hasClassToken(src, cls)) allowedClassHits.set(cls, (allowedClassHits.get(cls) ?? 0) + 1);
      }
    }
    expect(offenders).toEqual([]);
    const staleAllowed = [...allowedClassHits.entries()].filter(([, count]) => count === 0).map(([cls]) => cls);
    expect(staleAllowed).toEqual([]);
  }, 30_000);
});
