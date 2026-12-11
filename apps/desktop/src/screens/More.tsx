// More (compact layout): every destination the tab bar leaves out, as a phone's grouped list. The
// DashPay profile (or the way to join) heads it; then what everyone uses (Buy & sell, Explore,
// Security, Settings, Help & support); then the wallet's state; then one Advanced group (CoinJoin,
// Masternodes, Tools, WalletConnect), folded until it is opened once and remembered after. Settings,
// Tools and Help & support are lists of their own, pushed over the hub. One search finds every
// destination wherever it lives, Advanced or not, and each row opens its page on the stack; Back
// returns to the list it was opened from.

import { useDeferredValue, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import type { WalletSummary } from "../api/generated/types";
import { useBackend } from "../api/queries";
import { useLaunch } from "../app/App";
import { device } from "../app/device";
import { useSubPage } from "../app/navigation";
import type { SettingsTab, ToolsTab } from "../app/ui";
import { navigate, ui, useUi } from "../app/ui";
import { badgeText, type ChipState } from "../components/shell";
import { copyWithToast } from "../components/toast";
import { walletAvatarLetter } from "../format/walletName";
import { useT } from "../i18n";
import { useModel } from "../onboarding/model";
import { Avatar } from "./contacts/Avatar";
import { FailedLink, LinkOpener, SupportSheet } from "./settings/About";

export interface MoreProps {
  wallet: WalletSummary | undefined;
  /** The DashPay state the top bar's chip reads: the profile card follows it. */
  chip: ChipState;
  joined: boolean;
  explore: boolean;
  walletConnect: boolean;
  masternodes: { shown: boolean; badge: number };
  canLock: boolean;
  onLock: () => void;
  /** Unlocked for mixing only: More offers the full unlock the status bar offers on a desktop. */
  mixingOnly: boolean;
  syncText: string;
}

interface Row {
  id: string;
  title: string;
  hint?: string;
  value?: string;
  badge?: number;
  icon: ReactNode;
  tone?: "blue" | "green" | "orange" | "deep" | "gray";
  run: () => void;
  /** A list of its own: the row's chevron leads to more rows, not to a page. */
  section?: boolean;
  /** What the row's end shows: a chevron for a page (the default), nothing for an action done in
   * place or in a sheet, an arrow for a page that opens in the browser. */
  kind?: "page" | "action" | "external";
}

/** The lists pushed over the hub. */
type Section = "settings" | "tools" | "help";

// The list the hub had open when a row on it opened a page: Back to the hub shows it again. A tab
// bar tap on More starts at the hub (resetMore).
let openSection: Section | null = null;
const sectionWatchers = new Set<() => void>();
const setOpenSection = (s: Section | null) => {
  openSection = s;
  for (const w of sectionWatchers) w();
};

/** The More tab tapped: the hub, with no list pushed over it. */
export function resetMore() {
  if (openSection !== null) setOpenSection(null);
}

function useOpenSection(): Section | null {
  return useSyncExternalStore(
    (w) => {
      sectionWatchers.add(w);
      return () => void sectionWatchers.delete(w);
    },
    () => openSection,
    () => null,
  );
}

// Whether Advanced is open, per device: a convenience, so storage that throws or is empty only
// means the default.
const ADVANCED_KEY = "dw.more.advanced";
function readAdvanced(): boolean | null {
  try {
    const v = localStorage.getItem(ADVANCED_KEY);
    return v === null ? null : v === "1";
  } catch {
    return null;
  }
}
function writeAdvanced(open: boolean) {
  try {
    localStorage.setItem(ADVANCED_KEY, open ? "1" : "0");
  } catch {
    // Not kept: the group opens folded next time.
  }
}

/** The settings More lists under Settings; Security is on the hub, and CoinJoin's are on CoinJoin's page. */
const SETTINGS_TABS: SettingsTab[] = ["general", "wallets", "backups", "advanced", "about"];
const TOOLS_TABS: ToolsTab[] = ["information", "console", "peers", "repair", "addressBook", "signVerify", "psbt", "coinSelection"];

const ICONS = {
  buySell: <path d="M5 8.5h13m-3.5-3.5L18 8.5 14.5 12M19 15.5H6m3.5 3.5L6 15.5 9.5 12" />,
  coinJoin: (
    <>
      <circle cx="9.5" cy="12" r="5" />
      <circle cx="14.5" cy="12" r="5" />
    </>
  ),
  explore: <path d="M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16Zm3.4 4.6-2.2 4.6-4.6 2.2 2.2-4.6 4.6-2.2Z" />,
  masternodes: (
    <>
      <rect x="4.5" y="4.5" width="15" height="6" rx="1.4" />
      <rect x="4.5" y="13.5" width="15" height="6" rx="1.4" />
      <path d="M8 7.5h.01M8 16.5h.01" />
    </>
  ),
  walletConnect: <path d="M6.5 9a7.8 7.8 0 0 1 11 0M4 12.4l2.8 2.8 2.8-2.8 2.4 2.4 2.4-2.4 2.8 2.8 2.8-2.8" />,
  profile: (
    <>
      <circle cx="12" cy="8.5" r="3.6" />
      <path d="M5 19.5c.8-3.6 3.6-5.4 7-5.4s6.2 1.8 7 5.4" />
    </>
  ),
  notifications: (
    <>
      <path d="M6.5 16.5v-5.5a5.5 5.5 0 0 1 11 0v5.5l1.6 1.6H4.9l1.6-1.6Z" />
      <path d="M10.2 20.5h3.6" />
    </>
  ),
  marketplace: <path d="M4.5 9.5 6 5h12l1.5 4.5M4.5 9.5h15M4.5 9.5v9a1 1 0 0 0 1 1h13a1 1 0 0 0 1-1v-9M9.5 19.5v-5h5v5" />,
  settings: (
    <>
      <circle cx="12" cy="12" r="2.8" />
      <path d="M12 3.5v2.6M12 17.9v2.6M3.5 12h2.6M17.9 12h2.6M6 6l1.8 1.8M16.2 16.2 18 18M6 18l1.8-1.8M16.2 7.8 18 6" />
    </>
  ),
  security: <path d="M12 3.5 5 6.3v5.2c0 4.3 2.9 7.6 7 9 4.1-1.4 7-4.7 7-9V6.3l-7-2.8Zm-3 8.6 2.2 2.2 4-4.2" />,
  help: <path d="M12 20a8 8 0 1 0 0-16 8 8 0 0 0 0 16Zm-2.3-10.3a2.4 2.4 0 1 1 3.4 2.2c-.7.3-1.1.9-1.1 1.6v.6m0 2.7v.2" />,
  tools: <path d="M14.5 5.5a3.5 3.5 0 0 0-4.6 4.4L4.5 15.3a1.6 1.6 0 0 0 2.2 2.2l5.4-5.4a3.5 3.5 0 0 0 4.4-4.6l-2.2 2.2-2-.4-.4-2 2.6-1.8Z" />,
  lock: (
    <>
      <rect x="5.5" y="10.5" width="13" height="9.5" rx="1.8" />
      <path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5" />
    </>
  ),
  sync: <path d="M19 12a7 7 0 0 1-12.2 4.7M5 12a7 7 0 0 1 12.2-4.7M17.5 4v3.5H14M6.5 20v-3.5H10" />,
  eye: (
    <>
      <path d="M3 12s3.3-6 9-6 9 6 9 6-3.3 6-9 6-9-6-9-6Z" />
      <circle cx="12" cy="12" r="2.8" />
    </>
  ),
  chat: <path d="M5 6.5A2.5 2.5 0 0 1 7.5 4h9A2.5 2.5 0 0 1 19 6.5v7a2.5 2.5 0 0 1-2.5 2.5H11l-4 3.5V16h0A2 2 0 0 1 5 14V6.5Z" />,
  flag: <path d="M6 20.5V4.5m0 1h10.5l-2 3.5 2 3.5H6" />,
  globe: <path d="M12 20a8 8 0 1 0 0-16 8 8 0 0 0 0 16Zm-8-8h16M12 4c2.2 2.2 3.2 5 3.2 8s-1 5.8-3.2 8c-2.2-2.2-3.2-5-3.2-8s1-5.8 3.2-8Z" />,
  code: <path d="m8.5 8-4 4 4 4m7-8 4 4-4 4M13.5 5.5l-3 13" />,
  info: <path d="M12 20a8 8 0 1 0 0-16 8 8 0 0 0 0 16Zm0-9v5m0-8.2v.2" />,
};

const SETTINGS_ICONS: Record<SettingsTab, { icon: ReactNode; tone: Row["tone"] }> = {
  general: { icon: ICONS.settings, tone: "gray" },
  security: { icon: ICONS.security, tone: "blue" },
  wallets: { icon: <path d="M4.5 7.5a2 2 0 0 1 2-2h11v3M4.5 7.5v10a2 2 0 0 0 2 2h13v-11h-13a2 2 0 0 1-2-1Zm11.5 6.5h.01" />, tone: "green" },
  coinjoin: { icon: ICONS.coinJoin, tone: "deep" },
  backups: { icon: <path d="M12 20a8 8 0 1 0-8-8m0 0-2.5-2.5M4 12l2.5-2.5M12 8v4l2.8 1.8" />, tone: "blue" },
  advanced: { icon: <path d="M5 7h8m3 0h3M5 17h3m3 0h8M13 5v4M8 15v4" />, tone: "gray" },
  about: { icon: ICONS.info, tone: "gray" },
};

const TOOLS_ICONS: Record<ToolsTab, ReactNode> = {
  information: ICONS.info,
  console: <path d="M4.5 5.5h15v13h-15zM8 10l2.5 2L8 14m4.5 0H16" />,
  peers: <path d="M12 6.5v4M7.5 17l3-4.5m6 4.5-3-4.5M12 6.5a2 2 0 1 0 0-.01ZM6 19a2 2 0 1 0 0-.01ZM18 19a2 2 0 1 0 0-.01Z" />,
  repair: ICONS.tools,
  addressBook: <path d="M6.5 4.5h11v15h-11a1.5 1.5 0 0 1-1.5-1.5V6a1.5 1.5 0 0 1 1.5-1.5Zm2.5 0v15m3.5-10h3" />,
  signVerify: <path d="M5 19l1-4L15.5 5.5l3 3L9 18l-4 1Zm8.5-11.5 3 3M12 19h7" />,
  psbt: <path d="M7 4.5h7l4 4v11H7zM14 4.5v4h4M9.5 13h6m-6 3h4" />,
  coinSelection: (
    <>
      <ellipse cx="12" cy="7" rx="6.5" ry="2.5" />
      <path d="M5.5 7v5c0 1.4 2.9 2.5 6.5 2.5s6.5-1.1 6.5-2.5V7M5.5 12v5c0 1.4 2.9 2.5 6.5 2.5s6.5-1.1 6.5-2.5v-5" />
    </>
  ),
};

const Chevron = () => (
  <svg viewBox="0 0 20 20" aria-hidden="true" className="more-row-chevron">
    <path d="m7.5 4.5 5.5 5.5-5.5 5.5" />
  </svg>
);

const External = () => (
  <svg viewBox="0 0 20 20" aria-hidden="true" className="more-row-chevron more-row-external">
    <path d="M7 13 13.5 6.5M8 6.5h5.5V12" />
  </svg>
);

function RowIcon({ row }: { row: Pick<Row, "icon" | "tone"> }) {
  return (
    <span className={`more-row-icon is-${row.tone ?? "blue"}`}>
      <svg viewBox="0 0 24 24" aria-hidden="true">
        {row.icon}
      </svg>
    </span>
  );
}

function MoreRow({ row }: { row: Row }) {
  return (
    <li>
      <button type="button" className="more-row" data-testid={`more-${row.id}`} onClick={row.run}>
        <RowIcon row={row} />
        <span className="more-row-text">
          <span className="more-row-title">{row.title}</span>
          {row.hint && <span className="more-row-hint">{row.hint}</span>}
        </span>
        {row.value && (
          <span className="more-row-value">
            <bdi>{row.value}</bdi>
          </span>
        )}
        {!!row.badge && <span className="toolbar-badge more-row-badge">{badgeText(row.badge)}</span>}
        {row.kind === "external" ? <External /> : row.kind !== "action" && <Chevron />}
      </button>
    </li>
  );
}

function Group({ id, title, rows }: { id: string; title?: string; rows: Row[] }) {
  if (rows.length === 0) return null;
  return (
    <section className="more-section" aria-labelledby={title ? `more-${id}-title` : undefined} data-testid={`more-group-${id}`}>
      {title && (
        <h2 className="more-section-title" id={`more-${id}-title`}>
          {title}
        </h2>
      )}
      <ul className="more-group" role="list">
        {rows.map((r) => (
          <MoreRow key={r.id} row={r} />
        ))}
      </ul>
    </section>
  );
}

/** The hub's first card: the DashPay profile once there is one (or the status that would say so is
 * still loading), else the way to join, once. */
/** Whether More's profile row leads to the profile, not to Join: a username (or one in contest), or a
 * status that proves nothing yet about one (startup, loading). */
const hasProfile = (chip: ChipState, joined: boolean) => (joined && chip?.kind !== "registering") || chip?.kind === "identity" || chip?.kind === "contest";

function ProfileCard({ wallet, chip, joined }: { wallet: WalletSummary | undefined; chip: ChipState; joined: boolean }) {
  const t = useT();
  const named = chip === null ? null : chip.kind === "identity" ? chip.username : chip.label;
  const profile = hasProfile(chip, joined);
  const title = named ? `@${named}` : profile ? t("routes.profile") : t("routes.joinDashPay");
  const hint = profile ? t("shell.mobile.more.profileOpen") : chip?.kind === "registering" ? t("shell.mobile.more.profilePending") : t("shell.mobile.more.profileJoin");
  return (
    <button type="button" className="more-profile" data-testid={profile ? "more-profile" : "more-joinDashPay"} onClick={() => navigate(profile ? "profile" : "joinDashPay")}>
      {chip?.kind === "identity" ? (
        <Avatar letters={walletAvatarLetter(named ?? wallet?.name ?? "?")} size="pane" identity={chip.identity} own walletId={wallet?.walletId} />
      ) : (
        <span className="more-profile-join" aria-hidden="true">
          <svg viewBox="0 0 24 24">{ICONS.profile}</svg>
        </span>
      )}
      <span className="more-row-text">
        <span className="more-profile-title">
          <bdi>{title}</bdi>
        </span>
        <span className="more-row-hint">{hint}</span>
      </span>
      <Chevron />
    </button>
  );
}

export function MorePage({ wallet, chip, joined, explore, walletConnect, masternodes, canLock, onLock, mixingOnly, syncText }: MoreProps) {
  const t = useT();
  const launch = useLaunch();
  const backend = useBackend();
  const [opener] = useState(() => new LinkOpener(backend));
  useModel(opener);
  const discreet = useUi((s) => s.discreet);
  const [query, setQuery] = useState("");
  const [support, setSupport] = useState(false);
  const q = useDeferredValue(query).trim().toLocaleLowerCase();
  const section = useOpenSection();
  const [advanced, setAdvanced] = useState(() => readAdvanced() ?? masternodes.shown);
  // A wallet that turns out to hold masternode keys opens Advanced, unless it was folded by hand.
  useEffect(() => {
    if (masternodes.shown && readAdvanced() === null) setAdvanced(true);
  }, [masternodes.shown]);
  const sectionTitle = section === "settings" ? t("routes.settings") : section === "tools" ? t("routes.tools") : t("shell.mobile.more.help");
  useSubPage(section !== null, sectionTitle, () => setOpenSection(null));
  // A link that failed to open is about the list it was tapped in.
  useEffect(() => opener.clear(), [opener, section]);
  // A list's pages come back to the list: a page opened from it leaves it open under the page.
  const open = (s: Section) => () => {
    device.haptic("selection");
    setQuery("");
    setOpenSection(s);
  };

  const settingsRows: Row[] = SETTINGS_TABS.map((tab) => ({
    id: `settings-${tab}`,
    title: t(`settings.tabs.${tab}`),
    hint: t(`shell.mobile.more.hints.${tab}`),
    ...SETTINGS_ICONS[tab],
    run: () => navigate("settings", { settingsTab: tab }),
  }));
  const toolsRows: Row[] = TOOLS_TABS.map((tab) => ({
    id: `tools-${tab}`,
    title: t(`tools.tabs.${tab}`),
    hint: t(`shell.mobile.more.hints.${tab}`),
    icon: TOOLS_ICONS[tab],
    tone: "gray",
    run: () => navigate("tools", { toolsTab: tab }),
  }));
  const helpRows: Row[] = [
    { id: "help-contact", title: t("settings.about.support.open"), hint: t("shell.mobile.more.hints.contact"), icon: ICONS.chat, tone: "blue", kind: "action", run: () => setSupport(true) },
    { id: "help-issues", title: t("settings.about.links.issueTracker"), hint: t("shell.mobile.more.hints.issues"), icon: ICONS.flag, tone: "orange", kind: "external", run: () => void opener.open("issues") },
    // The support-bundle export (logs for a report) takes its row here, after Report a problem.
    { id: "help-website", title: t("settings.about.links.website"), icon: ICONS.globe, tone: "blue", kind: "external", run: () => void opener.open("website") },
    { id: "help-sourceCode", title: t("settings.about.links.sourceCode"), icon: ICONS.code, tone: "gray", kind: "external", run: () => void opener.open("sourceCode") },
    {
      id: "help-version",
      title: t("settings.about.version"),
      value: launch.buildVersion,
      icon: ICONS.info,
      tone: "gray",
      kind: "action",
      run: () => void copyWithToast(launch.buildVersion),
    },
  ];

  const everyday: Row[] = [
    { id: "swap", title: t("shell.mobile.more.buySell"), hint: t("shell.mobile.more.hints.swap"), icon: ICONS.buySell, tone: "blue", run: () => navigate("swap") },
    ...(explore ? [{ id: "explore", title: t("routes.explore"), hint: t("shell.mobile.more.hints.explore"), icon: ICONS.explore, tone: "orange" as const, run: () => navigate("explore") }] : []),
    { id: "settings-security", title: t("settings.tabs.security"), hint: t("shell.mobile.more.hints.security"), ...SETTINGS_ICONS.security, run: () => navigate("settings", { settingsTab: "security" }) },
    { id: "settings", title: t("routes.settings"), hint: t("shell.mobile.more.hints.settings"), icon: ICONS.settings, tone: "gray", section: true, run: open("settings") },
    { id: "help", title: t("shell.mobile.more.help"), hint: t("shell.mobile.more.hints.help"), icon: ICONS.help, tone: "green", section: true, run: open("help") },
  ];
  const usernames: Row[] = [{ id: "marketplace", title: t("routes.marketplace"), hint: t("shell.mobile.more.hints.marketplace"), icon: ICONS.marketplace, tone: "green", run: () => navigate("marketplace") }];
  const status: Row[] = [
    ...(mixingOnly
      ? [{ id: "unlock", title: t("shell.status.unlockFully"), hint: t("shell.status.lock.unlockedMixingOnly"), icon: ICONS.lock, tone: "orange" as const, kind: "action" as const, run: () => ui.set({ dialog: "unlock" }) }]
      : []),
    { id: "sync", title: t("shell.mobile.more.sync"), value: syncText, icon: ICONS.sync, tone: "green", kind: "action", run: () => ui.set({ dialog: "sync" }) },
    ...(canLock ? [{ id: "lock", title: t("shell.mobile.more.lock"), icon: ICONS.lock, tone: "gray" as const, kind: "action" as const, run: onLock }] : []),
  ];
  const expert: Row[] = [
    { id: "coinJoin", title: t("routes.coinJoin"), hint: t("shell.mobile.more.hints.coinJoin"), icon: ICONS.coinJoin, tone: "deep", run: () => navigate("coinJoin") },
    ...(masternodes.shown
      ? [{ id: "masternodes", title: t("shell.mobile.more.masternodes"), hint: t("shell.mobile.more.hints.masternodes"), icon: ICONS.masternodes, tone: "gray" as const, badge: masternodes.badge, run: () => navigate("masternodes") }]
      : []),
    { id: "tools", title: t("routes.tools"), hint: t("shell.mobile.more.hints.tools"), icon: ICONS.tools, tone: "gray", section: true, run: open("tools") },
    ...(walletConnect ? [{ id: "walletConnect", title: t("routes.walletConnect"), hint: t("shell.mobile.more.hints.walletConnect"), icon: ICONS.walletConnect, run: () => navigate("walletConnect") }] : []),
  ];

  // Search reaches every destination, those in a list or under Advanced too, and a few the hub
  // leaves to the top bar (notifications, hiding balances) or to their feature's page.
  const searchable: { rows: Row[]; within?: string }[] = [
    {
      rows: [
        hasProfile(chip, joined)
          ? { id: "profile", title: t("routes.profile"), hint: t("shell.mobile.more.profileOpen"), icon: ICONS.profile, run: () => navigate("profile") }
          : { id: "joinDashPay", title: t("routes.joinDashPay"), hint: t("shell.mobile.more.profileJoin"), icon: ICONS.profile, run: () => navigate("joinDashPay") },
        ...usernames,
        ...everyday.filter((r) => !r.section),
        ...status,
        ...expert.filter((r) => !r.section),
        { id: "notifications", title: t("routes.notifications"), icon: ICONS.notifications, tone: "orange", run: () => navigate("notifications") },
        { id: "discreet", title: discreet ? t("shell.mobile.more.discreetOn") : t("shell.mobile.more.discreetOff"), icon: ICONS.eye, tone: "gray", kind: "action", run: () => ui.set({ discreet: !discreet }) },
      ],
    },
    {
      within: t("routes.settings"),
      rows: [
        ...settingsRows,
        { id: "settings-coinjoin", title: t("shell.mobile.more.coinJoinSettings"), hint: t("shell.mobile.more.hints.coinjoin"), ...SETTINGS_ICONS.coinjoin, run: () => navigate("settings", { settingsTab: "coinjoin" }) },
      ],
    },
    { within: t("routes.tools"), rows: toolsRows },
    { within: t("shell.mobile.more.help"), rows: helpRows },
  ];
  const matches = q
    ? searchable.flatMap(({ rows, within }) =>
        rows
          .filter((r) => `${r.title} ${r.hint ?? ""} ${within ?? ""}`.toLocaleLowerCase().includes(q))
          .map((r) => (within ? { ...r, hint: r.hint ? `${within} · ${r.hint}` : within } : r)),
      )
    : [];

  const advancedBadge = !advanced && masternodes.shown ? masternodes.badge : 0;
  const advancedId = "more-advanced-rows";

  return (
    <main className="page page-more" data-testid="page-more" data-section={section ?? undefined}>
      <div className="page-column">
        {opener.failed && (
          <p className="form-problem" role="alert" data-testid="more-link-failed">
            {opener.failed.url === null ? t("onboarding.error.generic") : <FailedLink url={opener.failed.url} />}
          </p>
        )}
        {section !== null ? (
          <div className="more-list" data-testid={`more-list-${section}`}>
            <Group id={section} rows={section === "settings" ? settingsRows : section === "tools" ? toolsRows : helpRows} />
          </div>
        ) : (
          <>
            <header className="top-intro" data-testid="page-header">
              <h1 className="top-intro-title">{t("shell.mobile.more.title")}</h1>
            </header>
            <div className="more-search">
              <svg viewBox="0 0 20 20" aria-hidden="true" className="more-search-icon">
                <circle cx="8.8" cy="8.8" r="5.3" />
                <path d="m12.8 12.8 3.7 3.7" />
              </svg>
              <input
                type="search"
                className="more-search-field"
                data-testid="more-search"
                placeholder={t("shell.mobile.more.search")}
                aria-label={t("shell.mobile.more.searchLabel")}
                enterKeyHint="search"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            {q ? (
              matches.length > 0 ? (
                <ul className="more-group" role="list" data-testid="more-results">
                  {matches.map((r) => (
                    <MoreRow key={r.id} row={r} />
                  ))}
                </ul>
              ) : (
                <p className="more-empty" data-testid="more-no-results">
                  {t("shell.mobile.more.noResults", { query: query.trim() })}
                </p>
              )
            ) : (
              <>
                <section className="more-section" data-testid="more-group-profile" aria-label={t("shell.mobile.more.dashpay")}>
                  <div className="more-group more-profile-group">
                    <ProfileCard wallet={wallet} chip={chip} joined={joined} />
                    <ul className="more-group-rows" role="list">
                      {usernames.map((r) => (
                        <MoreRow key={r.id} row={r} />
                      ))}
                    </ul>
                  </div>
                </section>
                <Group id="everyday" rows={everyday} />
                <Group id="status" rows={status} />
                <section className="more-section more-advanced" data-testid="more-group-advanced">
                  <button
                    type="button"
                    className="more-advanced-toggle"
                    data-testid="more-advanced-toggle"
                    aria-expanded={advanced}
                    aria-controls={advanced ? advancedId : undefined}
                    onClick={() => {
                      device.haptic("selection");
                      setAdvanced(!advanced);
                      writeAdvanced(!advanced);
                    }}
                  >
                    <span className="more-advanced-text">
                      <span className="more-advanced-title">{t("shell.mobile.more.advanced")}</span>
                      {!advanced && <span className="more-row-hint">{t("shell.mobile.more.advancedHint")}</span>}
                    </span>
                    {!!advancedBadge && <span className="toolbar-badge more-row-badge">{badgeText(advancedBadge)}</span>}
                    <svg viewBox="0 0 20 20" aria-hidden="true" className="more-advanced-chevron">
                      <path d="m5 7.5 5 5 5-5" />
                    </svg>
                  </button>
                  {advanced && (
                    <ul className="more-group" role="list" id={advancedId}>
                      {expert.map((r) => (
                        <MoreRow key={r.id} row={r} />
                      ))}
                    </ul>
                  )}
                </section>
              </>
            )}
          </>
        )}
      </div>
      {support && <SupportSheet onClose={() => setSupport(false)} />}
    </main>
  );
}
