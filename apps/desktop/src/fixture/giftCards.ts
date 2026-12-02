// dw-fixture-module: never in a production build (vite.config.ts, noFixtureModules).
import type { AppError } from "../api/generated/AppError";
import type { CtxAccount } from "../api/generated/CtxAccount";
import type { CtxMerchant } from "../api/generated/CtxMerchant";
import type { CtxOrder } from "../api/generated/CtxOrder";
import type { GiftAccount } from "../api/generated/GiftAccount";
import type { GiftOrder } from "../api/generated/GiftOrder";
import type { GiftStoredAccount } from "../api/generated/GiftStoredAccount";
import type { Handlers } from "./handlers";
import type { World } from "./scenarios";

const ADDRESS = "Xs6DNcUzKPYSvDDxpwFdDpGk4kNqhnUQ1T";
const VALUES = [2500, 5000, 10000];
const BRANDS = [{ id: "45", name: "Fixture Groceries" }, { id: "88", name: "Fixture Books" }];
const LOGO = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAALUlEQVR42mNg6JlKWzRqwagFoxYMoAX/SQSjFoxaMGrBqAWjFoxWOKMWjHALANdRJNsWg4E4AAAAAElFTkSuQmCC";
const IN_STOCK = BRANDS[0];
const CTX_MERCHANTS: CtxMerchant[] = [
  { id: "ctx-1", name: "Fixture Groceries", values: [], min: 500, max: 25_000, wholeDollarsOnly: false, discountBps: 500, hasLogo: true },
  { id: "ctx-2", name: "Fixture Coffee", values: [1000, 2500, 5000], min: null, max: null, wholeDollarsOnly: false, discountBps: 650, hasLogo: true },
];
const fail = (message: string): AppError => ({ code: "invalid_argument", message, data: null });
const PAID_DELETE = "A payment was recorded for this gift card order. Delete it once it is complete or cancelled.";
type Wallet = { account: GiftAccount; accounts: GiftStoredAccount[] };
type CtxState = { account: CtxAccount; pendingEmail: string | null; orders: (CtxOrder & { walletId: string; paid: boolean; redeemHost: string | null })[]; drafts: Map<number, string>; nextOrderId: number };
const states = new WeakMap<World, { wallets: Map<string, Wallet>; orders: (GiftOrder & { walletId: string; paid: boolean })[]; drafts: Map<number, string>; nextOrderId: number }>();
const ctxStates = new WeakMap<World, CtxState>();

function giftCards(world: World) {
  if (world.launch.network.kind !== "mainnet" || !world.settings.ui.giftCardsNetworks.includes("mainnet")) {
    throw fail("Enable experimental gift cards on mainnet first.");
  }
  let state = states.get(world);
  if (!state) {
    state = { wallets: new Map(), orders: [], drafts: new Map(), nextOrderId: 1 };
    states.set(world, state);
  }
  return state;
}

function walletOf(world: World, walletId: string): Wallet {
  const wallets = giftCards(world).wallets;
  let wallet = wallets.get(walletId);
  if (!wallet) {
    wallet = { account: { kind: "signedOut" }, accounts: [] };
    wallets.set(walletId, wallet);
  }
  return wallet;
}

function signedIn(world: World, walletId: string) {
  if (walletOf(world, walletId).account.kind !== "signedIn") throw fail("Sign in to PiggyCards first.");
  return giftCards(world);
}

function activate(wallet: Wallet, email: string): GiftAccount {
  wallet.accounts = [...wallet.accounts.filter((a) => a.email !== email).map((a) => ({ ...a, active: false })),
    { id: `fixture-${email}`, email, active: true }];
  return (wallet.account = { kind: "signedIn", email });
}

