// Keeps converted screens converted (MP-14): a `.tsx` file listed in CONVERTED (a file, or every
// file under a directory) may not show text that bypasses the catalog: JSX text, or a literal in
// an attribute that is read or shown (`title`, `aria-label`, `placeholder`, …). Nor may it build a
// sentence from fragments: a copy button named from a noun, or a message given another message as a
// value, where a translator cannot control case, inflection or word order. Each later slice adds the
// paths it converts.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseSync, Visitor } from "vite";
import { describe, expect, it } from "vitest";

/** Paths under src/ whose `.tsx` files take their text from the catalog, by screen area. Each area's
 * pull request fills its own list. */
const AREAS: Record<string, string[]> = {
  shell: ["components/shell.tsx", "components/networkPicker.tsx"],

  lock: ["screens/LockScreen.tsx"],

  settings: ["screens/settings/About.tsx", "screens/settings/CoinJoin.tsx", "screens/settings/ConnectedApps.tsx", "screens/settings/General.tsx", "screens/settings/Identities.tsx", "screens/settings/LocalCurrency.tsx", "screens/settings/Privacy.tsx", "screens/settings/Security.tsx", "screens/settings/SettingsPage.tsx", "screens/settings/Updates.tsx", "screens/settings/Wallets.tsx", "screens/settings/parts.tsx"],

  components: ["components/basics.tsx", "components/button.tsx", "components/coins.tsx", "components/copy.tsx", "components/detail.tsx", "components/ReviewSummary.tsx", "components/TransferOutcome.tsx", "components/emptyArt.tsx", "components/history.tsx", "components/passphrase.tsx", "components/phrase.tsx", "components/qr.tsx", "components/sheet.tsx", "components/toast.tsx"],

  app: ["app/App.tsx", "screens/StoreRefusal.tsx", "screens/ShellDialogs.tsx", "screens/Routes.tsx", "screens/SavedLinks.tsx", "fiat/entry.tsx", "fiat/rates.tsx"],

  onboarding: ["screens/Onboarding.tsx", "screens/ForgotPassphrase.tsx", "screens/RecoveryPhrase.tsx", "screens/PreReleaseNotice.tsx", "fiat/consent.tsx"],

  home: ["screens/Overview.tsx", "screens/UnfinishedTransfersCard.tsx", "screens/ProtocolAdvisoryBanner.tsx", "screens/RestoredBanner.tsx", "screens/DroppedNoticeBanner.tsx", "screens/RestoredStatePanel.tsx"],

  activity: ["screens/SourceDetailSheet.tsx"],

  receive: ["screens/Receive.tsx"],

  pay: ["screens/pay"],

  contacts: ["screens/contacts"],

  dashpay: ["screens/dashpay/AboutDashPay.tsx", "screens/dashpay/AppConnectSheet.tsx", "screens/dashpay/Claim.tsx", "screens/dashpay/ConnectAppSheet.tsx", "screens/dashpay/DashPayCard.tsx", "screens/dashpay/EditProfileSheet.tsx", "screens/dashpay/JoinDashPay.tsx", "screens/dashpay/MyProfile.tsx", "screens/dashpay/Registration.tsx", "screens/dashpay/ShareSheet.tsx", "screens/dashpay/TopUpSheet.tsx", "screens/dashpay/Welcome.tsx", "screens/dashpay/WithdrawSheet.tsx"],

  coinjoin: ["screens/coinjoin"],

  notifications: ["screens/notifications"],

  masternodes: ["screens/masternodes/CreateProposalSheet.tsx", "screens/masternodes/MasternodesPage.tsx", "screens/masternodes/Mine.tsx", "screens/masternodes/MyMasternodes.tsx", "screens/masternodes/NameVoteSheet.tsx", "screens/masternodes/NamesTab.tsx", "screens/masternodes/NumbersSheet.tsx", "screens/masternodes/ProposalPane.tsx", "screens/masternodes/SharedPane.tsx", "screens/masternodes/StatusItem.tsx", "screens/masternodes/VoteSheet.tsx", "screens/masternodes/common.tsx", "screens/masternodes/credential.tsx"],

  tools: ["screens/tools"],

  transfer: ["screens/TransferSheet.tsx", "screens/PlatformMoveSheet.tsx", "screens/PlatformFundSheet.tsx", "screens/ShieldedSheet.tsx"],

  walletconnect: ["walletconnect"],
};

