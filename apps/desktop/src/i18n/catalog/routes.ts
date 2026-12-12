import type { Tree } from "../core";

export const routes = {
  home: "Home",
  pay: "Send",
  receive: "Receive",
  contacts: "Contacts",
  activity: "Activity",
  coinJoin: "CoinJoin",
  swap: "Swap",
  /** Stores, gift cards, ATMs and Buy Dash: the sidebar, More and the page title. */
  explore: "Spend & buy",
  marketplace: "Username marketplace",
  walletConnect: "WalletConnect",
  masternodes: "Masternodes",
  notifications: "Notifications",
  profile: "My Profile",
  settings: "Settings",
  tools: "Tools",
  joinDashPay: "Join DashPay",
} as const satisfies Tree;