export function giftCardsHandlers(send: Handlers): Handlers {
  return {
    gift_card_account: ({ walletId }, { world }) => walletOf(world, walletId).account,
    gift_card_accounts: ({ walletId }, { world }) => walletOf(world, walletId).accounts,
    gift_card_signup: ({ walletId, info, termsAccepted }, { world }) => {
      if (!termsAccepted) throw fail("Accept the PiggyCards terms and conditions first.");
      return (walletOf(world, walletId).account = { kind: "codeSent", email: info.email });
    },
    gift_card_open_terms: () => null,
    gift_card_verify_email: ({ walletId, code }, { world }) => {
      const wallet = walletOf(world, walletId);
      if (wallet.account.kind !== "codeSent" || code !== "123456") throw fail("Check the email code.");
      return activate(wallet, wallet.account.email);
    },
    gift_card_sign_in: ({ walletId, account }, { world }) => {
      const wallet = walletOf(world, walletId);
      const chosen = account === null ? wallet.accounts.find((a) => a.active) : wallet.accounts.find((a) => a.id === account);
      if (!chosen) throw fail("Set up a PiggyCards account first.");
      return activate(wallet, chosen.email);
    },
    gift_card_sign_out: ({ walletId }, { world }) => {
      const wallet = walletOf(world, walletId);
      const active = wallet.accounts.find((a) => a.active);
      return (wallet.account = active ? { kind: "canSignIn", email: active.email, autoResume: false } : { kind: "signedOut" });
    },
    gift_card_brands: ({ walletId }, { world }) => {
      signedIn(world, walletId);
      return BRANDS;
    },
    gift_card_catalog: ({ walletId }, { world }) => {
      signedIn(world, walletId);
      return [{ brandId: IN_STOCK.id, discountBps: 350, hasFixed: true, hasRange: false, minCents: 2500, maxCents: 10000 }];
    },
    gift_card_logo: ({ walletId, brand }, { world }) => {
      signedIn(world, walletId);
      return brand === IN_STOCK.id ? LOGO : null;
    },
    gift_card_products: ({ walletId, brand }, { world }) => {
      signedIn(world, walletId);
      return brand === IN_STOCK.id
        ? [{ id: 21, name: IN_STOCK.name, values: VALUES, min: null, max: null, discountBps: 350, instantDelivery: true }]
        : [];
    },
    gift_card_orders: ({ walletId }, { world }) => signedIn(world, walletId).orders.filter((o) => o.walletId === walletId).slice().reverse(),
    gift_card_create_order: ({ walletId, brand, productId, cents }, { world }) => {
      const state = signedIn(world, walletId);
      if (brand !== IN_STOCK.id || productId !== 21 || !VALUES.includes(cents)) throw fail("This gift card value is unavailable.");
      const expiresAt = Math.floor(Date.now() / 1000) + 120;
      const order = {
        id: `fixture-order-${state.nextOrderId++}`, name: IN_STOCK.name, cents, expiresAt, txid: null,
        paymentUnknown: false,
        invoice: { address: ADDRESS, duffs: 12_345_678 }, walletId, paid: false,
      };
      state.orders.push(order);
      return order;
    },
    gift_card_delete_order: ({ walletId, orderId }, { world }) => {
      const state = giftCards(world);
      const idx = state.orders.findIndex((o) => o.id === orderId && o.walletId === walletId);
      if (idx === -1) throw fail("This gift card order is unavailable for this wallet.");
      if (state.orders[idx].txid && !state.orders[idx].paid) throw fail(PAID_DELETE);
      state.orders.splice(idx, 1);
      for (const [handle, id] of state.drafts) {
        if (id === orderId) state.drafts.delete(handle);
      }
      return null;
    },
    gift_card_details: ({ walletId, orderId }, { world }) => {
      const order = signedIn(world, walletId).orders.find((o) => o.id === orderId && o.walletId === walletId);
      if (!order) throw fail("Gift card order unavailable.");
      return {
        order,
        invoiceVerifiable: !order.paid && order.invoice !== null,
        status: order.paid ? "complete" : "awaitingPayment",
        cards: order.paid ? [order.cents === 5000
          ? { name: order.name, code: null, pin: null, claimHost: "link-only.fixture.invalid" }
          : { name: order.name, code: "FIXTURE-GIFT-CODE", pin: "0000", claimHost: null }] : [],
      };
    },
    gift_card_resend: ({ walletId, orderId }, { world }) => {
      const order = signedIn(world, walletId).orders.find((o) => o.id === orderId && o.walletId === walletId);
      if (!order?.txid || order.paid) throw fail("This order cannot be resent.");
      order.paid = true;
      return null;
    },
    gift_card_open_claim: ({ walletId, orderId, card, host }, { world }) => {
      const order = signedIn(world, walletId).orders.find((o) => o.id === orderId && o.walletId === walletId);
      if (!order?.paid || order.cents !== 5000 || card !== 0 || host !== "link-only.fixture.invalid") throw fail("The redemption link is unavailable.");
      world.giftClaimOpened = host;
      return null;
    },
    gift_card_draft: ({ walletId, orderId }, ctx) => {
      const state = signedIn(ctx.world, walletId);
      const order = state.orders.find((o) => o.id === orderId && o.walletId === walletId);
      if (!order || !order.invoice || order.txid || Date.now() >= order.expiresAt * 1000) throw fail("The gift card invoice is unavailable.");
      const handle = send.new_tx_draft!({ walletId }, ctx);
      state.drafts.set(handle, orderId);
      return handle;
    },
    draft_broadcast: (args, ctx) => {
      if (states.get(ctx.world)?.drafts.has(args.draft)) throw fail("This draft belongs to a different payment flow.");
      return send.draft_broadcast!(args, ctx);
    },
    draft_create_unsigned: (args, ctx) => {
      if (states.get(ctx.world)?.drafts.has(args.draft)) throw fail("This draft belongs to a different payment flow.");
      return send.draft_create_unsigned!(args, ctx);
    },
    gift_card_broadcast: ({ orderId, draft, prepared }, ctx) => {
      const { world } = ctx;
      const tx = world.send.prepared[prepared];
      const state = signedIn(world, tx?.walletId ?? "");
      const order = state.orders.find((o) => o.id === orderId && o.walletId === tx?.walletId);
      const invoice = order?.invoice;
      const recipients = tx?.summary.outputs.filter((o) => !o.isChange);
      if (!order || !invoice || !tx || state.drafts.get(draft) !== orderId || tx.draft !== draft || recipients?.length !== 1 ||
        recipients[0].address !== invoice.address || recipients[0].amount !== invoice.duffs ||
        recipients[0].isMine || tx.summary.outputs.some((o) => o.isChange && !o.isMine)) throw fail("The payment differs from the gift card invoice.");
      if (order.txid && order.txid !== tx.summary.txid) throw fail("A payment already started for this order.");
      order.txid = tx.summary.txid;
      try {
        const result = send.draft_broadcast!({ draft, prepared }, ctx);
        order.paid = true;
        return result;
      } catch (e) {
        if (!tx.handedOver) order.txid = null;
        throw e;
      }
    },
    // --- CTX fixture handlers ---
    ctx_gift_card_login: ({ email }, { world }) => {
      const s = ctxState(world);
      s.pendingEmail = email;
      return null;
    },
    ctx_gift_card_verify: ({ email, code }, { world }) => {
      const s = ctxState(world);
      if (s.pendingEmail !== email || code !== "123456") throw fail("Check the email code.");
      s.pendingEmail = null;
      s.account = { kind: "signedIn", email };
      return s.account;
    },
    ctx_gift_card_account: (_args, { world }) => ctxState(world).account,
    ctx_gift_card_sign_in: (_args, { world }) => {
      const s = ctxState(world);
      if (s.account.kind === "canSignIn") s.account = { kind: "signedIn", email: s.account.email };
      else if (s.account.kind !== "signedIn") throw fail("Sign in to CTX first.");
      return s.account;
    },
    ctx_gift_card_sign_out: (_args, { world }) => {
      const s = ctxState(world);
      s.account = { kind: "signedOut" };
      return s.account;
    },
    ctx_gift_card_merchants: (_args, { world }) => {
      ctxState(world);
      return CTX_MERCHANTS;
    },
    ctx_gift_card_logo: ({ merchantId }, { world }) => {
      ctxState(world);
      const m = CTX_MERCHANTS.find((x) => x.id === merchantId);
      return m?.hasLogo ? LOGO : null;
    },
    ctx_gift_card_merchant: ({ merchantId }, { world }) => {
      ctxSignedIn(world);
      const m = CTX_MERCHANTS.find((m) => m.id === merchantId);
      if (!m) throw fail("CTX merchant unavailable.");
      return m;
    },
    ctx_gift_card_open_claim: ({ orderId, host }, { world }) => {
      const s = ctxSignedIn(world);
      const order = s.orders.find((o) => o.id === orderId);
      if (!order?.paid || !order.redeemHost || order.redeemHost !== host) throw fail("The redemption link is unavailable.");
      world.giftClaimOpened = host;
      return null;
    },
    ctx_gift_card_purchase: ({ walletId, merchantId, cents }, { world }) => {
      const s = ctxSignedIn(world);
      const m = CTX_MERCHANTS.find((m) => m.id === merchantId);
      const valid =
        m !== undefined &&
        (m.values.includes(cents) || (m.min !== null && m.max !== null && cents >= m.min && cents <= m.max));
      if (!m || !valid) throw fail("This gift card value is unavailable.");
      const createdAt = Math.floor(Date.now() / 1000);
      const order: CtxOrder & { walletId: string; paid: boolean; redeemHost: string | null } = {
        id: `ctx-order-${s.nextOrderId++}`,
        merchantName: m.name,
        cents,
        status: "unpaid",
        invoice: { address: ADDRESS, duffs: 12_345_678 },
        txid: null,
        paymentUnknown: false,
        createdAt,
        expiresAt: createdAt + 120,
        walletId,
        paid: false,
        redeemHost: cents === 5000 ? "ctx-link.fixture.invalid" : null,
      };
      s.orders.push(order);
      return order;
    },
    ctx_gift_card_delete_order: ({ walletId, orderId }, { world }) => {
      const s = ctxState(world);
      const idx = s.orders.findIndex((o) => o.id === orderId && o.walletId === walletId);
      if (idx === -1) throw fail("This CTX order is unavailable.");
      if (s.orders[idx].txid && !s.orders[idx].paid) throw fail(PAID_DELETE);
      s.orders.splice(idx, 1);
      for (const [handle, id] of s.drafts) {
        if (id === orderId) s.drafts.delete(handle);
      }
      return null;
    },
    ctx_gift_card_details: ({ orderId }, { world }) => {
      const s = ctxSignedIn(world);
      const order = s.orders.find((o) => o.id === orderId);
      if (!order) throw fail("CTX order unavailable.");
      return {
        order,
        invoiceVerifiable: order.status === "unpaid" && order.invoice !== null,
        finished: order.status === "fulfilled" || order.status === "rejected",
        cardNumber: order.paid ? "FIXTURE-CTX-CODE" : null,
        cardPin: order.paid ? "1234" : null,
        redeemUrl: order.paid && order.redeemHost ? `https://${order.redeemHost}/claim` : null,
      };
    },
    ctx_gift_card_orders: ({ walletId }, { world }) => ctxSignedIn(world).orders.filter((o) => o.walletId === walletId).slice().reverse(),
    ctx_gift_card_draft: ({ walletId, orderId }, ctx) => {
      const s = ctxSignedIn(ctx.world);
      const order = s.orders.find((o) => o.id === orderId && o.walletId === walletId);
      if (!order || !order.invoice || order.txid) throw fail("The CTX invoice is unavailable.");
      const handle = send.new_tx_draft!({ walletId }, ctx);
      s.drafts.set(handle, orderId);
      return handle;
    },
    ctx_gift_card_broadcast: ({ orderId, draft, prepared }, ctx) => {
      const { world } = ctx;
      const tx = world.send.prepared[prepared];
      const s = ctxSignedIn(world);
      const order = s.orders.find((o) => o.id === orderId);
      const invoice = order?.invoice;
      const recipients = tx?.summary.outputs.filter((o) => !o.isChange);
      if (!order || !invoice || !tx || s.drafts.get(draft) !== orderId || tx.draft !== draft || recipients?.length !== 1 ||
        recipients[0].address !== invoice.address || recipients[0].amount !== invoice.duffs) throw fail("The payment differs from the CTX invoice.");
      order.txid = tx.summary.txid;
      try {
        const result = send.draft_broadcast!({ draft, prepared }, ctx);
        order.paid = true;
        order.status = "paid";
        return result;
      } catch (e) {
        if (!tx.handedOver) order.txid = null;
        throw e;
      }
    },
  };
}

function ctxState(world: World): CtxState {
  if (!world.settings.ui.ctxGiftCardsNetworks.includes(world.launch.network.dirName)) {
    throw fail("Enable experimental CTX gift cards in Settings first.");
  }
  let state = ctxStates.get(world);
  if (!state) {
    state = { account: { kind: "signedOut" }, pendingEmail: null, orders: [], drafts: new Map(), nextOrderId: 1 };
    ctxStates.set(world, state);
  }
  return state;
}

function ctxSignedIn(world: World): CtxState {
  const s = ctxState(world);
  if (s.account.kind !== "signedIn") throw fail("Sign in to CTX first.");
  return s;
}
