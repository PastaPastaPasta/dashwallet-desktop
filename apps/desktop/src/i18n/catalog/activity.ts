import type { Tree } from "../core";

export const activity = {
  /** Activity on a phone: one search field, the filters in a sheet, the active ones as chips. */
  list: {
    /** The sheet behind the header's More button. */
    actions: "Activity",
    search: "Search address, transaction id or label",
    /** A phone's narrower field. */
    "search@mobile": "Search address, ID or label",
    exportCsv: "Export CSV",
    filter: "Filters",
    /** The Filter button's name while filters are on. */
    filterOn: { one: "Filters, {count} on", other: "Filters, {count} on" },
    filterTitle: "Filter activity",
    type: "Type",
    date: "Date",
    minAmount: "Minimum amount",
    /** The chip of the minimum-amount filter; {amount} as typed, with its unit. */
    minAmountChip: "At least {amount}",
    /** A chip's remove button; {name} is the chip's text. */
    removeFilter: "Remove the filter {name}",
    clearAll: "Clear all",
    /** The filter sheet's close button once the matches are counted. */
    show: { one: "Show {count} transaction", other: "Show {count} transactions" },
    showNone: "No matches",
    done: "Done",
    /** The tax category filter (history/taxCategory.ts), in the sheet and the window's filter row. */
    taxCategory: "Tax category",
    allCategories: "All categories",
  },
  /** The private note on a transaction, kept in the wallet and its backups. */
  note: {
    title: "Private note",
    placeholder: "Add a private note",
    save: "Save note",
    saved: "Saved in this wallet.",
    failed: "The note couldn’t be saved. Try again.",
    /** A note this device kept from before notes moved into the wallet, which the wallet did not take:
     * it holds another note for the transaction, or this one is too long. Shown as it is. */
    earlier: "Earlier note on this device",
    removeEarlier: "Remove earlier note",
  },
  /** How a transaction counts for taxes. Internal: money that only moved between this wallet's own
   * coins (mixing, a payment to yourself). */
  tax: {
    title: "Tax category",
    /** The first option: the category the transaction gets by itself; {category} is one below. */
    automatic: "Automatic ({category})",
    income: "Income",
    expense: "Expense",
    transferIn: "Transfer in",
    transferOut: "Transfer out",
    internal: "Internal",
    failed: "The tax category couldn’t be saved. Try again.",
  },
  /** Activity ▸ Export: the file's format. */
  export: {
    title: "Export history",
    intro: "Exports the transactions your filters show.",
    format: "Format",
    core: "Dash Core CSV",
    coreHint: "The columns Dash Core exports: date, type, label, address, amount and ID.",
    taxReport: "Tax report",
    taxReportHint: "Each transaction with its tax category, fee, value when it happened and your private note.",
    taxBit: "Tax software (TaxBit CSV)",
    taxBitHint: "Income, expenses and transfers in the universal CSV that crypto tax services import.",
    export: "Export",
    exported: "Exported to {path}.",
    /** Dash Core's CSV is written by the engine, which doesn't know tax categories. */
    coreFiltered: "Not with the tax category filter on. Clear it to export this format.",
    failed: "The history could not be exported. {reason}",
  },
  abandon: {
    sweepResendHint: "Use Resend to finish moving these mixed coins. They stay reserved until the move or a competing spend is locked or confirmed.",
    sweepResendQuestion: "Send the same move within this wallet again? There’s no new fee. The coins stay reserved until the move or a competing spend is locked or confirmed.",
    sweepResendConfirm: "Resend move",
    sweepResendCancel: "Keep abandoned",
    sweepResendUnknown: "DashPay Desktop couldn't verify the send. It will try again when it reconnects. The coins stay reserved.",
    spending: "Abandon this transaction? DashPay Desktop stops counting it, but it may still send it again while retries stop. For payments, unspent coins come back after retries stop and the rescan finishes. Coins used to move or consolidate mixed coins stay reserved until the move or a competing spend is locked or confirmed. To retry an abandoned move, choose Resend in Activity. The original payment can still go through. Before paying again, check that it can no longer confirm. Using different coins could pay twice.",
    notSpending: "Abandon this transaction? DashPay Desktop stops counting it. If it's locked or confirmed anyway, it counts again.",
    unknownInputs:
      "Abandon this transaction? DashPay Desktop stops counting it, but it may still send it again while retries stop. Coins used to move or consolidate mixed coins stay reserved until the move or a competing spend is locked or confirmed. To retry an abandoned move, choose Resend in Activity. If the transaction is locked or confirmed anyway, it counts again. If you sent this payment, check that it can no longer confirm before paying again. Using different coins could pay twice.",
    rescanFirst: "Restart DashPay Desktop, run Rescan from the wallet's birth, then try Abandon again.",
    /** Beside Abandon on a payment whose coin is pending because it may never confirm
     * (`coins.pendingUnproven`). */
    unprovenParentHint:
      "This payment may never confirm, for example if the coins it spends were already spent elsewhere. If it stays unconfirmed, you can abandon it so DashPay Desktop stops showing its pending coin. Coins the payment spent come back once DashPay Desktop has checked that they haven't been spent elsewhere. If it confirms anyway, the coin is counted again.",
    /** In an abandoned payment's details while a rescan checks a coin it spent before giving it back. */
    checkingSpentCoins:
      "DashPay Desktop is checking the coins this payment spent. Any that haven't been spent elsewhere come back to your balance when the check finishes.",
    /** The engine refused with `rescan_in_progress`: after a chain fork it catches up for about a block. */
    catchingUp: "The wallet is catching up with the network. Try again once it has finished.",
    settledChild:
      "This transaction can't be abandoned because a later transaction that depends on it is already locked or confirmed.",
    platformFunding:
      "This payment can't be abandoned, because it pays for a Platform transfer, identity balance top-up or username registration that hasn't finished. DashPay Desktop sends it again until that finishes.",
    /** A saved transaction of {wallet} doesn't read; more than one wallet is open. */
    recordUnreadable:
      "DashPay Desktop can't read one of the transaction records in {wallet}, so Abandon and Remove Unconfirmed are unavailable in every wallet until it's fixed. To fix it, you'll remove {wallet} and restore it from its recovery phrase. First make sure you have that phrase and your own copies of any masternode keys or shared-masternode standbys you added, because the phrase doesn't restore them. Then, in {settings} ▸ {walletTab}, remove {wallet} and restore it with {addWallet} and its phrase. Its coins come back once it syncs. Wait until it has finished syncing before you use Abandon or Remove Unconfirmed in any wallet.",
    /** As `recordUnreadable`, with only {wallet} open. */
    recordUnreadableOnly:
      "DashPay Desktop can't read one of the transaction records in {wallet}, so Abandon and Remove Unconfirmed are unavailable until it's fixed. To fix it, you'll remove {wallet} and restore it from its recovery phrase. First make sure you have that phrase and your own copies of any masternode keys or shared-masternode standbys you added, because the phrase doesn't restore them. Then, in {settings} ▸ {walletTab}: add another wallet (a new one is fine), remove {wallet}, and restore it with {addWallet} and its phrase. Its coins come back once it syncs. Wait until it has finished syncing before you use Abandon or Remove Unconfirmed. You can remove the extra wallet afterwards.",
    /** Above the confirm, while the payment holds its hold from before a restore (Q92 H2). */
    restoredHint:
      "This payment was still pending in your wallet data from before the upgrade, and it hasn't confirmed since. Anything you did with it after the upgrade, such as abandoning it, is no longer recorded here.",
    /** Instead of Abandon, while the restored wallet data is still being checked. */
    restoredGate: "DashPay Desktop is checking the wallet data it restored from before the upgrade. You can abandon this payment once the wallet has finished syncing.",
  },
  /** A transaction DashPay Desktop dropped itself because it can never confirm: its chip and status
   * word, and the line its details show for where the engine says its coins are. */
  status: {
    droppedLabel: "Dropped",
    /** Every coin of the wallet's own it used is back in the balance. */
    dropped:
      "DashPay Desktop dropped this payment because it can never confirm: it depends on a coin or payment that was spent or replaced elsewhere. Any of your own coins it used are back in your balance.",
    /** The drop holds its coins; {whatCanIDo} is the link label under Home's held amount. */
    droppedHeld:
      "DashPay Desktop dropped this payment because it can never confirm. It can't tell yet whether the coins it used were spent elsewhere, so it holds them back, and they're counted in the held amount on Home. To get back any that weren't spent, open {whatCanIDo} under that amount on Home.",
    /** A running rescan brings its coins back. */
    droppedReleasing:
      "DashPay Desktop dropped this payment because it can never confirm. Any of your own coins it used will be back in your balance when the current rescan finishes.",
    /** No scan running brings a coin back; {tools} is the Tools screen, {rescan} its Rescan button. */
    droppedRescan:
      "DashPay Desktop dropped this payment because it can never confirm. Some of your own coins it used aren't back in your balance yet. To get them back, open {tools} and run {rescan} from the wallet's birth.",
    /** A coin's funding block is below the wallet's birth; {birthTitle} is Repair's birth field. */
    droppedRescanFrom:
      "DashPay Desktop dropped this payment because it can never confirm. Some of your own coins it used aren't back in your balance yet, because they're older than this wallet's birth height. To get them back, open {tools} and set {birthTitle} to {height} or lower.",
    /** A coin came from a transaction that isn't in a block yet. */
    droppedAwaitingFunding:
      "DashPay Desktop dropped this payment because it can never confirm. Some of your own coins it used came from a transaction that hasn't confirmed yet. They'll be back in your balance if it confirms.",
    /** The never-valid incoming transaction itself. */
    droppedClaim: "DashPay Desktop dropped this transaction because it was never valid, so it can never confirm. It no longer counts toward your balance.",
    /** Home's link under the held amount, until Home names it itself. */
    whatCanIDo: "What can I do?",
  },
  /** The notice of payments dropped because what they spent came from an incoming transaction that
   * was never valid, shown once their coins are back, until dismissed. */
  invalidSource: {
    notice:
      "A payment of {amount} to {recipient} didn't go through. The Dash it used came from an incoming transaction that was never valid, so DashPay Desktop dropped the payment.",
    /** A phone says it short (W4); Details says why. */
    "notice@mobile": "A payment of {amount} to {recipient} didn't go through. Any of your own Dash it used is back.",
    /** Two or more. */
    noticeSeveral: {
      other: "{count} payments didn't go through. The Dash they used came from an incoming transaction that was never valid, so DashPay Desktop dropped them.",
    },
    "noticeSeveral@mobile": {
      other: "{count} payments didn't go through. Any of your own Dash they used is back.",
    },
    details: "Details",
    dismiss: "Dismiss",
    /** The payment's details, under its status. */
    detail:
      "This payment to {recipient} used Dash that an incoming transaction said was yours. That transaction was never valid, so the payment could never confirm. Nothing left your wallet: any of your own coins the payment used are back in your balance. If {recipient} still needs to be paid, send the payment again.",
  },
  /** Transaction details ▸ Details (QT-090, IOS-032). */
  detail: {
    /** The address row of a sent and of a received transaction. */
    to: "To",
    receivedWith: "Received with",
    /** After an address the wallet owns. */
    ownAddress: "(own address)",
    rawTransaction: "Raw transaction",
    /** The row's copy button. */
    copyRawTransaction: "Copy raw transaction",
    /** A phone's OS share sheet for the transaction: its id and explorer link. */
    share: "Share",
    shareTitle: "Dash transaction",
  },
  /** The details of a Shielded or Platform-address row, from its own activity record. */
  sourceDetail: {
    title: "Transaction details",
    loading: "Loading details…",
    /** The record left the list while its details were open. */
    gone: "This activity is no longer listed.",
    status: {
      confirmed: "Confirmed",
      pending: "Pending",
      notAccepted: "Not accepted",
    },
    /** The text the sender attached to a Shielded payment. */
    memo: "Memo",
    from: "From",
    to: "To",
    /** The wallet's own Platform address that a Platform row changed. */
    platformAddress: "Platform address",
    fee: "Fee",
    /** A Platform send whose fee is the estimate it was charged. */
    feeEstimated: "Fee (estimated)",
    platformBlock: "Platform block",
    copyAddress: "Copy address",
    /** A Platform payment that may still go through: its way out moves the same funds to the Dash wallet. */
    moveToCore: "Move to Dash wallet",
    /** A generic pending Shielded payment or move awaiting confirmation (not a held refusal). */
    pendingShieldedSpend: "Don't send it again: Activity shows it until it's confirmed.",
    /** A Shielded payment Platform refused when it was sent. */
    refusal: {
      /** Its funds ({amount}) stay held until DashPay Desktop proves it can no longer go through. */
      held: "Dash Platform didn't accept this payment when it was sent, but it may still accept it later. Until DashPay Desktop can prove it no longer can, the Shielded funds it spends ({amount}) stay held. Don't send this payment again: both could go through. If it goes through, Activity shows it as sent. If it can no longer go through, the hold ends, and any of those funds that another payment hasn't spent become spendable again. This can take hours, or days when Shielded is quiet.",
      /** As `held`, with no amount known. */
      heldNoAmount:
        "Dash Platform didn't accept this payment when it was sent, but it may still accept it later. Until DashPay Desktop can prove it no longer can, the Shielded funds it spends stay held. Don't send this payment again: both could go through. If it goes through, Activity shows it as sent. If it can no longer go through, the hold ends, and any of those funds that another payment hasn't spent become spendable again. This can take hours, or days when Shielded is quiet.",
      /** After DashPay Desktop proved it can no longer go through. */
      released: "Dash Platform didn't accept this payment, and it can no longer go through, so DashPay Desktop has stopped holding the Shielded funds it used. Any of those funds that another payment hasn't spent are spendable again.",
    },
  },
} as const satisfies Tree;
