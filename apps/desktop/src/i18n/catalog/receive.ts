import type { Tree } from "../core";

export const receive = {
  copyAddress: "Copy address",
  /** The OS share sheet, on a phone. */
  share: "Share",
  selector: {
    label: "Receive in",
    dash: "Dash",
    platform: "Platform",
    shielded: "Shielded",
  },
  qr: {
    tooLong: "Resulting URI too long, try to reduce the text for label / message.",
    failed: "Could not draw the QR code: {error}",
    ofAddress: "QR code of {address}",
  },
  dash: {
    title: "Your Dash address",
    loadFailed: "Could not load the receiving address: {error}",
    loading: "Loading address",
    linkNotReady: "The payment link is not ready yet.",
    copyLink: "Copy link",
    newAddress: "New address",
    gapLimit: "Every address inside the gap limit is in use already. Wait for a payment to one of them.",
  },
  platform: {
    title: "Your Platform address",
    about: "This address holds Dash on Dash Platform. Anyone with a Platform address can pay it.",
    warning: "Most Dash wallets and exchanges cannot pay this address.",
    loading: "Loading Platform address",
    loadFailed: "Could not load the Platform address: {error}",
    /** Where a build keeps the Platform addresses off, in place of the address, its QR code and Copy. */
    mainnetOff: "This version can't receive to a Platform address on this network. To receive Dash, use your Dash wallet address.",
  },
  shielded: {
    title: "Your Shielded address",
  },
  about: {
    title: "About this address",
    dashOnly: "Payment requests are for Dash addresses only.",
  },
  request: {
    title: "Request payment",
    intro: "Use this form to request payments. All fields are optional.",
    label: "Label",
    amount: "Amount ({unit})",
    amountPlaceholder: "Any amount",
    amountZero: "The amount must be larger than 0, or empty.",
    message: "Message",
    includeUsername: "Include my username in this request",
    clear: "Clear",
    loadingUsername: "Loading username preference.",
    enterAmount: "Enter an amount first.",
    create: "Create request",
    /** The phone's row that opens this form in a sheet. */
    phoneTitle: "Request an amount",
    phoneNote: "A QR code with the amount, on a new address",
  },
  sheet: {
    title: "Request payment to {to}",
    qrLabel: "QR code of the payment request to {address}",
    link: "Link",
    copyLink: "Copy payment link",
    address: "Address",
    amount: "Amount",
    label: "Label",
    message: "Message",
    username: "DashPay username",
  },
  list: {
    title: "Requested payments",
    loadFailed: "Could not load the requests: {error}",
    loading: "Loading requests…",
    empty: "Ask for an amount with a code or a link, and see here when it's paid.",
    /** A phone's empty list says what the feature is (W4). */
    date: "Date",
    label: "Label",
    message: "Message",
    requested: "Requested ({unit})",
    actions: "Actions",
    noLabel: "(no label)",
    noMessage: "(no message)",
    noAmount: "(no amount requested)",
    show: "Show",
    removeLabel: "Remove the request {request}",
    remove: "Remove",
  },
} as const satisfies Tree;
