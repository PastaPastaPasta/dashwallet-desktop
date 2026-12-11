// The compact (phone) shell: a top bar (wallet and bell on a tab's root, back and title on a page
// stacked on it), a bottom tab bar with the money actions in its centre, and the sheet those open.
// It stands in for the toolbar, sidebar and status bar below the compact width (app/layout.ts);
// the screens under it are the desktop's own.

import type { ReactNode } from "react";
import type { WalletSummary } from "../api/generated/types";
import type { WalletDashPayInfo } from "../api/queries";
import { device } from "../app/device";
import { goBack, openKey, usePageStack, useSubPageTitle, type StackKey } from "../app/navigation";
import { useBackend } from "../api/queries";
import { navigate, openPayForm, openScanner, ui, useUi, type SettingsTab, type ToolsTab } from "../app/ui";
import { transferFor } from "../transfer/model";
import { useT, type Translate } from "../i18n";
import { walletAvatarLetter } from "../format/walletName";
import { Avatar } from "../screens/contacts/Avatar";
import { resetMore } from "../screens/moreSection";
import { EyeIcon } from "./basics";
import { badgeText, BellIcon, WalletSwitcher, type ChipState } from "./shell";
import { Sheet } from "./sheet";

/** The title a stacked page shows in the top bar: its route's, or the open Settings or Tools tab's
 * (More lists those tabs one by one). */
function stackTitle(t: Translate, key: StackKey, settingsTab: SettingsTab, toolsTab: ToolsTab): string {
  if (key === "more") return t("shell.mobile.more.title");
  if (key === "settings") return t(`settings.tabs.${settingsTab}`);
  if (key === "tools") return t(`tools.tabs.${toolsTab}`);
  return t(`routes.${key}`);
}

function ChevronBack() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" className="compact-back-icon">
      <path d="M12.5 4 6.5 10l6 6" />
    </svg>
  );
}

/** The top bar's leading slot for one wallet: the DashPay profile once there is a username (or
 * one on its way), else nothing. Two wallets or more get the switcher instead. */
function ProfileButton({ wallet, chip, walletDashPay }: { wallet: WalletSummary | undefined; chip: ChipState; walletDashPay?: ReadonlyMap<string, WalletDashPayInfo> }) {
  const t = useT();
  if (!wallet || chip === null) return null;
  const info = walletDashPay?.get(wallet.walletId);
  const name = chip.kind === "identity" ? (info?.mainName ?? chip.username) : chip.label;
  const identity = chip.kind === "identity" ? (info?.identity ?? chip.identity) : null;
  return (
    <button
      type="button"
      className="compact-icon-button compact-profile"
      data-testid="compact-profile"
      aria-label={chip.kind === "registering" ? t("shell.toolbar.registering") : name ? t("shell.toolbar.myProfileNamed", { name: `@${name}` }) : t("shell.toolbar.myProfile")}
      onClick={() => {
        device.haptic("selection");
        navigate(chip.kind === "registering" ? "joinDashPay" : "profile");
      }}
    >
      <Avatar letters={walletAvatarLetter(name ?? wallet.name)} size="row" identity={identity} own walletId={wallet.walletId} />
    </button>
  );
}

export function CompactTopBar({
  wallets,
  wallet,
  chip,
  walletDashPay,
  unread,
}: {
  wallets: WalletSummary[];
  wallet: WalletSummary | undefined;
  chip: ChipState;
  walletDashPay?: ReadonlyMap<string, WalletDashPayInfo>;
  unread: number | null;
}) {
  const t = useT();
  const stack = usePageStack();
  const settingsTab = useUi((s) => s.settingsTab);
  const toolsTab = useUi((s) => s.toolsTab);
  const discreet = useUi((s) => s.discreet);
  const top = stack[stack.length - 1];
  const sub = useSubPageTitle();
  const pushed = stack.length > 1 || sub !== null;
  const bellLabel = unread ? t("shell.toolbar.notificationsUnread", { count: unread }) : t("shell.toolbar.notifications");
  const discreetLabel = discreet ? t("shell.toolbar.showBalance") : t("shell.toolbar.hideBalance");
  return (
    <header className="compact-topbar" data-testid="compact-topbar" data-hero={top === "home" || undefined} data-pushed={pushed || undefined}>
      {pushed ? (
        <>
          <button type="button" className="compact-icon-button compact-back" data-testid="compact-back" aria-label={t("shell.mobile.back")} onClick={() => goBack()}>
            <ChevronBack />
          </button>
          <span className="compact-topbar-title" data-testid="compact-title">
            {sub ?? stackTitle(t, top, settingsTab, toolsTab)}
          </span>
          <span className="compact-topbar-end" />
        </>
      ) : (
        <>
          <span className="compact-topbar-start">
            {wallets.length > 1 ? (
              <WalletSwitcher wallets={wallets} current={wallet} chip={chip} walletDashPay={walletDashPay} />
            ) : (
              <ProfileButton wallet={wallet} chip={chip} walletDashPay={walletDashPay} />
            )}
          </span>
          <span className="compact-topbar-end">
            {top === "home" && (
              <button type="button" className="compact-icon-button" data-testid="compact-discreet" aria-pressed={discreet} aria-label={discreetLabel} onClick={() => ui.set({ discreet: !discreet })}>
                <EyeIcon hidden={discreet} />
              </button>
            )}
            <button type="button" className="compact-icon-button" data-testid="compact-bell" aria-label={bellLabel} onClick={() => navigate("notifications")}>
              <BellIcon />
              {!!unread && (
                <span className="toolbar-badge" aria-hidden="true">
                  {badgeText(unread)}
                </span>
              )}
            </button>
          </span>
        </>
      )}
    </header>
  );
}

