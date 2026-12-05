import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

// Files currently owned by concurrent UI lanes; remove each entry once its lane merges.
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

/** Skip a quoted JS/JSX string or template literal starting at `start`. */
function skipQuoted(src: string, start: number): number {
  const quote = src[start];
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (quote === "`" && ch === "$" && src[i + 1] === "{") {
      i = skipBraces(src, i + 1);
      continue;
    }
    if (ch === quote) return i + 1;
    i++;
  }
  return i;
}

/** Skip a balanced `{ ... }` expression starting at `start`. */
function skipBraces(src: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipQuoted(src, i);
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      i = nl === -1 ? src.length : nl + 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end === -1 ? src.length : end + 2;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return i;
}

/** Extract opening/self-closing JSX tags for `<a>`, `<button>`, and `<DashButton>`. */
function scanJsxTags(src: string): JsxTag[] {
  const tags: JsxTag[] = [];
  let line = 1;
  const advanceLines = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (src[k] === "\n") line++;
  };

  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      const next = nl === -1 ? src.length : nl + 1;
      advanceLines(i, next);
      i = next;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      const next = end === -1 ? src.length : end + 2;
      advanceLines(i, next);
      i = next;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const next = skipQuoted(src, i);
      advanceLines(i, next);
      i = next;
      continue;
    }
    if (ch === "<") {
      const rest = src.slice(i + 1);
      const nameMatch = /^(DashButton|button|a)(?=[\s/>])/.exec(rest);
      if (nameMatch) {
        // Avoid matching TypeScript generic type arguments like `Array<a ...>` or `fn<a>(`.
        const prev = src.slice(Math.max(0, i - 1), i);
        if (nameMatch[1] === "a" && /[a-zA-Z0-9_$]/.test(prev)) {
          i++;
          continue;
        }
        const tagLine = line;
        const name = nameMatch[1];
        let j = i + 1 + name.length;
        const attrs = new Map<string, string>();
        let closed = false;
        while (j < src.length) {
          while (j < src.length && /\s/.test(src[j])) j++;
          if (src[j] === ">" || (src[j] === "/" && src[j + 1] === ">")) {
            j += src[j] === "/" ? 2 : 1;
            closed = true;
            break;
          }
          if (src[j] === "{") {
            j = skipBraces(src, j);
            continue;
          }
          const attrMatch = /^([a-zA-Z_:$][a-zA-Z0-9_.:$-]*)/.exec(src.slice(j));
          if (!attrMatch) break;
          const attrName = attrMatch[1];
          j += attrName.length;
          while (j < src.length && /\s/.test(src[j])) j++;
          if (src[j] === "=") {
            j++;
            while (j < src.length && /\s/.test(src[j])) j++;
            if (src[j] === '"' || src[j] === "'") {
              const end = skipQuoted(src, j);
              attrs.set(attrName, src.slice(j + 1, end - 1));
              j = end;
            } else if (src[j] === "{") {
              const end = skipBraces(src, j);
              attrs.set(attrName, src.slice(j + 1, end - 1).trim());
              j = end;
            }
          } else {
            attrs.set(attrName, "true");
          }
        }
        if (closed) {
          tags.push({ name, line: tagLine, attrs });
          advanceLines(i, j);
          i = j;
          continue;
        }
      }
    }
    if (ch === "\n") line++;
    i++;
  }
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
  for (const tag of scanJsxTags(src)) {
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
            <a onClick={() => doThing()}>Click me</a>
            <a href="#" onClick={() => doThing()}>Hash action</a>
            <DashButton variant="plainBlue" data-testid="bad-action" onClick={() => doThing()}>Do it</DashButton>
            <DashButton variant={ok ? "filledBlue" : "plainBlue"} onClick={() => doThing()}>Conditional</DashButton>
            <button type="button" className="protocol-advisory-link" data-testid="bad-link" onClick={() => doThing()}>Details</button>
          </>
        );
      }
    `;
    const found = findOffenders("screens/Sample.tsx", bad, linkClasses);
    expect(found).toHaveLength(5);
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

  it("finds no bare link-styled action handlers in the renderer", () => {
    const offenders: string[] = [];
    for (const full of walkTsx(SRC_ROOT)) {
      const rel = relative(SRC_ROOT, full).replace(/\\/g, "/");
      if (OTHER_LANE_PREFIXES.some((prefix) => rel === prefix || rel.startsWith(prefix))) continue;
      offenders.push(...findOffenders(rel, readFileSync(full, "utf8"), linkClasses));
    }
    expect(offenders).toEqual([]);
  });
});
