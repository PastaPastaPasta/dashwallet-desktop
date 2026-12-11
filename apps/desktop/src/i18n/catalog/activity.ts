import type { Tree } from "../core";

export const activity = {
  /** Activity on a phone: one search field, the filters in a sheet, the active ones as chips. */
  list: {
    /** The sheet behind the header's More button. */
    actions: "Activity",
    search: "Search address, ID or label",
    /** A phone's narrower field. */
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
    saved: "Saved.",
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
    sweepResendHint: "Use Resend to finish moving these mixed coins.",
    sweepResendQuestion: "Send this move again? There's no new fee.",
    sweepResendConfirm: "Resend move",
    sweepResendCancel: "Keep abandoned",
    sweepResendUnknown: "Couldn't confirm it was sent. DashPay Desktop tries again when it reconnects.",
    spending: "Abandon this transaction? It may still go through. Before paying again, make sure it can no longer confirm, or you could pay twice.",
    notSpending: "Abandon this transaction? It stops counting toward your balance. If it confirms anyway, it counts again.",
    unknownInputs:
      "Abandon this transaction? If it confirms anyway, it counts again. If you sent this payment, make sure it can no longer confirm before paying again, or you could pay twice.",
    rescanFirst: "Restart DashPay Desktop, run Rescan from the wallet's birth, then try Abandon again.",
    /** Beside Abandon on a payment whose coin is pending because it may never confirm
     * (`coins.pendingUnproven`). */
    unprovenParentHint:
      "This payment may never confirm. If it stays unconfirmed, you can abandon it. If it confirms anyway, it counts again.",
    /** In an abandoned payment's details while a rescan checks a coin it spent before giving it back. */
    checkingSpentCoins:
      "Checking the coins this payment used. Unspent ones come back to your balance when it's done.",
    /** The engine refused with `rescan_in_progress`: after a chain fork it catches up for about a block. */
    catchingUp: "The wallet is catching up with the network. Try again once it has finished.",
    settledChild:
      "This can't be abandoned: a later transaction that depends on it has already confirmed.",
    platformFunding:
      "This can't be abandoned: it pays for a Platform transfer, top-up or username that hasn't finished. DashPay Desktop keeps sending it until it does.",
    /** A saved transaction of {wallet} doesn't read; more than one wallet is open. */
    recordUnreadable:
      "DashPay Desktop can't read one of the transaction records in {wallet}, so Abandon and Remove Unconfirmed are unavailable in every wallet until it's fixed. To fix it, you'll remove {wallet} and restore it from its recovery phrase. First make sure you have that phrase and your own copies of any masternode keys or shared-masternode standbys you added, because the phrase doesn't restore them. Then, in {settings} ▸ {walletTab}, remove {wallet} and restore it with {addWallet} and its phrase. Its coins come back once it syncs. Wait until it has finished syncing before you use Abandon or Remove Unconfirmed in any wallet.",
    /** As `recordUnreadable`, with only {wallet} open. */
    recordUnreadableOnly:
      "DashPay Desktop can't read one of the transaction records in {wallet}, so Abandon and Remove Unconfirmed are unavailable until it's fixed. To fix it, you'll remove {wallet} and restore it from its recovery phrase. First make sure you have that phrase and your own copies of any masternode keys or shared-masternode standbys you added, because the phrase doesn't restore them. Then, in {settings} ▸ {walletTab}: add another wallet (a new one is fine), remove {wallet}, and restore it with {addWallet} and its phrase. Its coins come back once it syncs. Wait until it has finished syncing before you use Abandon or Remove Unconfirmed. You can remove the extra wallet afterwards.",
    /** Above the confirm, while the payment holds its hold from before a restore (Q92 H2). */
    restoredHint:
      "This payment was pending before the upgrade and hasn't confirmed since.",
    /** Instead of Abandon, while the restored wallet data is still being checked. */
    restoredGate: "You can abandon this payment once the wallet has synced.",
  },
  /** A transaction DashPay Desktop dropped itself because it can never confirm: its chip and status
   * word, and the line its details show for where the engine says its coins are. */
  status: {
    droppedLabel: "Dropped",
    /** Every coin of the wallet's own it used is back in the balance. */
    dropped:
      "This payment can never confirm. Any of your own Dash it used is back in your balance.",
    /** The drop holds its coins; {whatCanIDo} is the link label under Home's held amount. */
    droppedHeld:
      "This payment can never confirm. Its coins are held for now. To get back any that weren't spent, open {whatCanIDo} under the held amount on Home.",
    /** A running rescan brings its coins back. */
    droppedReleasing:
      "This payment can never confirm. The coins it used come back when the current check finishes.",
    /** No scan running brings a coin back; {tools} is the Tools screen, {rescan} its Rescan button. */
    droppedRescan:
      "This payment can never confirm. To get back the coins it used, open {tools} and run {rescan} from the wallet's birth.",
    /** A coin's funding block is below the wallet's birth; {birthTitle} is Repair's birth field. */
    droppedRescanFrom:
      "This payment can never confirm. To get back the coins it used, open {tools} and set {birthTitle} to {height} or lower.",
    /** A coin came from a transaction that isn't in a block yet. */
    droppedAwaitingFunding:
      "This payment can never confirm. The coins it used come back if the payment that funded them confirms.",
    /** The never-valid incoming transaction itself. */
    droppedClaim: "This transaction was never valid. It no longer counts toward your balance.",
    /** Home's link under the held amount, until Home names it itself. */
    whatCanIDo: "What can I do?",
  },
  /** The notice of payments dropped because what they spent came from an incoming transaction that
   * was never valid, shown once their coins are back, until dismissed. */
  invalidSource: {
    notice:
      "A payment of {amount} to {recipient} didn't go through. Any of your own Dash it used is back.",
    /** A phone says it short (W4); Details says why. */
    /** Two or more. */
    noticeSeveral: {
      other: "{count} payments didn't go through. Any of your own Dash they used is back.",
    },
    details: "Details",
    dismiss: "Dismiss",
    /** The payment's details, under its status. */
    detail:
      "This payment to {recipient} used Dash from an incoming transaction that was never valid, so it couldn't go through. Nothing left your wallet. If {recipient} still needs paying, send it again.",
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
      held: "Dash Platform hasn't accepted this payment, but still may. Don't send it again: both could go through. The Shielded funds it uses ({amount}) stay held until it goes through or no longer can, which can take hours, or days when Shielded is quiet.",
      /** As `held`, with no amount known. */
      heldNoAmount:
        "Dash Platform hasn't accepted this payment, but still may. Don't send it again: both could go through. The Shielded funds it uses stay held until it goes through or no longer can, which can take hours, or days when Shielded is quiet.",
      /** After DashPay Desktop proved it can no longer go through. */
      released: "This payment can no longer go through. Its Shielded funds are spendable again.",
    },
  },
} as const satisfies Tree;
