import type { Tree } from "../core";

export const components = {
  sheet: {
    close: "Close",
  },
  passphrase: {
    passphrase: "Passphrase",
    new: "New passphrase",
    repeat: "Repeat the passphrase",
    checking: "Checking…",
    strength: "Strength: {strength}",
  },
  toast: {
    dismiss: "Dismiss",
  },
  /** A page's secondary actions on a phone, behind one button in its header. */
  overflow: {
    more: "More actions",
  },
  /** A phone's − and + beside a whole-number setting; `name` is the setting's. */
  stepper: {
    less: "Decrease {name}",
    more: "Increase {name}",
  },
  /** The ways to read a QR code, one group of equal buttons wherever a screen takes one. */
  qrSources: {
    group: "Scan a QR code",
    camera: "Camera",
    screen: "Screen",
    /** Ends a screen-region pick under way. */
    cancelScreen: "Cancel",
    image: "Image",
  },
  /** Scan with Camera: the live-preview sheet the Camera source opens. */
  camera: {
    title: "Scan with Camera",
    preview: "Camera preview",
    hint: "Hold the QR code in front of the camera.",
    camera: "Camera",
    /** A camera the system gives no name. */
    unnamed: "Camera {n}",
    starting: "Starting the camera…",
    tryAgain: "Try Again",
    denied: "DashPay Desktop is not allowed to use the camera.",
    deniedMac: "Turn on DashPay Desktop in System Settings ▸ Privacy & Security ▸ Camera, then try again.",
    deniedWindows: "Turn on camera access for desktop apps in Settings ▸ Privacy & security ▸ Camera, then try again.",
    deniedLinux: "If DashPay Desktop runs in a sandbox such as Flatpak or Snap, allow it to use the camera in your system's settings, then try again.",
    deniedIos: "Turn on Camera for DashPay in Settings ▸ DashPay, then try again.",
    deniedAndroid: "Allow the camera for DashPay in Settings ▸ Apps ▸ DashPay ▸ Permissions, then try again.",
    noCamera: "No camera was found.",
    noCameraDetail: "Connect a camera and try again, or open or paste an image of the QR code instead.",
    unavailable: "The camera could not be started.",
    unavailableDetail: "Another app may be using it. Close that app and try again, or open or paste an image of the QR code instead.",
    unsupported: "Camera scanning is not available on this system.",
    unsupportedDetail: "This system's web view has no camera support. Open or paste an image of the QR code instead.",
    paused: "The camera is off.",
    pausedDetail: "It turned off when DashPay Desktop went into the background.",
  },
  /** The phone's full-screen scanner (ScanScreen). */
  scanner: {
    title: "Scan QR code",
    hint: "Point the camera at a QR code",
    paste: "Paste",
    image: "Choose image",
    torchOn: "Turn on the flashlight",
    torchOff: "Turn off the flashlight",
    nothingToPaste: "There is no text on the clipboard.",
    noCode: "No QR code was found in this image.",
    unknown: "This code is not a Dash payment, a contact or an app link.",
  },
  /** The amount keypad on a phone (AmountInput). */
  keypad: {
    label: "Amount keypad",
    delete: "Delete",
    point: "Decimal point",
  },
  copy: {
    copied: "Copied",
    failed: "Could not copy",
    /** A copy button's name, made from the noun a screen passes ("address"). */
    value: "Copy {label}",
  },
  review: {
    copyAddress: "Copy address",
  },
  phrase: {
    preparing: "Preparing…",
    failed: "DashPay Desktop could not keep this window out of screenshots and screen sharing, so it will not show or take a recovery phrase.",
    "failed@mobile": "DashPay could not keep its screen out of screenshots and screen recordings, so it will not show or take a recovery phrase.",
    failedKeys: "DashPay Desktop could not keep this window out of screenshots and screen sharing, so it will not take a seed or private key.",
    "failedKeys@mobile": "DashPay could not keep its screen out of screenshots and screen recordings, so it will not take a seed or private key.",
    unavailable: "Screenshot and screen-recording protection is not available on this platform. Write down what you need in a safe place and avoid taking screenshots.",
    "unavailable@ios": "iOS cannot block screenshots. DashPay hides this screen in the app switcher and in screen recordings; write the words on paper, not in a screenshot.",
    tryAgain: "Try again",
    label: "Recovery phrase",
    suggestions: "Suggestions",
    /** A phone's button that puts the whole phrase from the clipboard into the field. */
    paste: "Paste",
    pasteEmpty: "The clipboard has no text to paste.",
    valid: "The recovery phrase is valid.",
    bip39: "BIP39 passphrase (optional)",
    /** A phone calls the BIP39 passphrase what it is to a first-time user: a word added to the phrase. */
    "bip39@mobile": "Extra recovery word (optional)",
    showBip39: "Show BIP39 passphrase",
    "showBip39@mobile": "Show extra recovery word",
    hideBip39: "Hide BIP39 passphrase",
    "hideBip39@mobile": "Hide extra recovery word",
    wallets: "Wallets",
    index: "{count}",
  },
  /** DataList on a phone: a table's rows as a list, its sort in a sheet. */
  dataList: {
    sortedBy: "Sorted by {column}",
    sortTitle: "Sort by",
    ascending: "Ascending",
    descending: "Descending",
    sortHint: "Choose the selected column again to reverse the order.",
  },
  coins: {
    caption: "Coins of this wallet",
    select: "Select",
    status: "Status",
    amount: "Amount ({unit})",
    party: "Address / Label",
    mixingRounds: { one: "{count} mixing round", other: "{count} mixing rounds" },
    change: "Change",
    use: "Use {amount} {unit} at {party}",
    useAll: "Use every coin at {address}",
    count: { one: "{count} coin", other: "{count} coins" },
    quantity: "Quantity",
    fee: "Fee",
    afterFee: "After fee",
    bytes: "Bytes",
    summaryChange: "Change",
    /** A coin a payment from before a restore sent, while that payment is unconfirmed (Q92 H1): the
     * Status cell's word, and the sentence it shows as its tooltip and description. */
    pendingUnproven: {
      short: "Pending",
      text: "DashPay Desktop can't yet tell whether the payment that sent this coin will confirm, so the coin isn't counted in your spendable balance or offered for spending until it does.",
    },
  },
  date: {
    /** A date and its time of day, each already formatted for the display locale. */
    at: "{date} at {time}",
    /** Earliest bound on an undated Shielded row's time in its details sheet. */
    after: "After {date}",
    /** Latest bound on an undated Shielded row's time in its details sheet. */
    before: "Before {date}",
    onOrAfter: "On or after {date}",
    onOrBefore: "On or before {date}",
    /** Bounded date window for an undated Shielded row spanning two calendar days. */
    between: "{from} – {to}",
    /** Bounded time window on one calendar day in a row's details sheet. */
    betweenOnDay: "{date}, {from} – {to}",
  },
  history: {
    mixingGroup: { one: "Mixing · {count} transaction", other: "Mixing · {count} transactions" },
    undated: "Undated",
    immature: "Immature, {blocks} blocks left",
    chainLocked: "ChainLocked",
    confirmations: { one: "{count} confirmation", other: "{count} confirmations" },
    caption: "Transactions",
    status: "Status",
    date: "Date",
    type: "Type",
    party: "Address / Label",
    amount: "Amount ({unit})",
    value: "Value ({currency})",
  },
  empty: {
    noTransactions: { title: "There are no transactions to display", message: "Payments you receive and send show up here." },
    historySyncing: { title: "Your history is still syncing", message: "Payments show up here as the wallet catches up." },
    historyStarting: { title: "The wallet is still starting", message: "Payments show up here once it has caught up." },
    historyStopped: { title: "Syncing has stopped", message: "Payments show up here once the wallet is syncing again." },
    historyUnreadable: { title: "Could not tell whether the wallet has caught up", message: "Payments show up here once that can be checked." },
    activityFiltered: { title: "Nothing matches these filters", message: "Try a different search, or show every transaction." },
    contacts: { title: "No contacts yet", message: "Search for a user by their username to send them a contact request." },
    notifications: { title: "No notifications yet", message: "Contact requests and payments from your contacts show up here." },
    notificationsNoIdentity: { title: "No notifications yet", message: "Create a username to get contact requests and payments from contacts." },
    addressSend: { title: "No sending addresses yet", message: "Save an address you pay often." },
    addressReceive: { title: "No receiving addresses yet", message: "New addresses are created on Receive." },
    addressSearch: { title: "No entry matches the search", message: "Try a different address or label." },
    coins: { title: "No coins yet", message: "Coins you receive show up here." },
    coinsStarting: { title: "The wallet is still starting", message: "Coins show up here once it has caught up." },
    coinsSyncing: { title: "Coins are still syncing", message: "Coins you already have show up here as the wallet catches up." },
    coinsStopped: { title: "Syncing has stopped", message: "Coins show up here once the wallet is syncing again." },
    coinsUnreadable: { title: "Could not tell whether the wallet has caught up", message: "Coins show up here once that can be checked." },
    coinsHidden: { title: "Every coin here is a CoinJoin coin", message: "CoinJoin coins are hidden from this list." },
    peers: { title: "No peers are connected", message: "Check your internet connection. The wallet keeps looking for peers." },
    join: { title: "Join DashPay", message: "Create a username to add contacts and pay them by name." },
    wallet: { title: "No wallet on this network yet", message: "Create or restore a wallet to get started." },
    action: {
      receive: "Receive Dash",
      tryAgain: "Try again",
      clearFilters: "Clear filters",
      addContact: "Add contact",
      join: "Join DashPay",
      addAddress: "Add address",
      clearSearch: "Clear search",
      showAllCoins: "Show all coins",
    },
  },
} as const satisfies Tree;