export const CONVERTED = Object.values(AREAS).flat();

/** Text that may stay literal: `file: [text, …]`. Keep it short and say why. */
const ALLOWED: Record<string, string[]> = {
  // URLs and the wallet file extension are data, including when used as a tooltip.
  "format/explorer.ts": ["https://insight.dash.org/insight/tx/", "https://insight.testnet.networks.dash.org/insight/tx/"],
  "format/walletName.ts": [".dash"],
  // Existing Activity copy pending its catalog conversion. Allow individual strings
  // so new copy in these modules still fails the check.
  "format/tx.ts": [
    "Sent to yourself", "Received with", "Received from", "Received via CoinJoin",
    "Sent to", "Payment to yourself", "Mined", "CoinJoin Mixing", "CoinJoin Collateral Payment",
    "CoinJoin Make Collateral Inputs", "CoinJoin Create Denominations", "CoinJoin Send", "Platform Transfer",
    "Dust Receive", "Data", "Masternode Registration", "Masternode Update", "Asset Lock", "Other", "(n/a)",
  ],
  "history/sourceRows.ts": [
    "Received on Platform", "Sent from Platform", "Moved to Dash wallet", "Sent to a Platform address",
    "Identity balance top-up", "Moved from Dash wallet", "From Shielded", "Moved to Shielded",
    "Recovered from an unfinished transfer", "Username payment refund", "Added to Shielded", "Moved to Platform",
    "Sent to Platform", "Received in Shielded", "Sent from Shielded", "Paid from Shielded", "Paid from Platform",
    "Cancel of an earlier move", "Cancel of an earlier payment",
  ],
  // The route header's hidden " to " between two pool names: needs a whole-sentence key.
  "screens/TransferSheet.tsx": ["to"],
  // The brand, the wordmark's name in every language (glossary).
  "components/basics.tsx": ["Dash"],
  // The Open URI field's placeholder: the dash: scheme, typed as is in every language.
  "screens/ShellDialogs.tsx": ["dash:"],
  // The proposal link's placeholder: the https:// scheme, typed as is in every language.
  "screens/masternodes/CreateProposalSheet.tsx": ["https://"],
};

/** Messages that take another message as a value on purpose: `file: [the value's key, …]`. Say why. */
const ALLOWED_FRAGMENTS: Record<string, string[]> = {
  // The rates disclosure is a whole sentence, set before or after another whole sentence.
  "fiat/consent.tsx": ["rates.disclosure"],
  // A choice's note and its vote count, set side by side with "·": no sentence around them.
  "screens/masternodes/NameVoteSheet.tsx": ["masternodes.names.sheet.choiceNote.…"],
};

/** Attributes whose value a user reads or hears. Props of our components that carry copy too. */
const TEXT_ATTRIBUTES = new Set(["title", "aria-label", "aria-description", "aria-placeholder", "aria-roledescription", "placeholder", "alt", "label", "text", "why", "confirm", "message", "submitLabel"]);

/** Functions whose arguments a user reads: a toast's text. */
const TEXT_CALLS = new Set(["showToast", "showShellToast"]);

const src = resolve(import.meta.dirname, "..");
const LETTER = /\p{L}/u;

function files(path: string): string[] {
  const full = join(src, path);
  if (!statSync(full).isDirectory()) return [full];
  return readdirSync(full, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".tsx"))
    .map((f) => join(full, f));
}

interface Node {
  type: string;
  start: number;
  [k: string]: unknown;
}

interface Module {
  file: string;
  source: string;
  values: Map<string, Node>;
  imports: Map<string, { from: string; name: string }>;
}

function parseModule(file: string, source: string) {
  const { program, errors } = parseSync(file, source, { lang: file.endsWith(".tsx") ? "tsx" : "ts" });
  if (errors.length) throw new Error(`${file}: ${errors[0].message}`);
  const module: Module = { file, source, values: new Map(), imports: new Map() };
  for (const statement of program.body as unknown as Node[]) {
    const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration as Node | null : statement;
    if (declaration?.type === "VariableDeclaration") {
      for (const binding of declaration.declarations as Node[]) {
        const id = binding.id as Node;
        if (id.type === "Identifier" && binding.init) module.values.set(id.name as string, binding.init as Node);
      }
    } else if (declaration?.type === "FunctionDeclaration" && declaration.id) {
      module.values.set((declaration.id as Node).name as string, declaration);
    } else if (statement.type === "ImportDeclaration" && statement.importKind !== "type") {
      const from = (statement.source as Node).value as string;
      if (!from.startsWith(".")) continue;
      for (const specifier of statement.specifiers as Node[]) {
        const imported = specifier.imported as Node | undefined;
        if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type" && imported?.type === "Identifier")
          module.imports.set((specifier.local as Node).name as string, { from, name: imported.name as string });
      }
    }
  }
  return { program, module };
}

