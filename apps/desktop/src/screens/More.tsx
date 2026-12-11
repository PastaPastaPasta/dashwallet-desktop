// More (compact layout): every destination the tab bar leaves out, in grouped rows, with one search
// over all of them: the wallet's other features, DashPay, each Settings and Tools tab, and the
// window's lock and sync. Each row opens its page on the stack; Back returns here.

import { useDeferredValue, useState, type ReactNode } from "react";
import type { WalletSummary } from "../api/generated/types";
import type { SettingsTab, ToolsTab } from "../app/ui";
import { navigate, ui, useUi } from "../app/ui";
import { badgeText } from "../components/shell";
import { useT } from "../i18n";

export interface MoreProps {
  wallet: WalletSummary | undefined;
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
}

const SETTINGS_TABS: SettingsTab[] = ["general", "security", "wallets", "coinjoin", "backups", "advanced", "about"];
const TOOLS_TABS: ToolsTab[] = ["information", "console", "peers", "repair", "addressBook", "signVerify", "psbt", "coinSelection"];

const ICONS = {
  swap: <path d="M5 8.5h13m-3.5-3.5L18 8.5 14.5 12M19 15.5H6m3.5 3.5L6 15.5 9.5 12" />,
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
};

const SETTINGS_ICONS: Record<SettingsTab, { icon: ReactNode; tone: Row["tone"] }> = {
  general: { icon: ICONS.settings, tone: "gray" },
  security: { icon: <path d="M12 3.5 5 6.3v5.2c0 4.3 2.9 7.6 7 9 4.1-1.4 7-4.7 7-9V6.3l-7-2.8Zm-3 8.6 2.2 2.2 4-4.2" />, tone: "blue" },
  wallets: { icon: <path d="M4.5 7.5a2 2 0 0 1 2-2h11v3M4.5 7.5v10a2 2 0 0 0 2 2h13v-11h-13a2 2 0 0 1-2-1Zm11.5 6.5h.01" />, tone: "green" },
  coinjoin: { icon: ICONS.coinJoin, tone: "deep" },
  backups: { icon: <path d="M12 20a8 8 0 1 0-8-8m0 0-2.5-2.5M4 12l2.5-2.5M12 8v4l2.8 1.8" />, tone: "blue" },
  advanced: { icon: <path d="M5 7h8m3 0h3M5 17h3m3 0h8M13 5v4M8 15v4" />, tone: "gray" },
  about: { icon: <path d="M12 20a8 8 0 1 0 0-16 8 8 0 0 0 0 16Zm0-9v5m0-8.2v.2" />, tone: "gray" },
};