// ------------------------------------------------------------------ tab bar

const TAB_ICONS: Record<"home" | "activity" | "contacts" | "more", { line: ReactNode; fill: ReactNode }> = {
  home: {
    line: <path d="M4 10.2 12 3.8l8 6.4V19a1.2 1.2 0 0 1-1.2 1.2H15v-5.6H9v5.6H5.2A1.2 1.2 0 0 1 4 19v-8.8Z" />,
    fill: <path className="is-filled" d="M4 10.2 12 3.8l8 6.4V19a1.2 1.2 0 0 1-1.2 1.2H15v-5.6H9v5.6H5.2A1.2 1.2 0 0 1 4 19v-8.8Z" />,
  },
  activity: {
    line: <path d="M4 6.5h2M9.5 6.5H20M4 12h2m3.5 0H20M4 17.5h2m3.5 0H20" />,
    fill: <path className="is-bold" d="M4 6.5h2M9.5 6.5H20M4 12h2m3.5 0H20M4 17.5h2m3.5 0H20" />,
  },
  contacts: {
    line: (
      <>
        <circle cx="12" cy="8.5" r="3.6" />
        <path d="M5 19.5c.8-3.6 3.6-5.4 7-5.4s6.2 1.8 7 5.4" />
      </>
    ),
    fill: (
      <>
        <circle className="is-filled" cx="12" cy="8.5" r="3.6" />
        <path className="is-filled" d="M5 19.5c.8-3.6 3.6-5.4 7-5.4s6.2 1.8 7 5.4Z" />
      </>
    ),
  },
  more: {
    line: (
      <>
        <rect x="4" y="4" width="6.5" height="6.5" rx="1.6" />
        <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.6" />
        <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.6" />
        <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.6" />
      </>
    ),
    fill: (
      <>
        <rect className="is-filled" x="4" y="4" width="6.5" height="6.5" rx="1.6" />
        <rect className="is-filled" x="13.5" y="4" width="6.5" height="6.5" rx="1.6" />
        <rect className="is-filled" x="4" y="13.5" width="6.5" height="6.5" rx="1.6" />
        <rect className="is-filled" x="13.5" y="13.5" width="6.5" height="6.5" rx="1.6" />
      </>
    ),
  },
};

/** Scrolls the open page to its top: a tap on the tab already open, as the OSes do. */
function scrollPageToTop() {
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  for (const el of document.querySelectorAll<HTMLElement>(".app-body > main, .app-body > main .home-scroll")) el.scrollTo({ top: 0, behavior: reduce ? "auto" : "smooth" });
}

