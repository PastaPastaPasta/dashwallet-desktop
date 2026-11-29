import type { Tree } from "../core";

export const marketplace = {
  searchPlaceholder: "Search usernames…",
  loading: "Loading…",
  empty: "No names found.",
  notForSale: "Not for sale",
  loadMore: "Load more",
  detail: {
    owner: "Owner",
    price: "Price",
    registered: "Registered",
    history: "History",
    noHistory: "No trade history.",
  },
  history: {
    registered: "Registered",
    priceSet: "Price set",
    purchased: "Purchased",
    transferred: "Transferred",
  },
} as const satisfies Tree;