const TOOLS_ICONS: Record<ToolsTab, ReactNode> = {
  information: <path d="M12 20a8 8 0 1 0 0-16 8 8 0 0 0 0 16Zm0-9v5m0-8.2v.2" />,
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

function MoreRow({ row }: { row: Row }) {
  return (
    <li>
      <button type="button" className="more-row" data-testid={`more-${row.id}`} onClick={row.run}>
        <span className={`more-row-icon is-${row.tone ?? "blue"}`}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            {row.icon}
          </svg>
        </span>
        <span className="more-row-text">
          <span className="more-row-title">{row.title}</span>
          {row.hint && <span className="more-row-hint">{row.hint}</span>}
        </span>
        {row.value && <span className="more-row-value">{row.value}</span>}
        {!!row.badge && <span className="toolbar-badge more-row-badge">{badgeText(row.badge)}</span>}
        <svg viewBox="0 0 20 20" aria-hidden="true" className="more-row-chevron">
          <path d="m7.5 4.5 5.5 5.5-5.5 5.5" />
        </svg>
      </button>
    </li>
  );
}

export function MorePage({ wallet, joined, explore, walletConnect, masternodes, canLock, onLock, mixingOnly, syncText }: MoreProps) {
  const t = useT();
  const discreet = useUi((s) => s.discreet);
  const [query, setQuery] = useState("");
  const q = useDeferredValue(query).trim().toLocaleLowerCase();
  const settingsTitle = t("routes.settings");
  const toolsTitle = t("routes.tools");

  const groups: { id: string; title: string; rows: Row[] }[] = [
    {
      id: "wallet",
      title: t("shell.mobile.more.wallet"),
      rows: [
        { id: "swap", title: t("routes.swap"), hint: t("shell.mobile.more.hints.swap"), icon: ICONS.swap, tone: "blue", run: () => navigate("swap") },
        { id: "coinJoin", title: t("routes.coinJoin"), hint: t("shell.mobile.more.hints.coinJoin"), icon: ICONS.coinJoin, tone: "deep", run: () => navigate("coinJoin") },
        ...(explore ? [{ id: "explore", title: t("routes.explore"), hint: t("shell.mobile.more.hints.explore"), icon: ICONS.explore, tone: "orange" as const, run: () => navigate("explore") }] : []),
        ...(masternodes.shown ? [{ id: "masternodes", title: t("routes.masternodes"), hint: t("shell.mobile.more.hints.masternodes"), icon: ICONS.masternodes, tone: "gray" as const, badge: masternodes.badge, run: () => navigate("masternodes") }] : []),
      ],
    },
    {
      id: "dashpay",
      title: t("shell.mobile.more.dashpay"),
      rows: [
        joined
          ? { id: "profile", title: t("routes.profile"), hint: t("shell.mobile.more.profileOpen"), icon: ICONS.profile, run: () => navigate("profile") }
          : { id: "joinDashPay", title: t("routes.joinDashPay"), hint: t("shell.mobile.more.profileJoin"), icon: ICONS.profile, run: () => navigate("joinDashPay") },
        { id: "notifications", title: t("routes.notifications"), icon: ICONS.notifications, tone: "orange", run: () => navigate("notifications") },
        { id: "marketplace", title: t("routes.marketplace"), hint: t("shell.mobile.more.hints.marketplace"), icon: ICONS.marketplace, tone: "green", run: () => navigate("marketplace") },
        ...(walletConnect ? [{ id: "walletConnect", title: t("routes.walletConnect"), hint: t("shell.mobile.more.hints.walletConnect"), icon: ICONS.walletConnect, run: () => navigate("walletConnect") }] : []),
      ],
    },
    {
      id: "settings",
      title: settingsTitle,
      rows: SETTINGS_TABS.map((tab) => ({ id: `settings-${tab}`, title: t(`settings.tabs.${tab}`), hint: t(`shell.mobile.more.hints.${tab}`), ...SETTINGS_ICONS[tab], run: () => navigate("settings", { settingsTab: tab }) })),
    },
    {
      id: "tools",
      title: toolsTitle,
      rows: TOOLS_TABS.map((tab) => ({ id: `tools-${tab}`, title: t(`tools.tabs.${tab}`), hint: t(`shell.mobile.more.hints.${tab}`), icon: TOOLS_ICONS[tab], tone: "gray" as const, run: () => navigate("tools", { toolsTab: tab }) })),
    },
    {
      id: "app",
      title: wallet?.name ?? t("shell.toolbar.wallet"),
      rows: [
        ...(mixingOnly
          ? [{ id: "unlock", title: t("shell.status.unlockFully"), hint: t("shell.status.lock.unlockedMixingOnly"), icon: ICONS.lock, tone: "orange" as const, run: () => ui.set({ dialog: "unlock" }) }]
          : []),
        { id: "sync", title: t("shell.mobile.more.sync"), value: syncText, icon: ICONS.sync, tone: "green", run: () => ui.set({ dialog: "sync" }) },
        { id: "discreet", title: discreet ? t("shell.mobile.more.discreetOn") : t("shell.mobile.more.discreetOff"), icon: ICONS.eye, tone: "gray", run: () => ui.set({ discreet: !discreet }) },
        ...(canLock ? [{ id: "lock", title: t("shell.mobile.more.lock"), icon: ICONS.lock, tone: "gray" as const, run: onLock }] : []),
      ],
    },
  ];

  // A search lists every match flat, each named with its group where the group says what it is.
  const matches = q
    ? groups.flatMap((g) =>
        g.rows
          .filter((r) => `${r.title} ${r.hint ?? ""} ${g.title}`.toLocaleLowerCase().includes(q))
          .map((r) => (g.id === "settings" || g.id === "tools" ? { ...r, hint: r.hint ? `${g.title} · ${r.hint}` : g.title } : r)),
      )
    : [];

  return (
    <main className="page page-more" data-testid="page-more">
      <div className="page-column">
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
          groups
            .filter((g) => g.rows.length > 0)
            .map((g) => (
              <section key={g.id} className="more-section" aria-labelledby={`more-${g.id}-title`}>
                <h2 className="more-section-title" id={`more-${g.id}-title`}>
                  {g.title}
                </h2>
                <ul className="more-group" role="list">
                  {g.rows.map((r) => (
                    <MoreRow key={r.id} row={r} />
                  ))}
                </ul>
              </section>
            ))
        )}
      </div>
    </main>
  );
}
