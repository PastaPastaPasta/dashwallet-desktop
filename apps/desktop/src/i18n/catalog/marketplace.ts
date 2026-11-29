import type { Tree } from "../core";

export const marketplace = {
  searchPlaceholder: "Search usernames…",
  loading: "Loading…",
  empty: "No names found.",
  error: "Could not load names.",
  retry: "Retry",
  notForSale: "Not for sale",
  loadMore: "Load more",
  detail: {
    owner: "Owner",
    price: "Price",
    registered: "Registered",
    history: "History",
    noHistory: "No trade history.",
    historyError: "Could not load history.",
  },
  action: {
    buy: "Buy for {price}",
    list: "List for sale",
    delist: "Remove listing",
    transfer: "Transfer",
  },
  history: {
    registered: "Registered",
    priceSet: "Price set",
    purchased: "Purchased",
    transferred: "Transferred",
  },
} as const satisfies Tree;