function returnValues(statement: Node): Node[] {
  switch (statement.type) {
    case "ReturnStatement": return statement.argument ? [statement.argument as Node] : [];
    case "BlockStatement": return (statement.body as Node[]).flatMap(returnValues);
    case "IfStatement": return [statement.consequent, statement.alternate].flatMap((branch) => branch ? returnValues(branch as Node) : []);
    case "SwitchStatement": return (statement.cases as Node[]).flatMap((branch) => (branch.consequent as Node[]).flatMap(returnValues));
    case "TryStatement": return [statement.block, (statement.handler as Node | null)?.body, statement.finalizer]
      .flatMap((branch) => branch ? returnValues(branch as Node) : []);
    default: return [];
  }
}

function unwrap(node: Node): Node {
  return ["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "ParenthesizedExpression"].includes(node.type)
    ? unwrap(node.expression as Node) : node;
}

/** Hard-coded strings used as screen copy, including values imported from .ts modules. */
export function hardCoded(file: string, source: string, load = (path: string) => existsSync(path) ? readFileSync(path, "utf8") : undefined): string[] {
  const { program, module } = parseModule(file, source);
  const modules = new Map<string, Module | undefined>();
  const found: { origin: Module; at: number; text: string }[] = [];
  const visited = new Set<Node>();
  const add = (origin: Module, at: number, text: string) => {
    const trimmed = text.replace(/\s+/g, " ").trim();
    if (LETTER.test(trimmed)) found.push({ origin, at: at + text.search(/\S/), text: trimmed });
  };
  const binding = (origin: Module, e: Node): { origin: Module; value: Node } | undefined => {
    if (e.type !== "Identifier") return;
    const name = e.name as string;
    const local = origin === module ? undefined : origin.values.get(name);
    if (local) return { origin, value: unwrap(local) };
    const entry = origin.imports.get(name);
    if (!entry) return;
    const target = resolve(dirname(origin.file), entry.from);
    const files = target.endsWith(".ts") ? [target] : [target.replace(/\.js$/, "") + ".ts", join(target, "index.ts")];
    for (const path of files) {
      if (!modules.has(path)) {
        const imported = load(path);
        modules.set(path, imported === undefined ? undefined : parseModule(path, imported).module);
      }
      const imported = modules.get(path);
      const value = imported?.values.get(entry.name);
      if (imported && value) return { origin: imported, value: unwrap(value) };
    }
  };
  const literals = (origin: Module, raw: Node | null | undefined) => {
    if (!raw) return;
    const e = unwrap(raw);
    if (visited.has(e)) return;
    visited.add(e);
    if (e.type === "Literal" && typeof e.value === "string") add(origin, e.start, e.value);
    else if (e.type === "TemplateLiteral") {
      for (const q of e.quasis as { start: number; value: { cooked: string } }[]) add(origin, q.start, q.value.cooked);
      for (const expression of e.expressions as Node[]) literals(origin, expression);
    } else if (e.type === "ConditionalExpression") {
      literals(origin, e.consequent as Node);
      literals(origin, e.alternate as Node);
    } else if (e.type === "LogicalExpression" || (e.type === "BinaryExpression" && e.operator === "+")) {
      literals(origin, e.left as Node);
      literals(origin, e.right as Node);
    } else if (e.type === "Identifier") {
      const imported = binding(origin, e);
      if (imported) literals(imported.origin, imported.value);
    } else if (e.type === "CallExpression") {
      const imported = binding(origin, e.callee as Node);
      if (!imported || !["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(imported.value.type)) return;
      const body = imported.value.body as Node;
      if (visited.has(body)) return;
      if (body.type === "BlockStatement") {
        visited.add(body);
        for (const value of returnValues(body)) literals(imported.origin, value);
      } else literals(imported.origin, body);
    } else if (e.type === "MemberExpression") {
      const imported = binding(origin, e.object as Node);
      if (imported?.value.type !== "ObjectExpression") return;
      const lookup = e.property as Node;
      const name = lookup.type === "Literal" ? lookup.value : !e.computed ? lookup.name : undefined;
      for (const pair of imported.value.properties as Node[]) {
        if (pair.type !== "Property") continue;
        const key = pair.key as Node;
        if (name === undefined || name === (key.name ?? key.value)) literals(imported.origin, pair.value as Node);
      }
    }
  };
  const children = (nodes: Node[]) => {
    for (const c of nodes) if (c.type === "JSXExpressionContainer") literals(module, c.expression as Node);
  };
  new Visitor({
    CallExpression: (n) => {
      const callee = n.callee as unknown as Node;
      if (callee.type === "Identifier" && TEXT_CALLS.has(callee.name as string)) for (const a of n.arguments as unknown as Node[]) literals(module, a);
    },
    JSXText: (n) => add(module, n.start, n.value),
    JSXElement: (n) => children(n.children as unknown as Node[]),
    JSXFragment: (n) => children(n.children as unknown as Node[]),
    JSXAttribute: (n) => {
      const name = n.name.type === "JSXIdentifier" ? n.name.name : `${n.name.namespace.name}:${n.name.name.name}`;
      if (!TEXT_ATTRIBUTES.has(name) || !n.value) return;
      const v = n.value as unknown as Node;
      if (v.type === "Literal") literals(module, v);
      else if (v.type === "JSXExpressionContainer") literals(module, v.expression as Node);
    },
  }).visit(program);
  return found.sort((a, b) => a.origin.file.localeCompare(b.origin.file) || a.at - b.at).map(({ origin, at, text }) => {
    const line = origin.source.slice(0, at).split("\n").length;
    return origin === module ? `${line}: ${text}` : `${relative(src, origin.file)}:${line}: ${text}`;
  });
}

const MESSAGE_CALLS = new Set(["t", "tr", "tNow"]);

/** A call of `t` (or `tr`, `tNow`, `t.rich`) with a literal key, and that key. */
function messageKey(e: Node | null | undefined): string | null {
  if (e?.type !== "CallExpression") return null;
  const callee = e.callee as Node;
  const named = callee.type === "Identifier" ? MESSAGE_CALLS.has(callee.name as string) : callee.type === "MemberExpression" && (callee.object as Node).type === "Identifier" && MESSAGE_CALLS.has((callee.object as Node).name as string);
  const [key] = e.arguments as Node[];
  return named ? keyText(key) : null;
}

/** A message key as written: a literal, a template (`a.${k}` reads "a.…"), or either side of `?:`. */
function keyText(key: Node | undefined): string | null {
  if (key?.type === "Literal" && typeof key.value === "string") return key.value;
  if (key?.type === "TemplateLiteral") return (key.quasis as { value: { cooked: string } }[]).map((q) => q.value.cooked).join("…");
  if (key?.type !== "ConditionalExpression") return null;
  const [a, b] = [keyText(key.consequent as Node), keyText(key.alternate as Node)];
  return a !== null && b !== null ? `${a} | ${b}` : null;
}

/** The sentences a `.tsx` source builds from fragments, as `line: what`: a CopyValue named from a
 * noun (`label=`, read in "Copy {label}"), and a message given another message as a value. */
export function fragments(file: string, source: string): string[] {
  const { program, errors } = parseSync(file, source, { lang: "tsx" });
  if (errors.length) throw new Error(`${file}: ${errors[0].message}`);
  const found: { at: number; text: string }[] = [];
  new Visitor({
    JSXOpeningElement: (n) => {
      const name = n.name as unknown as Node;
      if (name.type !== "JSXIdentifier" || name.name !== "CopyValue") return;
      for (const a of n.attributes as unknown as Node[])
        if (a.type === "JSXAttribute" && (a.name as Node).name === "label") found.push({ at: a.start, text: "CopyValue label=" });
    },
    CallExpression: (n) => {
      const outer = messageKey(n as unknown as Node);
      const values = (n.arguments as unknown as Node[])[1];
      if (outer === null || values?.type !== "ObjectExpression") return;
      for (const p of values.properties as Node[]) {
        const inner = p.type === "Property" ? messageKey(p.value as Node) : null;
        if (inner !== null) found.push({ at: p.start, text: `${outer} takes ${inner}` });
      }
    },
  }).visit(program);
  const line = (at: number) => source.slice(0, at).split("\n").length;
  return found.sort((a, b) => a.at - b.at).map((f) => `${line(f.at)}: ${f.text}`);
}

describe("converted screens", () => {
  for (const path of CONVERTED)
    for (const file of files(path)) {
      const name = relative(src, file);
      it(`${name} has no hard-coded user-visible text`, () => {
        const found = hardCoded(file, readFileSync(file, "utf8")).filter((f) => {
          const [location, text] = f.split(/: (.*)/s);
          const origin = location.includes(":") ? location.slice(0, location.lastIndexOf(":")) : name;
          return !ALLOWED[origin]?.includes(text);
        });
        expect(found).toEqual([]);
      });
      it(`${name} builds no sentence from fragments`, () => {
        const allowed = ALLOWED_FRAGMENTS[name] ?? [];
        expect(fragments(file, readFileSync(file, "utf8")).filter((f) => !allowed.some((key) => f.endsWith(` takes ${key}`)))).toEqual([]);
      });
    }

  it("catches JSX text, text attributes and literal children, and leaves code alone", () => {
    const found = hardCoded(
      "probe.tsx",
      [
        "export const A = ({ on }: { on: boolean }) => (",
        '  <div title="Hello" aria-label={on ? "Shown" : "Hidden"} className="no-copy" data-testid="x-y">',
        "    Some text {on && \"Yes\"} {`Count ${1}`} {t('ok')} {'…'}",
        '    <input placeholder="Type here" />',
        '    <Card why={"Because"} id="raw-id" />',
        '    <p title={"Copy " + name}>{name ?? "Nobody"}{"Left" || name}</p>',
        '    <i title={`${label ?? "Unnamed wallet"}`} />',
        "  </div>",
        ");",
      'showToast("Copied"); showShellToast("Saved"); other("not-copy");',
      ].join("\n"),
    );
    expect(found).toEqual(["2: Hello", "2: Shown", "2: Hidden", "3: Some text", "3: Yes", "3: Count", "4: Type here", "5: Because", "6: Copy", "6: Nobody", "6: Left", "7: Unnamed wallet", "10: Copied", "10: Saved"]);
  });

  it("finds copy imported from a helper, constant and code mapping", () => {
    const model = [
      'export const label = "A fixed label";',
      'export function describe() { if (known) return "A fixed outcome"; return t("unknown"); }',
      'export const reasons = { known: "A fixed reason", unknown: () => t("unknown") } as const;',
      'export const greeting = t("greeting");',
      'export const testId = "probe";',
    ].join("\n");
    const screen = [
      'import { label as heading, describe, reasons, greeting, testId } from "./model";',
      'export const A = () => <div title={heading} id={testId}>{describe()}{reasons[code]}{greeting}</div>;',
    ].join("\n");
    const found = hardCoded(join(src, "probe.tsx"), screen, (file) => file === join(src, "model.ts") ? model : undefined);
    expect(found).toEqual([
      "model.ts:1: A fixed label",
      "model.ts:2: A fixed outcome",
      "model.ts:3: A fixed reason",
    ]);
  });

  it("catches a copy button named from a noun and a message given another message", () => {
    const found = fragments(
      "probe.tsx",
      [
        "export const A = () => (",
        '  <div title={t("a.sentence", { theme: t("a.noun") })}>',
        '    <CopyValue value={v} label={t("a.address")} />',
        '    <CopyValue value={v} action={t("a.copyAddress")} />',
        '    {t.rich("a.rich", { who: tr("a.name"), count: 2, link: <b>{t("a.link")}</b> })}',
        '    {t("a.line", { note: t(`a.note.${kind}`) })}',
        '    {t("a.hint", { theme: t(dark ? "a.dark" : "a.light") })}',
        "  </div>",
        ");",
      ].join("\n"),
    );
    expect(found).toEqual(["2: a.sentence takes a.noun", "3: CopyValue label=", "5: a.rich takes a.name", "6: a.line takes a.note.…", "7: a.hint takes a.dark | a.light"]);
  });
});
