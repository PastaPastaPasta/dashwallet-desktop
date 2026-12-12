// The compact (phone) shell: a top bar (wallet and bell on a tab's root, back and title on a page
// stacked on it), a bottom tab bar with the money actions in its centre, and the sheet those open.
// It stands in for the toolbar, sidebar and status bar below the compact width (app/layout.ts);
// the screens under it are the desktop's own.

import type { CSSProperties } from "react";
import type { WalletSummary } from "../api/generated/types";
import type { WalletDashPayInfo } from "../api/queries";
import { device } from "../app/device";
import { goBack, openKey, usePageStack, useSubPageTitle, type StackKey } from "../app/navigation";
import { useBackend } from "../api/queries";
import { navigate, openExplore, openPayForm, openScanner, ui, useUi, type SettingsTab, type ToolsTab } from "../app/ui";
import { transferFor } from "../transfer/model";
import { useT, type Translate } from "../i18n";
import { walletAvatarLetter } from "../format/walletName";
import { Avatar } from "../screens/contacts/Avatar";
import { resetMore } from "../screens/moreSection";
import { DashLogo } from "./basics";
import { giftCardsOn } from "../screens/explore/GiftCardsTab";
import { VectorBadge, VectorIcon, type VectorName, type VectorTone } from "./icons/vector";
import { badgeText, WalletSwitcher, type ChipState } from "./shell";
import { Sheet } from "./sheet";

/** The title a stacked page shows in the top bar: its route's, or the open Settings or Tools tab's
 * (More lists those tabs one by one). */
function stackTitle(t: Translate, key: StackKey, settingsTab: SettingsTab, toolsTab: ToolsTab): string {
  if (key === "more") return t("shell.mobile.more.title");
  if (key === "settings") return t(`settings.tabs.${settingsTab}`);
  if (key === "tools") return t(`tools.tabs.${toolsTab}`);
  return t(`routes.${key}`);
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
            <VectorIcon name={device.info.os === "android" ? "arrowBack" : "back"} size={24} className="compact-back-icon" stroke={2.1} />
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
              top !== "more" && <ProfileButton wallet={wallet} chip={chip} walletDashPay={walletDashPay} />
            )}
          </span>
          {/* Home's band carries the brand in the middle, as the phone wallets do. */}
          <span className="compact-topbar-centre">{top === "home" && <DashLogo className="compact-topbar-logo" />}</span>
          <span className="compact-topbar-end">
            {top === "home" && (
              <button type="button" className="compact-icon-button" data-testid="compact-discreet" aria-pressed={discreet} aria-label={discreetLabel} onClick={() => ui.set({ discreet: !discreet })}>
                <VectorIcon name={discreet ? "eyeOff" : "eye"} size={24} />
              </button>
            )}
            <button type="button" className="compact-icon-button" data-testid="compact-bell" aria-label={bellLabel} onClick={() => navigate("notifications")}>
              <VectorIcon name="bell" size={24} />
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

const TAB_ICONS: Record<"home" | "activity" | "contacts" | "more", { line: VectorName; fill: VectorName }> = {
  home: { line: "home", fill: "homeFill" },
  activity: { line: "activity", fill: "activityFill" },
  contacts: { line: "person", fill: "personFill" },
  more: { line: "grid", fill: "gridFill" },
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
          <VectorIcon name={current ? TAB_ICONS[icon].fill : TAB_ICONS[icon].line} size={26} className="tab-bar-icon" />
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
          <VectorIcon name="payments" size={26} stroke={2.1} />
        </button>
      </span>
      {tab(contacts, "contacts", joined ? t("routes.contacts") : t("shell.mobile.tabs.dashpay"), requests)}
      {tab("more", "more", t("shell.mobile.tabs.more"), moreBadge)}
    </nav>
  );
}

// ------------------------------------------------------------------ money actions

type MoneyAction = { id: string; icon: VectorName; tone: "receive" | "send" | "scan" | "transfer"; title: string; run: () => void };
type Product = { id: string; icon: VectorName; tone: VectorTone; title: string; run: () => void };

/** The tab bar's centre: moving your own Dash first, then where to spend and buy it, one tap each.
 * A product this network or build lacks is left out; what decides it is known before the sheet opens. */
export function MoneySheet({ walletId, network, swap, onClose }: { walletId: string; network: string; swap: boolean; onClose: () => void }) {
  const t = useT();
  const b = useBackend();
  const giftCards = useUi((s) => giftCardsOn(s.prefs, network));
  const actions: MoneyAction[] = [
    { id: "send", tone: "send", icon: "send", title: t("shell.mobile.money.send"), run: () => openPayForm() },
    { id: "receive", tone: "receive", icon: "receive", title: t("shell.mobile.money.receive"), run: () => navigate("receive") },
    { id: "scan", tone: "scan", icon: "scan", title: t("shell.mobile.money.scan"), run: openScanner },
    {
      id: "transfer",
      tone: "transfer",
      icon: "transfer",
      title: t("shell.mobile.money.transfer"),
      run: () => {
        // Home holds the Transfer sheet: it opens there, over the balances it moves.
        navigate("home");
        transferFor(b, walletId).start(undefined);
      },
    },
  ];
  const products: Product[] = [
    ...(giftCards ? [{ id: "giftCards", icon: "giftCard" as const, tone: "reward" as const, title: t("explore.tabs.giftCards"), run: () => openExplore("giftCards") }] : []),
    { id: "stores", icon: "store", tone: "accent", title: t("explore.tabs.spend"), run: () => openExplore("spend") },
    { id: "atms", icon: "atm", tone: "success", title: t("explore.tabs.atms"), run: () => openExplore("atms") },
    { id: "buy", icon: "buyDash", tone: "accent", title: t("explore.tabs.buy"), run: () => openExplore("buy") },
    ...(swap ? [{ id: "swap", icon: "swap" as const, tone: "neutral" as const, title: t("shell.mobile.money.swap"), run: () => navigate("swap") }] : []),
  ];
  const go = (run: () => void) => () => {
    onClose();
    run();
  };
  return (
    <Sheet title={t("shell.mobile.money.title")} width="small" testId="money-sheet" onClose={onClose}>
      <ul className="money-actions" role="list">
        {actions.map((a) => (
          <li key={a.id}>
            <button type="button" className="money-action" data-testid={`money-${a.id}`} onClick={go(a.run)}>
              <span className={`money-action-icon is-${a.tone}`}>
                <VectorIcon name={a.icon} size={22} stroke={2.1} />
              </span>
              <span className="money-action-text">
                <span className="money-action-title">{a.title}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      <ul className="money-products" role="list" aria-label={t("routes.explore")} style={{ "--products": products.length } as CSSProperties} data-testid="money-products">
        {products.map((p) => (
          <li key={p.id}>
            <button type="button" className="money-product" data-testid={`money-${p.id}`} onClick={go(p.run)}>
              <VectorBadge name={p.icon} look="tint" tone={p.tone} size={44} />
              <span className="money-product-title">{p.title}</span>
            </button>
          </li>
        ))}
      </ul>
    </Sheet>
  );
}
