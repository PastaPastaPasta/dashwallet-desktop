import type { Tree } from "../core";

export const transfer = {
  title: "Transfer",
  shortcut: "Transfer",
  from: "From",
  to: "To",
  pick: { from: "Transfer from", to: "Transfer to" },
  swap: "Swap From and To",
  pools: { core: "Dash wallet", mixing: "Mixing", mixed: "Mixed", shielded: "Shielded", platform: "Platform" },
  unknownBalance: "—",
  /** An end's button: which end, its pool, its balance (or what it receives), and what the button does. */
  endLabel: "{end}: {pool}, {balance}. {pick}",
  balanceNotKnown: "balance not known",
  mixedIntro: "Transfer the coins this wallet can move from CoinJoin.",
  mixedToPlatform: "Move your CoinJoin funds to your Dash wallet before transferring to Platform.",
  mixedUnavailable: "No CoinJoin coins can be moved to this balance right now.",
  amountIn: "Amount ({unit})",
  max: "Max",
  wholeBalance: "This moves the spendable balance on your Platform addresses.",
  platformToCoreIntro: "The spendable balance on your Platform addresses moves to your Dash wallet. Dash Platform pays it to an address in your Dash wallet.",
  fee: "Fee about {fee} · You receive about {receive}",
  quoting: "Working out the fee…",
  /** Under a transfer's progress once its call has run for a second (it may wait for the wallet's start-up). */
  preparing: "Preparing the transfer…",
  /** A network switch refused while a transfer waits for its wallet's start-up. */
  preparingBlocksClose: "A transfer in one of your wallets is still being prepared. Try again when it's done.",
  outcome: {
    addedPlatform: "+{amount} added to Platform",
    toWallet: "{amount} sent to your Dash wallet",
    onItsWay: "About {amount} on its way to your Dash wallet",
    sent: "{amount} sent",
    balance: "New balance {balance}",
    refreshing: "Updating your balance in the background.",
    details: "Details",
    done: "Done",
    txid: "Transaction ID",
    reference: "Transfer reference",
    copyTxid: "Copy transaction ID",
    copyReference: "Copy transfer reference",
    explorer: "View in explorer",
    explorerFailed: "Could not open the explorer.",
  },
  review: {
    /** The review's lead line, above what arrives. */
    hero: {
      you: { exact: "You’ll receive", about: "You’ll receive about", atLeast: "You’ll receive at least" },
      recipient: { exact: "The recipient will receive", about: "The recipient will receive about", atLeast: "The recipient will receive at least" },
    },
    /** The review's rows: From and To, what arrives, each fee, and the total that leaves From. */
    rows: {
      from: "From",
      to: "To",
      amount: "Amount",
      you: { exact: "You receive", about: "You receive, about", atLeast: "You receive, at least" },
      recipient: { exact: "Recipient gets", about: "Recipient gets, about", atLeast: "Recipient gets, at least" },
      total: "Total",
      totalAbout: "Total, about",
      totalAtMost: "Total, at most",
    },
    /** From, for the ends that are not one of `pools`. */
    sources: { mixed: "CoinJoin balance", identity: "Identity balance" },
    /** Under the rows, when a fee comes out of the amount rather than on top of it. */
    fromAmount: {
      network: "The network fee comes out of the amount.",
      platform: "The Platform fee comes out of the amount.",
      pool: "The Platform pool fee comes out of the amount.",
      networkPlatform: "The network fee and the Platform fee come out of the amount.",
      networkPool: "The network fee and the Platform pool fee come out of the amount.",
    },
    networkFee: "Network fee",
    networkFeeAbout: "Network fee, about",
    platformFee: "Platform fee",
    platformFeeAbout: "Platform fee, about",
    platformFeeAtMost: "Platform fee, at most",
    poolFee: "Platform pool fee",
  },
  feeOnNextStep: "Fee shown on the next step",
  invalidAmount: "Enter an amount.",
  notEnoughSpendable: "Not enough spendable Dash: {amount} available.",
  why: { amount: "Enter an amount first.", max: "Working out the most you can move…" },
  /** Max from the Dash wallet (one lock of every coin it can spend, payments from contacts included, the fee out
   * of it): what it leaves there, before Confirm. */
  maxArriving: "{arriving} still arriving stays in your Dash wallet. Move it once it confirms.",
  /** Why Max from the Dash wallet can't run. */
  maxLocked: "Max can't run: some coins in your Dash wallet are locked. Enter an amount instead.",
  /** `count` is how many coins Max would spend. */
  maxTooMany: "Max needs at most 50 coins; this wallet has {count}. Enter an amount instead.",
  maxMixing: "Max can't run while mixing. Stop mixing first, or enter an amount.",
  maxMoveRunning: "Another move of your coins is running. Try Max again when it's done.",
  maxChanged: "Your Dash wallet changed since this was worked out. Review the amount again.",
  /** Max from the Dash wallet below the smallest amount: `amount` is what Max can move, `min` the
   * smallest amount. */
  maxBelowMinimum: "Max can move only {amount}, which is less than the smallest amount, {min}.",
  /** Max from the Dash wallet can move nothing yet: its coins are still arriving (`arriving`, as `maxArriving`'s), and
   * once they've confirmed they would clear this route's smallest amount and the fee. */
  maxAllArriving: "Your Dash wallet's coins are still arriving ({arriving}). Max can move them once they've confirmed.",
  /** As `maxAllArriving`, but even once they've confirmed the coins wouldn't clear this route's smallest amount and the
   * fee. */
  maxArrivingTooSmall: "Your Dash wallet's coins are still arriving ({arriving}), but even once they've confirmed, that's less than the smallest amount this transfer can move.",
  maxArrivingCantMove: "Your Dash wallet's coins are still arriving ({arriving}), but Max can't move them as they are, even once they've confirmed.",
  /** Max from the Dash wallet can move nothing, nothing is arriving, and every coin is a CoinJoin coin (as `mixedCore`). */
  maxNothing: "Max has nothing to move: your CoinJoin funds are kept apart from this transfer.",
  /** Max from the Dash wallet can move nothing, and nothing is arriving or left out. */
  maxEmpty: "There's nothing in your Dash wallet to move.",
  continue: "Continue",
  unsupported: "This move isn't available on desktop yet. Move the funds to your Dash wallet first.",
  /** An Activity row whose group settled with no evidence of which payment or move went through. */
  status: {
    sent: "Sent",
    sending: "Sending…",
    failed: "Transfer failed",
    settledUnknown: {
      title: "Settled with another payment or move",
      text: "This move and another payment or move from the same Platform addresses couldn't both go through, and only one did. DashPay Desktop can't tell which. Check your Platform balance and Dash wallet before moving again.",
    },
  },
  /** What a build keeps off on mainnet, each in place of its controls; `mainnetOffChip` beside the pool it can't reach. */
  platform: {
    mainnetOff: "This version can move and send from Platform addresses on test networks only.",
    mainnetOffChip: "Test networks only",
    /** In place of `mainnetOff` while the Platform addresses hold a balance. */
    mainnetHeld: "{amount} is on your Platform addresses. It's still yours. This version can move it to your Dash wallet on test networks only.",
    /** In place of both while a payment or move made earlier holds the addresses: its exit is offered. */
    mainnetHeldExit: "A payment or move you made earlier from your Platform balance hasn't finished, and DashPay Desktop can't tell yet whether it will go through. You can move what's on those Platform addresses to your Dash wallet instead. Only one of the two can go through, never both. If the earlier one goes through first, its recipient is paid and this move fails. If this move goes through, the earlier one doesn't, so whatever it paid for stays unpaid.",
    /** `mainnetHeldExit` for a hold of `count` (2 or more) records. */
    mainnetHeldExitSeveral: "{count} payments or moves you made earlier from your Platform balance haven't finished, and DashPay Desktop can't tell yet whether they will go through. You can move what's on those Platform addresses to your Dash wallet instead. If one of them goes through first, its recipient is paid and this move fails. If this move goes through, none of them do, so whatever they paid for stays unpaid.",
    /** After `mainnetHeldExit` while the addresses outside the hold hold credits. */
    mainnetHeldExitRest: "The rest of your Platform balance, {rest}, is still yours. This version can move it on test networks only.",
  },
  none: {
    absent: "Transfers move Dash between your Dash wallet, Shielded and Platform. This version has neither Shielded nor Platform addresses.",
    inactive: "Transfers move Dash between your Dash wallet, Shielded and Platform. Shielded is not active on this network yet, and this version has no Platform addresses.",
  },
  platformEmpty: "Nothing on your Platform addresses to move yet.",
  platformInactive: "Platform addresses are not active on this network yet.",
  noCoreBalance: "Nothing in your Dash wallet to move yet.",
  noCoreAvailable: "No Dash is available to move yet.",
  mixedCore: "Your CoinJoin funds are kept apart from this transfer.",
  /** Under the Mixed source, which shows Home's Mixed figure: what its move takes. */
  mixedMoves: "The move takes {amount} from CoinJoin, coins still mixing included.",
  heldCore: "Your Dash is locked or held for another payment.",
  confirmingCore: "Dash is still confirming. You can move it after an InstantSend lock or a block confirmation.",
  loading: "Reading your balances…",
  /** `what` is a route's name (`routeNames`). */
  running: "Running: {what}.",
  show: "Show",
  pauseMixing: "Pause mixing",
  another: "Another transfer",
  routeNames: {
    coreToMixing: "Mix an amount",
    coreToPlatform: "Add to Platform",
    shieldedToCore: "Move from Shielded to Dash wallet",
    shieldedToPlatform: "Move from Shielded to Platform",
    platformToCore: "Move from Platform to Dash wallet",
    platformToShielded: "Move from Platform to Shielded",
  },
  /** Platform → Shielded in one step (platform/shield.ts). */
  platformShield: {
    intro: "Moves an amount from your Platform balance into Shielded in one step. Dash Platform takes its fee from your Platform balance.",
    feeNote: "Dash Platform takes the fee it measures, about this, and keeps a small reserve for it on your Platform balance.",
    quoting: "Working out the fee…",
    back: "Back",
    go: "Confirm & move",
    running: { title: "Moving…", text: "Dash Platform confirms the move. You can close this: Activity shows it." },
    done: { title: "Moved to Shielded", text: "{amount} is in your Shielded balance after its next sync." },
    pending: { title: "Waiting for Dash Platform", text: "This move may still go through. We'll check again; don't move this balance again until it shows as done." },
    refused: "Nothing was moved.",
    belowMinimum: "The least you can move to Shielded is {min}.",
    close: "Close",
  },

  /** Platform → Dash wallet (platform/move.ts). */
  move: {
    dust: "{amount} on your Platform addresses cannot be moved to your Dash wallet right now.",
    message: "Everything on your Platform addresses moves to your Dash wallet. Dash Platform pays it to the address below.",
    rows: { taken: "Taken from Platform, about", fee: "Network fee, about", receive: "You receive about", to: "To your Dash wallet" },
    quoting: "Working out the fee…",
    quoteFailed: "The fee could not be worked out.",
    back: "Back",
    go: "Confirm & move",
    running: { title: "Moving…", text: "Dash Platform confirms the move. You can close this: Activity shows it." },
    done: {
      title: "Moved",
      text: "About {amount} is on its way to your Dash wallet. It shows in Activity once it arrives.",
      textWithFee: "About {amount} is on its way to your Dash wallet. The network fee was {fee}. It shows in Activity once it arrives.",
      debitOnly: "{taken} left your Platform addresses. Activity shows what arrives in your Dash wallet.",
      /** `debitOnly` when nothing says which member of its group went through. */
      debitUnknown: "{taken} left your Platform addresses, for this move or another payment or move from the same addresses. DashPay Desktop can't tell which. If it was this move, it arrives in your Dash wallet and shows in Activity.",
    },
    checkingOutcome: { title: "Checking…", text: "Checking Activity for the result." },
    replaced: { title: "Replaced by a retry", text: "This move was replaced by a retry. Activity shows the retry." },
    /** The move is the way out of a payment from Platform that may still go through: only one of the two goes through. */
    exitSend: {
      line: "This payment of {amount} to {recipient} may still go through. Moving uses the same Platform funds to send to your Dash wallet instead, so only one of the two can go through. If the move goes through, {recipient} isn't paid, and the amount, less fees, goes to your Dash wallet.",
      done: "Moved to Dash wallet. The payment to {recipient} didn't go through, so {recipient} wasn't paid.",
      lost: "The payment went through before the move, so {recipient} was paid. The move wasn't charged.",
    },
    /** The move is the way out of a cancel that may still go through, beside the move or payment it
     * cancels: only one of the three goes through. */
    exitCancel: {
      line: {
        move: "This cancel of {amount}, and the move it cancels, may still go through. Moving uses the same Platform funds to send to your Dash wallet instead, so only one of the three can go through. If this move goes through, neither of the others does, and the amount, less fees, goes to your Dash wallet.",
        payment:
          "This cancel of {amount}, and the payment to {recipient} it cancels, may still go through. Moving uses the same Platform funds to send to your Dash wallet instead, so only one of the three can go through. If this move goes through, neither of the others does, so {recipient} isn't paid, and the amount, less fees, goes to your Dash wallet.",
      },
      done: {
        move: "Moved to Dash wallet. The cancel and the earlier move didn't go through.",
        payment: "Moved to Dash wallet. The cancel and the payment to {recipient} didn't go through, so {recipient} wasn't paid.",
      },
      lostToCancel: {
        move: "The cancel went through before the move, so the amount is in your Platform balance, minus the cancel's fee. The move wasn't charged.",
        payment: "The cancel went through before the move, so {recipient} wasn't paid, and the amount is in your Platform balance, minus the cancel's fee. The move wasn't charged.",
      },
      lostToMove: "The earlier move went through first, so the amount is in your Dash wallet. This move wasn't charged.",
      lostToPayment: "The payment went through before the move, so {recipient} was paid. The move wasn't charged.",
    },
    /** The move is the way out of a move to the Dash wallet too small to cancel: only one of the two goes through. */
    exitMove: {
      line: "This move of {amount} may still go through. Moving again uses the same Platform funds, so only one of the two can go through, and either way the amount, less fees, reaches your Dash wallet.",
      lost: "The earlier move went through first, so the amount is in your Dash wallet. This move wasn't charged.",
    },
    failed: { title: "The move did not go through", text: "Another payment or move from your Platform balance went first, possibly from another device using the same recovery phrase. Check your Platform balance: anything still there can be moved again." },
    unseen: "Your move has an update.",
    waiting: {
      text: "This transfer is already in progress.",
      held: "An earlier payment or move from Platform may still go through. Wait for it to finish, then move again.",
      sendHeld: "A payment from Platform may still go through. Moving waits until it settles.",
      heldSend: "An earlier payment from your Platform balance may still go through. Wait for it to finish, or open it in Activity and move the same funds to your Dash wallet instead. If the move goes through, that payment isn't made.",
      action: "View in Activity",
    },
    check: { loading: "Checking for an unfinished move…", failed: "Could not check for an unfinished move.", again: "Check again" },
    show: "Show",
    close: "Close",
    /** An `invalid_argument` refusal without a detail. */
    notAccepted: "That was not accepted.",
    error: {
      insufficient: "Not enough on your Platform addresses: {needed} needed with the fee, {available} available.",
      insufficientFee: "There is not enough on your Platform addresses to cover the fee.",
      outOfRange: "Dash Platform moves between {min} and {max} at a time.",
      outOfRangeAmount: "Dash Platform does not take a move of this amount.",
      broadcastUnknown: "It may have been sent. Check Activity before trying again.",
      contextUnavailable: "Waiting for the network to sync and verify your Platform addresses. Try again shortly.",
      trustMismatch: "Your Platform addresses could not be verified against the network. Nothing was moved.",
      unavailable: "Dash Platform did not answer. Try again.",
      signerUnavailable: "Unlock the wallet fully and try again.",
      grantExceeded: "The cost went above what you approved. Try again.",
      quoteChanged: "What you can move from your Platform addresses changed since you reviewed this move. Review it again.",
      featureOff: "Platform addresses are turned off.",
      /** `code` is the engine's error code. */
      stopped: "It stopped with {code}.",
    },
  },

  /** Dash wallet → Platform (platform/fund.ts). */
  fund: {
    card: {
      unfinished: "{amount} was locked to add to Platform and is not applied yet.",
      stuck: {
        tooSmall: "{amount} was locked to add to Platform, but it's worth less than the Platform fee, so it can't be added.",
        unsupported: "{amount} was locked to add to Platform, and this version can't finish it.",
      },
      finish: "Finish",
      checkAgain: "Check again",
      busy: "Another add to Platform is running.",
    },
    form: {
      intro: "Move Dash from your wallet to your Platform addresses. It is locked first, then Dash Platform adds it to your Platform balance.",
      invalidAmount: "Enter an amount.",
      why: { amount: "Enter an amount first." },
      next: "Continue",
    },
    confirm: {
      quoting: "Working out the fee…",
      quoteFailed: "The fee could not be worked out.",
      /** Max from the Dash wallet: `total` is everything the lock spends, `fee` its network fee, `platformFee` the most
       * Platform takes and `receive` what the address gets at least. */
      maxAll: "Move {total} from your Dash wallet to your Platform address? That's everything Max can move. The network fee (about {fee}) and the Platform fee (at most {platformFee}) come out of it, so your Platform address gets at least {receive}.",
      rows: {
        from: "From",
        fromValue: "Your Dash wallet",
        to: "To",
        toValue: "Your Platform address",
        fee: "Network fee",
        total: "Total from your wallet",
        platformFee: "Platform fee, taken from the amount",
        receive: "You receive about",
      },
      back: "Back",
      go: "Confirm & move",
    },
    running: {
      title: "Working…",
      text: "You can close this: Activity shows it.",
    },
    done: {
      applied: { title: "Added to Platform", text: "About {amount} was added to your Platform balance." },
      /** `text`: the Add to Platform address result, which has no Check again button: it names Home's Unfinished transfers
       * card and its button. `row`: Home's row, beside its `card.checkAgain` button. Keep "Check again" and the card's
       * title the same as theirs. */
      checking: {
        title: "Checking",
        text: "This amount may already be on your Platform addresses. To confirm it, choose Check again on the Unfinished transfers card on Home. If its amount wasn't added yet, Check again tries to add it. If it still shows Checking, try again later.",
        row: "This amount may already be on your Platform addresses. Choose Check again to confirm it. If its amount wasn't added yet, Check again tries to add it. If it still shows Checking, try again later.",
      },
      /** `why` is the engine's error code. */
      notApplied: { title: "Locked, not applied", text: "Your Dash is locked but Dash Platform did not add it yet ({why}). Finish it from Unfinished transfers on Home: nothing is lost." },
    },
    approvalEnded: {
      pending: "Your {amount} is locked, but adding it to Platform stopped before it was applied. Choose Finish: it adds the same locked Dash, not more.",
      checking: "Checking that add stopped before Platform answered. Choose Check again: it checks the same lock and adds no more Dash.",
      unknown: "Adding to Platform stopped before it finished. If Unfinished transfers on Home shows an add waiting, choose Finish there: it adds the same locked Dash, not more. Otherwise, try again.",
      finish: "Finish",
      checkAgain: "Check again",
    },
    grantInvalid: {
      add: "The approval was not accepted, so nothing was locked. Try again.",
      resume: "The approval was not accepted. Your locked Dash is still waiting: choose Finish again.",
    },
    unseen: "Your add to Platform has an update.",
    show: "Show",
    close: "Close",
    back: "Back",
    error: {
      belowMinimum: "Too small to add: the smallest amount is {amount}.",
      tooSmall: "Too small to add.",
      insufficient: "Not enough Dash in your wallet: {needed} needed with the fee, {available} available.",
      insufficientShort: "Not enough Dash in your wallet.",
      coinsLocked: "Your Dash is reserved right now. Pause mixing or wait for pending payments to finish, then try again.",
      tooManyInputs: "That takes too many separate coins at once. Consolidate your coins first, then try again.",
      pending: "An earlier add to Platform is not finished. Finish it from Unfinished transfers on Home first.",
      featureOff: "Platform addresses are not active on this network yet.",
      broadcastUnknown: "The lock may have been sent. Check Activity before trying again.",
      willBeSent: "The payment is still being sent. Try again in a minute.",
      signerUnavailable: "Unlock the wallet fully and try again.",
      contextUnavailable: "Waiting for the network to sync before Platform can be used. Try again shortly.",
    },
  },

  /** Dash wallet ⇄ Shielded and Pay's sends from Shielded (shielded/flow.ts, ShieldedSheet.tsx). */
  shielded: {
    /** While Shielded's account is not established (shielded/syncing.ts). */
    sync: {
      syncing: "Shielded is still syncing. Try again when it finishes.",
      /** Instead of `syncing` when the vault's lock (`locked`, `mixingOnly`) or a watch-only wallet holds
       * the viewing key's first bind. */
      locked: "Shielded starts syncing when you unlock the wallet. Unlock it, then try again once the sync finishes.",
      mixingOnly: "The wallet is unlocked for mixing only, so Shielded can't sync. Unlock it fully, then try again once the sync finishes.",
      watchOnly: "Shielded isn't available in a watch-only wallet.",
      /** Receive's line while the first scan runs; `percent` is formatted. */
      progress: "Syncing Shielded… {percent}",
      scanning: "Scanning…",
      /** `when` is how long ago, as "5 min ago". */
      lastChecked: "Last checked {when}",
    },
    /** Where this version cannot send from Shielded (shielded/spends.ts). `source`: a "Pay from" row. */
    spends: {
      unavailable: "This version of DashPay Desktop can't send from your Shielded balance yet. Your Shielded balance stays in your wallet and keeps syncing, and sending from it comes in a later update.",
      source: "Not available in this version",
    },
    /** Where a move into Shielded would be, while this version cannot send from Shielded (shielded/spends.ts). */
    shieldInUnavailable: "This version of DashPay Desktop doesn't move funds into Shielded, because it can't send from Shielded yet. Both come in a later update.",
    /** Receive's Shielded tab, in place of the address, while this version cannot send from Shielded. */
    receiveUnavailable: "This version of DashPay Desktop doesn't show a Shielded address, because it can't send from Shielded yet. Payments to a Shielded address you gave out earlier still arrive, and they show in your Shielded balance.",
    card: {
      inactive: "Shielded is not active on this network yet.",
      finish: "Finish",
      checkAgain: "Check again",
      /** `refreshing`: the last move's change is not spendable until the Shielded balance refreshes. */
      why: { empty: "Nothing in Shielded to send yet.", busy: "Another Shielded move is running.", refreshing: "Waiting for the Shielded balance to refresh after your last move." },
      unfinished: "{amount} was locked to add to Shielded and is not applied yet.",
    },
    /** What payments that may still go through hold of the Shielded balance (not in it). `amount`
     * is the held total with its unit; `count` the payments holding it. */
    held: {
      one: "{amount} is held for a payment that may still go through. If the network shows it can no longer go through, the amount comes back to your Shielded balance. DashPay Desktop keeps checking while it's open.",
      other: "{amount} is held for {count} payments that may still go through. If the network shows one can no longer go through, its part comes back to your Shielded balance. DashPay Desktop keeps checking while it's open.",
    },
    titles: { add: "Add to Shielded", receive: "Receive in Shielded" },
    /** Transfer's route lines. */
    form: {
      add: "Move Dash from your wallet into Shielded. It is locked first, then Dash Platform adds it to your private balance.",
      out: "Move Shielded funds to your Dash wallet's next receive address.",
      toPlatform: "Move Shielded funds to your Platform address.",
    },
    confirm: {
      quoting: "Working out the fee…",
      quoteFailed: "The fee could not be worked out.",
      /** Max from the Dash wallet: `total` is everything the lock spends, `fee` its network fee, `poolFee` the Platform
       * pool fee and `receive` what Shielded gets. */
      maxAll: "Move {total} from your Dash wallet to Shielded? That's everything Max can move. The network fee (about {fee}) and the Platform pool fee (about {poolFee}) come out of it, so Shielded gets about {receive}.",
      fee: "Network fee",
      coreFee: "Core network fee",
      poolFee: "Platform pool fee, taken from the amount",
      poolFeeFixed: "The Platform pool fee is fixed at about {amount}, whatever you add.",
      total: "Total",
      totalFromWallet: "Total from your wallet",
      gain: "Added to Shielded",
      receive: "You receive about",
      to: "To",
      memo: "Memo",
      slow: "Making the private proof takes up to a minute. Keep DashPay Desktop open.",
      slowFirst: "The first Shielded payment after starting takes longer: the prover is still getting ready.",
      back: "Back",
      go: "Confirm",
    },
    running: {
      title: "Working…",
      prove: "Proving the transaction. This takes up to a minute; keep DashPay Desktop open. You can close this: Activity shows it.",
      lock: "Locking the Dash and waiting for the network. You can close this: Activity shows it.",
    },
    progress: {
      label: "Transfer steps",
      stage: {
        checkTransfer: "Checking the transfer",
        coreAssetLock: "Locking Dash and obtaining the Core proof",
        confirmCoreLock: "Confirming the Core asset lock",
        shieldedProof: "Building the Shielded proof",
        buildPlatformWithdrawal: "Building the withdrawal",
        platformSubmission: "Submitting to Dash Platform for confirmation",
        confirmPlatformWithdrawal: "Verifying the Platform withdrawal",
        creditPlatform: "Updating the Platform balance",
        refreshShielded: "Refreshing the Shielded balance",
      },
      state: {
        done: "Complete",
        current: "In progress",
        upcoming: "Upcoming",
        waiting: "Waiting for confirmation",
        failed: "Failed",
      },
      errorCode: "It stopped with {code}.",
      finishLock: "Your Dash is still locked. Finish this move from Unfinished transfers on Home.",
      balanceUnavailable: "The transfer was confirmed. Your updated Shielded balance is unavailable.",
      checkActivity: "Check Activity for the result of your transfer.",
    },
    done: {
      add: { title: "Added to Shielded", text: "Your Shielded balance on Home updates after sync." },
      backgroundAdd: "Confirmed by Dash Platform. About {amount} was added to Shielded while your final balance refreshes in the background.",
      backgroundOut: "Confirmed by Dash Platform. About {amount} is on its way to your Dash wallet while your Shielded balance refreshes in the background.",
      backgroundToPlatform: "Confirmed by Dash Platform. About {amount} was moved to your Platform address while your Shielded balance refreshes in the background.",
      backgroundRefresh: "Confirmed by Dash Platform. Your Shielded balance is refreshing in the background.",
      waiting: { title: "Locked, not applied yet", text: "Your Dash is locked and waiting for the network's confirmation. Finish it from Unfinished transfers on Home: nothing is lost." },
      /** `text`: the Shielded and CoinJoin move results, which have no Check again button: it names Home's Unfinished
       * transfers card and its button. `row`: Home's row, beside its `card.checkAgain` button. Keep "Check again" and the
       * card's title the same as theirs. */
      checking: {
        title: "Checking",
        text: "This amount may already be in your shielded balance. To confirm it, choose Check again on the Unfinished transfers card on Home. If its amount wasn't added yet, Check again tries to add it. If it still shows Checking, try again later.",
        row: "This amount may already be in your shielded balance. Choose Check again to confirm it. If its amount wasn't added yet, Check again tries to add it. If it still shows Checking, try again later.",
      },
      /** `why` is the engine's error code. */
      notApplied: { title: "Locked, not applied", text: "Your Dash is locked but Dash Platform did not add it yet ({why}). Finish it from Unfinished transfers on Home: nothing is lost." },
      send: { title: "Sent", text: "{amount} was sent privately." },
      /** Generic pending Shielded spend toast: neither renderer nor engine blocks a repeat spend while a recorded one is unresolved. */
      pendingToast: {
        sent: "Sent. Don't send it again: Activity shows it until it's confirmed.",
        sending: "Sending… Don't send it again: Activity shows it until it's confirmed.",
      },
      poolTooSmall: {
        title: "Shielded pool too small",
        text: "Shielded withdrawals open once the network's shielded pool has enough activity. This amount stays held until DashPay Desktop proves the move can no longer go through, then returns to your Shielded balance. Don't send it again until it's back in your Shielded balance.",
      },
      out: { title: "Moved", text: "About {amount} is on its way to your Dash wallet. It arrives when Dash Platform's withdrawal is mined." },
      toPlatform: { text: "Moved to your Platform address {addr}." },
    },
    unrecorded: {
      title: "An earlier payment may still go through",
      text: "A shielded payment from before the restart may still go through, and the wallet no longer has its record. If you go on, you may pay twice.",
      go: { send: "Send anyway", out: "Move anyway" },
      back: "Go back",
      refused: "A shielded payment from before the restart may still go through. Confirm to send anyway.",
    },
    fundingUnknown: "The payment may have been sent. Open Tools ▸ Repair to settle it; you can move Dash into Shielded again once it has.",
    close: "Close",
    show: "Show",
    unseen: "Your Shielded move has an update.",
    /** Pay's send from Shielded waits until the last Transfer move's result is seen. */
    unseenSend: "Your last Shielded move has an update. Open it before you send from Shielded again.",
    receive: {
      text: "Money sent to this address stays private. Anyone with a Shielded balance can pay it.",
      copy: "Copy address",
      loading: "Getting your Shielded address…",
      /** Under the address while Shielded's first scan runs. */
      early: "You can receive now. Your Shielded balance shows when the sync finishes.",
      locked: "Unlock the wallet to show your Shielded address.",
      mixingOnly: "The wallet is unlocked for mixing only. Unlock it fully to show your Shielded address.",
      unlock: "Unlock",
      watchOnly: "Shielded isn't available in a watch-only wallet.",
      qr: "QR code of {address}",
      copyAddress: "Copy Shielded address",
    },
    /** Home's notice while the Shielded store stays closed (`shielded.store_closed`), by the engine's
     * reason (MG). Report a problem is `settings.about.links.issues`, with its hint. */
    closed: {
      title: "Shielded couldn't open",
      inUse: "Another program, possibly another copy of DashPay Desktop, is using your Shielded data, so DashPay Desktop didn't open Shielded. The rest of your wallet works as usual. Close any other copy of DashPay Desktop, then restart.",
      failed: "DashPay Desktop couldn't move your Shielded data to this version, so it didn't open Shielded. The rest of your wallet works as usual. Restart to try again. If Shielded still doesn't open, choose Report a problem, and keep your wallet data as it is: support may need it.",
      damaged: "DashPay Desktop couldn't read your Shielded data from before the upgrade, so it didn't open Shielded and changed nothing in that data. The rest of your wallet works as usual. Choose Report a problem, and keep your wallet data as it is: support may need it.",
      noUpgradeCopy: "DashPay Desktop has no backup of your Shielded data from before the upgrade, so it won't move that data and didn't open Shielded. The rest of your wallet works as usual. Choose Report a problem, and keep your wallet data as it is: support may need it.",
      restart: "Restart",
    },
    error: {
      poolTooSmall: "Shielded withdrawals open once the network's shielded pool has enough activity. Try again later.",
      spendRefused: "The Shielded payment was refused.",
      invalidAddress: "Enter a Shielded address of this network.",
      insufficient: "Not enough in Shielded: {needed} needed with the fee, {available} available.",
      insufficientShort: "Not enough in Shielded.",
      fundingInsufficient: "Not enough Dash in your wallet: {needed} needed with the fee, {available} available.",
      fundingInsufficientShort: "Not enough Dash in your wallet.",
      largerAmount: "Enter a larger amount.",
      belowMinimumAdd: "Too small to add: the smallest amount is {amount}.",
      belowMinimum: "Too small: the smallest amount is {amount}.",
      coinsLocked: "Your Dash is reserved right now (for example by CoinJoin). Try again shortly.",
      tooManyInputs: "That takes too many separate amounts at once. Consolidate your coins first, then try again.",
      tooManyNotes: "That takes too many separate Shielded amounts for one move. Up to {amount} fits in one move: move that first, then the rest.",
      tooManyNotesShort: "That takes too many separate Shielded amounts for one move. Try a smaller amount.",
      pending: "An earlier add to Shielded is not finished. Finish it from Unfinished transfers on Home first.",
      contextUnavailable: "Waiting for the network to sync before Shielded can be used. Try again shortly.",
      trustMismatch: "Your Shielded account could not be verified against the network. Nothing was moved.",
      featureOff: "Shielded is turned off.",
      toPlatformUnknown: "This move may still go through. Until DashPay Desktop knows, these Shielded funds stay held. Don't move them again until Activity shows this move as done or failed.",
    },
  },
} as const satisfies Tree;
