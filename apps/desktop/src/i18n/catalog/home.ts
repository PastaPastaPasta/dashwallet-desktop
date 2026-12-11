import type { Tree } from "../core";

export const home = {
  title: "Home",
  hero: {
    label: "Balance",
    show: "Show balance",
    hide: "Hide balance",
    /** A phone shortens the hero (W4): a tap shows every decimal, the eye in the top bar hides it. */
    whole: "Tap to show every decimal",
    shorter: "Tap to show fewer decimals",
    unavailableTitle: "Not available until sync completes",
    unavailable: "Balance unavailable",
    /** A breakdown amount that could not be read; shown as "—", said to screen readers. */
    notAvailable: "not available",
    /** A breakdown amount still being read; shown as "…", said to screen readers. */
    loading: "loading",
  },
  /** The hero's line above the balance. */
  sync: {
    syncing: "Syncing, balance may change",
    stopped: "Sync stopped, balance may be out of date",
    notStarted: "Not synced yet",
    unreadable: "Can't check sync, balance may change",
    unknownSyncing: "Syncing balance",
    unknownNotSynced: "Not synced yet",
  },
  /** The breakdown under the hero: each pool's name and what it is. */
  pools: {
    core: { title: "Dash", subtitle: "Dash wallet" },
    mixing: { title: "Mixing", subtitle: "CoinJoin in progress" },
    mixed: { title: "Mixed", subtitle: "CoinJoin funds" },
    shielded: { title: "Shielded", subtitle: "Private balance" },
    platform: { title: "Platform", subtitle: "Platform addresses" },
  },
  mixed: { mixing: "Mixing" },
  poolInfo: {
    /** A phone shows balances shortened (W4); a pool's sheet gives the whole amount. */
    exact: "Exact balance: {amount}",
    mixing: {
      title: "Mixing balance",
      text: "Dash that CoinJoin is still mixing. It shows as Mixed once it's done.",
    },
    mixed: { title: "Mixed balance", text: "Fully mixed CoinJoin funds. Choose Mixed in Send to spend them." },
    core: {
      title: "Dash",
      text: "Your everyday Dash. Send it to any Dash address, or move it into Shielded or Platform.",
    },
    shielded: {
      title: "Shielded balance",
      text: "Private Dash. Payments from it hide the amount and who sent it.",
    },
    platform: {
      title: "Platform addresses",
      text: "Dash on Platform. Use it to top up your DashPay username, or move it back to your wallet.",
    },
  },
  /** The Core row's subtitle: what is still arriving, and what is held. Parts joined by `separator`. */
  core: {
    pending: "{amount} pending",
    pendingExcluded: "{amount} held",
    pendingDetail: "Included in your balance while it confirms",
    pendingExcludedDetail: "Not included until it's confirmed",
    immature: "{amount} immature",
    locked: "{amount} locked",
    separator: " · ",
    /** Coins a dropped payment holds back, every one of known value. */
    heldUnfinished: "{amount} held by an unfinished payment",
    /** As `heldUnfinished`, when some held coins' value is unknown: {amount} sums the known ones. */
    heldUnfinishedAtLeast: "At least {amount} held by an unfinished payment",
    /** No held coin's value is known; {count} is how many are held. */
    heldUnfinishedUnvalued: {
      one: "A coin held by an unfinished payment",
      other: "{count} coins held by an unfinished payment",
    },
    /** The link beside the held line that opens `heldUnfinished.wayOut…`. */
    heldWhatCanIDo: "What can I do?",
  },
  /** What to do about the coins a dropped payment holds. A wallet a recovery phrase restores is
   * removed and added again, scanning the whole chain (the …Single texts when it is the only open
   * wallet); one added from a seed without a phrase, or from a wallet.dat with legacy address
   * ranges, is kept (`keep…`). While a transaction that uses a held coin isn't final, any other
   * waits (`waiting`). The labels are the app's own. */
  heldUnfinished: {
    waiting:
      "This payment was stopped, but the coins it was using are still held. A transaction using some of them isn't final yet. When it is, this shows how to get the rest back. Until then, don't remove or restore {wallet}.",
    wayOut:
      "This payment was stopped, but the coins it was using are still held. To get back any coins the payment didn't spend, you'll remove {wallet} and restore it from its recovery phrase. First make sure you have that phrase, and its BIP39 passphrase if the wallet was created with one. That isn't the passphrase you unlock DashPay Desktop with: the same words without it restore a different wallet. Check too whether you added {wallet} as {coreCompat}, because you need to choose the same again. Keep your own copies of any masternode keys or shared-masternode standbys you added, because the phrase doesn't restore them. Removing {wallet} also unlocks any coins you locked with {lockUnspent} in {tools} ▸ {coinSelection}, so note which they are and lock them again before you send or mix. Then, in {settings} ▸ {walletTab}, remove {wallet} (if it asks you to open another wallet first, do that), and restore it with {addWallet} and its phrase. On {optionsTitle}, enter the BIP39 passphrase if it has one, set {coreCompat} the same way as before, and under {scanFrom}, choose The beginning. It scans the whole chain again, which can take a long time. Coins the payment didn't spend come back once it has finished syncing. Until then, coins {wallet} has already spent can show as unspent, so don't send anything from it until syncing finishes: the network won't accept a payment that uses one of them. If the unfinished payment was replaced by a newer version that hasn't confirmed yet, a coin only that newer version uses can also come back as unspent. Spending it conflicts with that payment, and only one of the two goes through.",
    wayOutSingle:
      "This payment was stopped, but the coins it was using are still held. To get back any coins the payment didn't spend, you'll remove {wallet} and restore it from its recovery phrase. First make sure you have that phrase, and its BIP39 passphrase if the wallet was created with one. That isn't the passphrase you unlock DashPay Desktop with: the same words without it restore a different wallet. Check too whether you added {wallet} as {coreCompat}, because you need to choose the same again. Keep your own copies of any masternode keys or shared-masternode standbys you added, because the phrase doesn't restore them. Removing {wallet} also unlocks any coins you locked with {lockUnspent} in {tools} ▸ {coinSelection}, so note which they are and lock them again before you send or mix. Then, in {settings} ▸ {walletTab}, remove {wallet}. If it asks you to open another wallet first, open it, remove {wallet}, and restore it with {addWallet} and its phrase. Otherwise DashPay Desktop shows {welcomeTitle} once {wallet} is removed: choose {welcomeRestore} and enter its phrase. On {optionsTitle}, enter the BIP39 passphrase if it has one, set {coreCompat} the same way as before, and under {scanFrom}, choose The beginning. It scans the whole chain again, which can take a long time. Coins the payment didn't spend come back once it has finished syncing. Until then, coins {wallet} has already spent can show as unspent, so don't send anything from it until syncing finishes: the network won't accept a payment that uses one of them. If the unfinished payment was replaced by a newer version that hasn't confirmed yet, a coin only that newer version uses can also come back as unspent. Spending it conflicts with that payment, and only one of the two goes through.",
    wayOutWatchOnly:
      "This payment was stopped, but the coins it was using are still held. To get back any coins the payment didn't spend, you'll remove {wallet} and add it again as a watch-only wallet. First make sure you have its extended public key (the wallet that signs for it can show it) and your own copies of any masternode keys or shared-masternode standbys you added, because the key doesn't restore them. Removing {wallet} also unlocks any coins you locked with {lockUnspent} in {tools} ▸ {coinSelection}, so note which they are and lock them again before you send or mix. Then, in {settings} ▸ {walletTab}, remove {wallet} and add it again with {addWatchOnly} and that key. It scans the whole chain again, which can take a long time. Coins the payment didn't spend come back once it has finished syncing. Until then, coins {wallet} has already spent can show as unspent, so don't create a payment from it until syncing finishes: the network won't accept a payment that uses one of them. If the unfinished payment was replaced by a newer version that hasn't confirmed yet, a coin only that newer version uses can also come back as unspent. Spending it conflicts with that payment, and only one of the two goes through.",
    wayOutWatchOnlySingle:
      "This payment was stopped, but the coins it was using are still held. To get back any coins the payment didn't spend, you'll remove {wallet} and add it again as a watch-only wallet. First make sure you have its extended public key (the wallet that signs for it can show it) and your own copies of any masternode keys or shared-masternode standbys you added, because the key doesn't restore them. Removing {wallet} also unlocks any coins you locked with {lockUnspent} in {tools} ▸ {coinSelection}, so note which they are and lock them again before you send or mix. Then, in {settings} ▸ {walletTab}: add another wallet (a new one is fine), remove {wallet}, and add it again with {addWatchOnly} and that key. It scans the whole chain again, which can take a long time. Coins the payment didn't spend come back once it has finished syncing. Until then, coins {wallet} has already spent can show as unspent, so don't create a payment from it until syncing finishes: the network won't accept a payment that uses one of them. If the unfinished payment was replaced by a newer version that hasn't confirmed yet, a coin only that newer version uses can also come back as unspent. Spending it conflicts with that payment, and only one of the two goes through. You can remove the extra wallet afterwards.",
    keepRaisedLookahead:
      "Keep {wallet}. Restoring it from its phrase may leave some addresses out. The coins this payment was using are still held. The rest of the wallet works as usual.",
    keepNoPhrase:
      "This payment was stopped, but the coins it was using are still held. Keep {wallet}: it has no recovery phrase, so removing it deletes its keys from this computer. The held coins are still yours. The rest of {wallet} works as usual.",
    "keepNoPhrase@mobile": "This payment was stopped, but the coins it was using are still held. Keep {wallet}: it has no recovery phrase, so removing it deletes its keys from this device. The held coins are still yours. The rest of {wallet} works as usual.",
    keepLegacy:
      "This payment was stopped, but the coins it was using are still held. Keep {wallet}: it came from a Dash Core wallet.dat, and restoring it from a phrase would leave some coins out. The held coins are still yours. The rest of {wallet} works as usual.",
  },
  /** The Shielded row's subtitle while a payment that may still go through holds part of it.
   * `amount` is the held total with its unit; `count` the payments holding it. */
  shielded: {
    /** The Shielded row's subtitle while a sync pass runs on a ready account, such as the refresh after a transfer. */
    syncing: "Syncing, balance may change",
    /** While the last sync pass of a ready account failed: the balance may lack a recent move's change. */
    stale: "Balance may be out of date",
    pending: "Pending history (in + out): {amount}",
    credits: { one: "{amount}", other: "{amount}" },
    held: {
      one: "{amount} held for a payment",
      other: "{amount} held for {count} payments",
    },
  },
  platform: {
    outgoing: "Outgoing pending · cached balance",
    held: "Outgoing unconfirmed · cached balance",
    incoming: "Incoming pending · cached balance",
    bothPending: "Transfers pending · cached balance",
    unverified: "Unverified · cached balance",
  },
  shortcuts: {
    label: "Shortcuts",
    receive: "Receive",
    send: "Send",
    backup: "Back up",
    scan: "Scan",
    transfer: "Transfer",
    payContact: "Pay contact",
    requestAmount: "Request",
    swap: "Swap",
    explore: "Explore",
    coinJoin: "CoinJoin",
    shielded: "Shielded",
    walletConnect: "WalletConnect",
    activity: "Activity",
    lock: "Lock",
    /** The bar's own button, and its long press, open the editor. */
    edit: "Edit shortcuts",
    /** What each destination does, in the editor's list. */
    hints: {
      receive: "Show your address and QR code",
      send: "Pay an address, a contact or a link",
      scan: "Pay from a QR code",
      transfer: "Move Dash between your balances",
      payContact: "Pay someone in your contacts",
      requestAmount: "Ask for a set amount with a QR code",
      swap: "Swap Dash and other coins",
      explore: "Gift cards and places to spend Dash",
      coinJoin: "Mix coins for more privacy",
      shielded: "Move Dash into your Shielded balance",
      backup: "Back up your recovery phrase",
      walletConnect: "Connect to a web app",
      activity: "See all your transactions",
      lock: "Lock the wallet now",
    },
    editor: {
      title: "Edit shortcuts",
      intro: "Choose the four actions at the top of Home. Pick a slot, then what goes in it.",
      "intro@mobile": "Choose the four actions at the top of Home. Tap a slot, then what goes in it.",
      /** The bar's slots, as buttons; {position} counts from 1, {name} is what is in it. */
      slot: "Slot {position}: {name}",
      slots: "Shortcuts on Home",
      /** The list under the slots; {position} is the chosen slot. */
      choose: "Put in slot {position}",
      onHome: "On Home",
      moveLeft: "Move left",
      moveRight: "Move right",
      reset: "Use the defaults",
      done: "Done",
      failed: "Your shortcuts couldn’t be saved. Try again.",
    },
  },
  backupReminder: {
    title: "Back up your wallet",
    text: "Write down your recovery phrase so you can get your Dash back if this computer is lost.",
    "text@mobile": "Write down your recovery phrase so you can get your Dash back if this device is lost.",
    backup: "Back up now",
    later: "Remind me tomorrow",
    dismiss: "Dismiss",
  },
  invitation: {
    title: "You have a DashPay invitation",
    inviter: "Invited by {name}",
    ready: "Claim it to get your DashPay username.",
    claimed: "This invitation has already been claimed.",
    expired: "This invitation has expired.",
    invalid: {
      malformed: "This invitation link is broken.",
      wrongNetwork: "This invitation is for another Dash network.",
      assetLockNotFound: "This invitation isn't ready yet. Try again later.",
    },
    loading: "Checking this invitation…",
    failed: "Could not check this invitation. Try again.",
    claim: "Claim invitation",
    dismiss: "Dismiss",
  },
  history: {
    title: "History",
    /** `percent` has one decimal. */
    syncing: "Syncing {percent}%",
    filter: "Filter",
    hidden: "Recent transactions are hidden in discreet mode",
    failed: "Could not load transactions",
    tryAgain: "Try again",
    loading: "Loading transactions",
    seeAll: "See all transactions",
    /** The History header's link to Activity on a phone. */
    seeAllShort: "See all",
    bip39Restored: "This wallet was restored with a BIP39 passphrase. If it's empty but shouldn't be, remove it and restore again with the exact passphrase.",
  },
  /** The Unfinished transfers sheet: a lock's transaction ID, copied. */
  unfinished: { copyTxid: "Copy transaction ID" },
  /** The banner when the network has upgraded past this version (a security notice). */
  advisory: {
    label: "App update available",
    text: "The network has upgraded. Check for an app update.",
    link: "GitHub releases",
    dismiss: "Dismiss",
    openFailed: "Could not open the releases page.",
  },
  /** Open wallets whose history starts before the block data this install keeps: their earlier
   * payments are missing until chain data is reset. `wallet` is a wallet's name. */
  historyGap: {
    title: "Older payments aren't shown yet",
    oneWallet: "Payments in “{wallet}” before block {height} aren't shown yet, so its balance may be missing coins.",
    wallets: {
      other: "Payments in {count} wallets before block {height} aren't shown yet, so their balances may be missing coins.",
    },
    action: "Reset chain data and resync to fetch them. Your wallets and keys are kept. You can't send until it finishes.",
    notNow: "Not now",
  },
  /** An unfinished Dash Core export's unencrypted temporary file, found at the start. */
  exportStaging: {
    /** Toast: the start deleted it. */
    deleted: "An unfinished Dash Core export was deleted. Export again if you still need it.",
    /** Banner, until dismissed: the start could not delete it; `{path}` is its full path. */
    notDeleted: "An unfinished export couldn't be deleted. It isn't encrypted and can hold your private keys. Delete it yourself: {path}",
    label: "Unfinished export",
    dismiss: "Dismiss",
  },
} as const satisfies Tree;