export function TabBar({ joined, requests, moreBadge, onMoney }: { joined: boolean; requests: number; moreBadge: number; onMoney: () => void }) {
  const t = useT();
  const stack = usePageStack();
  const root = stack[0];
  const contacts: StackKey = joined ? "contacts" : "joinDashPay";
  const tab = (key: StackKey, icon: keyof typeof TAB_ICONS, label: string, badge = 0) => {
    const current = root === key || (icon === "contacts" && (root === "contacts" || root === "joinDashPay"));
    return (
      <button
        type="button"
        className="tab-bar-item"
        data-testid={`tab-${icon}`}
        aria-current={current ? "page" : undefined}
        onClick={() => {
          device.haptic("selection");
          // More's tab always lands on the hub itself, not a list left open on it.
          if (key === "more") resetMore();
          if (current && stack.length === 1) scrollPageToTop();
          else openKey(key);
        }}
      >
        <span className="tab-bar-icon-wrap">
          <svg viewBox="0 0 24 24" aria-hidden="true" className="tab-bar-icon">
            {current ? TAB_ICONS[icon].fill : TAB_ICONS[icon].line}
          </svg>
          {badge > 0 && (
            <span className="toolbar-badge tab-bar-badge" data-testid={`tab-${icon}-badge`}>
              {badgeText(badge)}
            </span>
          )}
        </span>
        <span className="tab-bar-label">{label}</span>
      </button>
    );
  };
  return (
    <nav className="tab-bar" aria-label={t("shell.mobile.tabs.label")} data-testid="tab-bar">
      {tab("home", "home", t("routes.home"))}
      {tab("activity", "activity", t("routes.activity"))}
      <span className="tab-bar-centre">
        <button
          type="button"
          className="tab-bar-money"
          data-testid="tab-money"
          aria-label={t("shell.mobile.tabs.money")}
          aria-haspopup="dialog"
          onClick={() => {
            device.haptic("light");
            onMoney();
          }}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M8.5 19V5.5M4.8 9.2l3.7-3.7 3.7 3.7M15.5 5v13.5m3.7-3.7-3.7 3.7-3.7-3.7" />
          </svg>
        </button>
      </span>
      {tab(contacts, "contacts", joined ? t("routes.contacts") : t("shell.mobile.tabs.dashpay"), requests)}
      {tab("more", "more", t("shell.mobile.tabs.more"), moreBadge)}
    </nav>
  );
}

// ------------------------------------------------------------------ money actions

type MoneyAction = { id: string; icon: ReactNode; tone: "receive" | "send" | "scan" | "swap" | "transfer"; title: string; hint: string; run: () => void };

export function MoneySheet({ walletId, swap, onClose }: { walletId: string; swap: boolean; onClose: () => void }) {
  const t = useT();
  const b = useBackend();
  const actions: MoneyAction[] = [
    { id: "send", tone: "send", icon: <path d="M12 19V5m-6 6 6-6 6 6" />, title: t("shell.mobile.money.send"), hint: t("shell.mobile.money.sendHint"), run: () => openPayForm() },
    { id: "receive", tone: "receive", icon: <path d="M12 5v14m-6-6 6 6 6-6" />, title: t("shell.mobile.money.receive"), hint: t("shell.mobile.money.receiveHint"), run: () => navigate("receive") },
    {
      id: "scan",
      tone: "scan",
      icon: <path d="M4 8.5V6a2 2 0 0 1 2-2h2.5M15.5 4H18a2 2 0 0 1 2 2v2.5M20 15.5V18a2 2 0 0 1-2 2h-2.5M8.5 20H6a2 2 0 0 1-2-2v-2.5M4 12h16" />,
      title: t("shell.mobile.money.scan"),
      hint: t("shell.mobile.money.scanHint"),
      run: openScanner,
    },
    {
      id: "transfer",
      tone: "transfer",
      icon: <path d="M7 4.5v15m0 0-3.5-3.5M7 19.5l3.5-3.5M17 19.5v-15m0 0-3.5 3.5M17 4.5l3.5 3.5" />,
      title: t("shell.mobile.money.transfer"),
      hint: t("shell.mobile.money.transferHint"),
      run: () => {
        // Home holds the Transfer sheet: it opens there, over the balances it moves.
        navigate("home");
        transferFor(b, walletId).start(undefined);
      },
    },
    ...(swap
      ? [{ id: "swap", tone: "swap" as const, icon: <path d="M5 8.5h13m-3.5-3.5L18 8.5 14.5 12M19 15.5H6m3.5 3.5L6 15.5 9.5 12" />, title: t("shell.mobile.money.swap"), hint: t("shell.mobile.money.swapHint"), run: () => navigate("swap") }]
      : []),
  ];
  return (
    <Sheet title={t("shell.mobile.money.title")} width="small" testId="money-sheet" onClose={onClose}>
      <ul className="money-actions" role="list">
        {actions.map((a) => (
          <li key={a.id}>
            <button
              type="button"
              className="money-action"
              data-testid={`money-${a.id}`}
              onClick={() => {
                onClose();
                a.run();
              }}
            >
              <span className={`money-action-icon is-${a.tone}`}>
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  {a.icon}
                </svg>
              </span>
              <span className="money-action-text">
                <span className="money-action-title">{a.title}</span>
                <span className="money-action-hint">{a.hint}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </Sheet>
  );
}
