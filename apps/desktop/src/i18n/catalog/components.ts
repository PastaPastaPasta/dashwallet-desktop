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
  /** The app PIN's pad (components/PinPad.tsx). */
  pin: {
    entered: "{count} of {total} entered",
    /** Under the dots after a refused PIN, as they shake. */
    wrong: "Wrong PIN",
    /** The same, once few attempts remain: `left` is "2 attempts left". */
    wrongLeft: "Wrong PIN · {left}",
    pad: "PIN pad",
    delete: "Delete",
  },
  toast: {
    dismiss: "Dismiss",
  },
  /** A page's secondary actions on a phone, behind one button in its header. */
  overflow: {
    more: "More actions",
  },
  /** A phone's date picker (components/DateField.tsx): its header's buttons. */
  datePicker: {
    choose: "Choose the month and year",
    prev: { days: "Previous month", months: "Previous year", years: "Earlier years" },
    next: { days: "Next month", months: "Next year", years: "Later years" },
  },
  /** The search at the top of a long list of choices (a currency, a language). */
  choices: {
    search: "Search",
    noMatch: "No match",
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
    /** The picker before the system says which camera the preview uses. */
    default: "Default camera",
    starting: "Starting the camera…",
    tryAgain: "Try Again",
    /** A phone whose shell opens the app's page in the OS settings, where the camera is turned back on. */
    openSettings: "Open Settings",
    denied: "DashPay Desktop is not allowed to use the camera.",
    deniedMac: "Turn on DashPay Desktop in System Settings ▸ Privacy & Security ▸ Camera, then try again.",
    deniedWindows: "Turn on camera access for desktop apps in Settings ▸ Privacy & security ▸ Camera, then try again.",
    deniedLinux: "If DashPay Desktop runs in a sandbox such as Flatpak or Snap, allow it to use the camera in your system's settings, then try again.",
    deniedIos: "Allow the camera in Settings ▸ DashPay.",
    deniedAndroid: "Allow the camera in Settings ▸ Apps ▸ DashPay.",
    noCamera: "No camera was found.",
    noCameraDetail: "Connect a camera, or open or paste an image of the QR code.",
    unavailable: "The camera could not be started.",
    unavailableDetail: "Another app may be using it. Close that app, or open or paste an image of the QR code.",
    unsupported: "Camera scanning is not available on this system.",
    unsupportedDetail: "The camera isn't supported here. Open or paste an image of the QR code instead.",
    paused: "The camera is off.",
    pausedDetail: "It turned off when DashPay Desktop went into the background.",
  },
  /** The phone's full-screen scanner (ScanScreen). */
  scanner: {
    title: "Scan QR code",
    paste: "Paste",
    image: "Choose image",
    torchOn: "Turn on the flashlight",
    torchOff: "Turn off the flashlight",
    nothingToPaste: "There is no text on the clipboard.",
    noCode: "No QR code was found in this image.",
    unknown: "Not a Dash code.",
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
    failed: "The recovery phrase can't be shown right now. Try again.",
    failedKeys: "This screen can't be opened right now. Try again.",
    tryAgain: "Try again",
    label: "Recovery phrase",
    copy: "Copy recovery phrase…",
    copyWarning: "Writing your phrase down is safer. Other apps can read your clipboard, and clipboard history can save or sync the words across devices. Anyone with them can take your Dash. Paste only into a trusted password manager. Passphrases aren’t included.",
    copyAnyway: "Copy anyway",
    copied: "Copied. After pasting, clear your clipboard and its history.",
    suggestions: "Suggestions",
    /** A phone's count of the words typed, of the phrase's length. */
    count: "{count} of {total}",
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
      text: "This coin isn't spendable until the payment that sent it confirms.",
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
    activityFiltered: { title: "Nothing matches these filters", },
    contacts: { title: "No contacts yet", },
    notifications: { title: "No notifications yet", },
    notificationsNoIdentity: { title: "No notifications yet", },
    addressSend: { title: "No sending addresses yet", },
    addressReceive: { title: "No receiving addresses yet", },
    addressSearch: { title: "No entry matches the search", },
    coins: { title: "No coins yet", },
    coinsStarting: { title: "The wallet is still starting", },
    coinsSyncing: { title: "Coins are still syncing", },
    coinsStopped: { title: "Syncing has stopped", },
    coinsUnreadable: { title: "Could not tell whether the wallet has caught up", },
    coinsHidden: { title: "Every coin here is a CoinJoin coin", },
    peers: { title: "No peers are connected", message: "Check your internet connection. The wallet keeps looking for peers." },
    join: { title: "Join DashPay", },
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
