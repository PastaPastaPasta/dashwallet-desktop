import type { Tree } from "../core";

export const pay = {
  notSelectable: {
    reserved: "Reserved by a payment in progress",
    locked: "Locked",
    immature: "Immature",
    notSpendable: "Not spendable",
  },
  mixedFee: "Mixed coins are spent whole, so the {fee} left over goes to fees.",
  mixedFeeUnknown: "Mixed coins are spent whole, so what's left over goes to fees.",
  address: {
    shielded: "This is a shielded address. This wallet cannot send to shielded addresses yet.",
    /** A Shielded address while the wallet can send from Shielded: From is the Shielded balance. */
    shieldedRoute: "This is a Shielded address. It is paid from your Shielded balance.",
    otherNetwork: "This address is not valid on this network.",
  },
  available: {
    any: "Available",
    mixed: "Available (fully mixed)",
    selected: "Available (selected coins)",
  },
  overNormal: {
    exceeds: "The amount exceeds the {spendable} a normal payment can spend.",
    mixed: "To spend fully mixed coins, choose Advanced ▸ Fully mixed funds only (CoinJoin).",
    mixingWithMixed: "Coins still being mixed can be spent that way once mixing finishes.",
    mixing: "Coins still mixing can't be sent yet. Once mixed, send them with Fully mixed funds only.",
    stalledWithMixed: "Denominations this wallet cannot mix use Selected coins there, which can link your coins.",
    stalledWithMixing: "Denominations this wallet cannot mix use Advanced ▸ Selected coins, which can link your coins.",
    stalled: "Denominations this wallet cannot mix stay apart; choose Advanced ▸ Selected coins to spend them, which can link your coins.",
  },
  /** The engine's send refusals, by code (dash-qt's send-dialog texts). */
  error: {
    noRecipients: "Enter an address and an amount.",
    invalidAddress: "The recipient address is not valid. Please recheck.",
    platformAddress: "This is a Dash Platform address. Send to it from Platform, not from this wallet.",
    duplicateAddress: "Duplicate address found: addresses should only be used once each.",
    invalidAmount: "The amount to pay must be larger than 0.",
    dustAmount: "The amount is too small to send: it is below the dust threshold.",
    tooSmallAfterFee: "The amount is too small to pay its share of the fee.",
    exceedsBalance: "The amount exceeds your balance.",
    withFeeExceedsBalance: "The total exceeds your balance when the transaction fee is included.",
    withFeeExceedsBalanceFee: "The total exceeds your balance when the {fee} transaction fee is included.",
    insufficientMixed: "Not enough fully mixed funds.",
    insufficientMixedAvailable: "Not enough fully mixed funds: {available} available.",
    outpointUnavailable: "A selected coin is no longer available. Choose the coins again.",
    absurdFee: "The fee is absurdly high.",
    absurdFeeAmount: "A fee of {fee} is considered an absurdly high fee.",
    txTooLarge: "The transaction is too large. Send a smaller amount, or choose fewer coins.",
    /** The payment would spend Dash at the end of too long a chain of unconfirmed payments: the network refuses it. */
    tooLongChain: "This payment spends Dash from too many payments that are still confirming. Try again after the next block.",
    invalidChangeAddress: "The custom change address is not valid.",
    watchOnly: "This is a watch-only wallet: it cannot sign payments.",
    vaultLocked: "The wallet is locked. Unlock it to send.",
    grantInvalid: "The authorization expired. Send again.",
    changed: "The payment changed. Review it again.",
    preparedSpent: "Its coins were spent meanwhile. Review the payment again.",
    noPeers: "No connection to the Dash network. The payment was not sent.",
    rejected: "The network rejected the transaction. The payment was not sent.",
    rejectedReason: "The network rejected the transaction: {reason}. The payment was not sent.",
    broadcastUnknown: "The payment may have been sent: the network did not answer in time.",
    cancelled: "The payment was cancelled before anything was sent.",
    heldUntilRestart:
      "Not sent, but its coins stay reserved until you restart DashPay Desktop. Then abandon it in Activity to get them back.",
    recordUnreadable:
      "Quit DashPay Desktop and open it again.",
    contactLocked: "Another payment to this contact may have been sent. Try again once it's settled.",
    pendingIncoming: "Accept the contact request first, or use Accept and pay.",
    privateRequest: "They sent you a private contact request, which this version can't pay. You can ignore it in Contacts.",
    ineligible: "This contact cannot be paid now.",
    self: "This is you.",
    noIdentity: "Your DashPay account isn't available. Try again once DashPay has synced.",
    platformUnreachable: "Could not reach Dash Platform. Try again.",
    /** A contact payment whose contact's data the wallet could not check in time (H-09). */
    contactUnchecked: "This contact can't be checked yet. Try again in a few minutes.",
    /** A contact payment whose contact's data did not match what the Dash network proves (H-09). */
    contactMismatch: "This contact's payment details couldn't be confirmed, so nothing was sent. Try again later.",
    leaseRevoked: "The wallet locked during the payment.",
    unlockAndRetry: "Unlock the wallet and try again.",
    storage: "The payment could not be recorded in this wallet.",
    lockedBeforeSend: "The wallet locked before the payment was sent. Nothing was sent.",
    noRetryHere: "The payment may have been sent, and it can no longer be retried here.",
  },
  /** Notices on the Pay form: the payment waits on the wallet, nothing went wrong. */
  notice: {
    /** A contact payment refused while the contact's payment details aren't checked yet: after a
     * launch until the first DashPay pass, or while the check can't finish (H-09). Nothing is ever
     * sent to an unchecked contact. */
    contactsUpdating: "This contact is still being checked, so nothing was sent. Try again in a moment.",
    /** Runs the estimate again and reopens the review, where Send runs the check again. */
    tryAgain: "Try again",
  },
  incomplete: "Enter an address and an amount first.",
  /** The contact form has no address field: only the amount is missing. */
  incompleteContact: "Enter an amount first.",
  checking: "Checking the payment…",
  auth: {
    throttled: "Too many attempts.",
    wrongPassphrase: "The passphrase you entered was incorrect.",
    failedAttempts: { one: "{count} failed attempt.", other: "{count} failed attempts." },
  },
  form: {
    amount: "Amount ({unit})",
    availableLine: "{label}: {amount} {unit}",
    /** A phone's one line under the amount (W4); what is pending is behind `availableInfo`. */
    availableShort: "{amount} {unit} available",
    availableInfo: {
      open: "About your available balance",
      title: "Available to send",
      available: "You can send {amount}.",
      pending: "{amount} is still arriving. You can send it once it confirms.",
    },
    max: "Max",
    subtractFee: "Subtract fee from amount",
    offer: "With Subtract fee it would send {amount}.",
    turnOnSubtractFee: "Turn on Subtract fee",
    networkFee: "Network fee {amount}",
    /** A phone's fee too small to say in eight decimals, with no price to say it in money. */
    feeUnder: "under {amount} {unit}",
    /** A phone's fee, shortened, with no price to say it in money. */
    feeAbout: "about {amount} {unit}",
    /** `amount`: what leaves the wallet, the fee included, with its unit. */
    total: "Total {amount}",
    review: "Review",
    /** The disclosure holding the address payment's Label and Message, or a contact payment's note. */
    addNote: "Add note",
    /** The disclosure holding coin control and the unsigned transaction (PSBT). */
    advanced: "Advanced",
    chooseCoins: "Choose the coins to send with.",
    enterRate: "Enter a custom fee rate.",
    enterChangeAddress: "Enter the custom change address.",
  },
  /** The phone's one Options row, which opens the note, added recipients and Advanced in a sheet. */
  options: {
    title: "Options",
    hint: "Note, more recipients, fee and coins",
    feeFromAmount: "Fee from amount",
    note: "Note",
    recipients: { one: "{count} more recipient", other: "{count} more recipients" },
    advanced: "Advanced",
  },
  /** Added recipients (QT-052): one payment to several addresses. */
  more: {
    add: "Add recipient",
    /** `number`: its place in the payment, 2 for the first added one. */
    recipient: "Recipient {number}",
    remove: "Remove",
    clearAll: "Clear All",
    platform: "A Dash Platform address can't be added to a payment. Send to it on its own.",
    shielded: "A shielded address can't be one of several recipients. Send to it on its own.",
  },
  duplicate: {
    title: "Duplicate address",
    text: "You're paying the same address twice. Continue?",
    yes: "Yes",
  },
  recipient: {
    form: "Payment",
    /** Under a picked recipient on a phone: what kind of address it is. */
    kind: {
      core: "Dash address",
      shielded: "Shielded address",
      platform: "Platform address",
      external: "{chain} address",
    },
    /** Any address: a Dash one pays here, another coin's continues in Swap. */
    placeholder: "Username, any address",
    contacts: "Contacts",
    /** Opens Transfer: a move between the wallet's own balances. */
    myself: "Myself",
    /** The phone's suggestion rows, under the field on focus. */
    myselfLong: "Myself: move between my balances",
    addressBookRow: "Address book",
    suggestions: "Recipient suggestions",
    recent: "Recent contacts",
    network: "Dash usernames",
    clear: "Clear recipient",
    checking: "Checking recipient…",
    /** The suggestions' group of address-book entries whose label holds the typed name. */
    saved: "Saved addresses",
  },
  toAddress: {
    form: "Send to an address",
    linkUsername: "The link names the payee {username}. The name is not verified.",
    payTo: "Send to",
    placeholder: "Dash address",
    addressBook: "Address Book…",
    label: "Label",
    labelHint: "Saved to your address book with the address.",
    message: "Message",
    messageHint: "Kept with the transaction in this wallet; not sent to the payee.",
    reviewPsbt: "Review PSBT",
  },
  /** Pay ▸ To an address: a QR code from the camera, the screen or an image (IOS-043; the buttons are components.qrSources). */
  scan: {
    hint: "You can also paste or drop a QR code image into Send to.",
    /** A phone says under the empty field what it takes (W4): on Mainnet, another crypto's address too (the swap). */
    "hint@mobile": "Pay a username, a Dash address or another crypto address.",
    /** `hint` on a network without the swap. */
    hintDashOnly: "You can also paste or drop a QR code image into Send to.",
    "hintDashOnly@mobile": "Pay a username or a Dash address.",
    reading: "Reading the image…",
    capturing: "Select a region of the screen…",
    noPayment: "There is no Dash address or payment link in this QR code.",
  },
  psbt: {
    summary: "Unsigned transaction (PSBT)",
    watchOnly:
      "This wallet can't sign. Create an unsigned transaction and sign it in the wallet that holds the keys.",
    note: "Nothing is signed or sent. Copy or save the PSBT and sign it in another wallet.",
    create: "Create unsigned transaction (PSBT)",
  },
  coins: {
    payWith: "Send with",
    choice: {
      any: "Any available funds",
      mixed: "Fully mixed funds only (CoinJoin)",
      selected: "Selected coins",
    },
    minutes: { one: "{minutes} minute", other: "{minutes} minutes" },
    hours: { one: "{hours} hour", other: "{hours} hours" },
    /** The word after a block count, chosen by `count`. */
    target: { one: "{time} ({blocks} block)", other: "{time} ({blocks} blocks)" },
    rateMissing: "Enter a fee rate in DASH per kB.",
    rateMin: "The fee rate must be at least {rate} {unit}/kB (the minimum relay fee).",
    rateMax: "The fee rate must be at most {rate} {unit}/kB.",
    loading: "Loading coins",
    loadFailed: "Could not load the coins: {error}",
    none: "This wallet has no coins yet.",
    insufficient: "Insufficient funds! The selected coins do not cover the amount and the fee.",
    fee: "Transaction fee",
    recommended: "Recommended",
    targetLabel: "Confirmation time target",
    custom: "Custom",
    rate: "Fee rate ({unit}/kB)",
    customChange: "Custom change address",
    changeAddress: "Change address",
    changePlaceholder: "Dash address for the change",
    /** The coin list's own sheet, and the button that opens it. */
    choose: "Choose coins",
    done: "Done",
    paste: "Paste",
    /** The coins chosen, in a few words. */
    chosen: { one: "{count} coin · {amount}", other: "{count} coins · {amount}" },
    /** A phone's Advanced rows: the chosen coins, the fee and its value at a custom rate. */
    coinsRow: "Coins",
    feeRow: "Fee",
    feeCustom: "{rate} {unit}/kB",
    /** A phone's Change address row value without a custom address. */
    changeAutomatic: "Automatic",
  },
  confirm: {
    /** A phone's disclosure under the total: the fee's target, the coins used, the relay-fee note. */
    details: "Details",
    using: {
      any: "Any available funds",
      mixed: "Fully mixed funds only",
      selected: "Selected coins",
    },
    selectedCoins: { one: "{count} selected coin", other: "{count} selected coins" },
    needPassphrase: "Enter your passphrase to send this payment.",
    title: "Confirm payment",
    titleUnsigned: "Unsigned transaction",
    acceptQuestion: "Accept {name}'s contact request and send this payment?",
    unsignedQuestion:
      "Check the payment. Nothing is signed or sent: this creates a PSBT to sign in the wallet that holds the keys.",
    question: "Do you want to send this payment?",
    payTo: "Send to",
    contactRequest: "Contact request",
    acceptedWith: "Accepted with this payment",
    note: "Note",
    networkFee: "Network fee",
    feeRate: "Fee rate",
    feeRateValue: "{rate} {unit}/kB",
    feeTarget: "Confirmation target",
    feeCustom: "Custom rate",
    usingLabel: "Using",
    changeTo: "Change to",
    total: "Total",
    /** A phone's total, shortened as its balances are; the exact one is under Details. */
    about: "About {amount}",
    exactFee: "Network fee, exact",
    exactTotal: "Total, exact",
    subtractNote: "The fee is subtracted from the amount: the payee receives the amount above.",
    /** A payment to several recipients: one of them may pay the fee from its amount. */
    /** `amount`: what was taken from that recipient's entered amount. */
    subtractNoteMany: "{amount} of the fee is subtracted from {address}'s amount: each recipient receives the amount shown.",
    /** The row of each recipient in a payment to several. */
    recipients: { one: "{count} recipient", other: "{count} recipients" },
    changeNote: "The total includes the change: the custom change address may not belong to this wallet.",
    mixed: {
      coins: { one: "This payment spends {count} mixed coin.", other: "This payment spends {count} mixed coins." },
      manyCoins: "Spending 10 or more mixed coins at once weakens your privacy. Consider a smaller amount.",
      noChange: "The {amount} left over goes to the network fee.",
      largeLeftOver: "The {amount} left over goes to the network fee. Raise the amount to lose less.",
    },
    unmixed: "These coins aren't mixed, so this payment can be traced. To pay privately, choose Fully mixed funds only.",
    checkingPolicy: "Checking the payment settings",
    passphrase: "Passphrase",
    wait: "Too many attempts. Try again in {secs} s.",
    waitAfterError: "Try again in {secs} s.",
    walletUnknown: "This wallet could not be read, so it cannot send now.",
    walletUnknownUnsigned: "This wallet couldn't be read, so it can't send now. Create Unsigned still works.",
    createUnsigned: "Create Unsigned",
    waitMoment: "Wait a moment before trying again.",
    checkingNetwork: "Checking the network’s requirements…",
    sending: "Sending…",
    /** Send's label while a contact payment waits for the contact's data to be checked (H-09). */
    checkingContact: "Checking contact…",
    /** While Create Unsigned works: nothing is signed or sent. */
    creatingUnsigned: "Creating the unsigned transaction…",
    acceptAndPay: "Accept and pay",
    send: "Send",
  },
  /** A payment request (BIP70): a `dash:` link whose request the merchant serves and signs. */
  request: {
    title: "Payment request",
    /** `host`: where the request is fetched from. */
    loading: "Getting the payment request from {host}…",
    loadingNoHost: "Getting the payment request…",
    merchant: "Merchant",
    verified: "Verified",
    /** The certificate's name was checked; `host` is where the request came from. */
    verifiedNote: "Its identity was checked with the merchant’s certificate.",
    unverified: "Not verified",
    unverifiedNote: "Nobody confirms who sent this request. Send only if you trust {host}.",
    requestedFrom: "Requested from",
    memo: "Message",
    payTo: "Send to",
    /** `count`: how many outputs the request pays. */
    payToMany: "Send to ({count})",
    total: "Total",
    feeNote: "The network fee comes on top.",
    expires: "Expires",
    /** `time`: minutes and seconds, or hours and minutes, left. */
    expiresIn: "in {time}",
    expiredNow: "Expired",
    noExpiry: "Does not expire",
    review: "Review payment",
    paid: "You already paid this request.",
    paidTxid: "Transaction ID",
    expired: "This payment request has expired. Ask the merchant for a new one.",
    tryAgain: "Try again",
    payAddress: "Send to the address instead",
    fallbackNote: "Paying this address directly may not match your order. If you already paid this request, don't send again.",
    fallbackSent: "You already sent to this address. Check your history before you send again.",
    back: "Back to Send",
    watchOnly: "This watch-only wallet cannot sign payments.",
    /** The Send form, for a pasted or scanned payment request link. */
    offer: "This is a payment request from {host}.",
    offerNoHost: "This is a payment request.",
    open: "Open payment request",
    /** Why a payment request could not be opened, by `Bip70Failure`. */
    failure: {
      invalidLink: "This payment request link could not be read.",
      insecureUrl: "This payment request isn't secure (https), so it wasn't opened.",
      fetchFailed: "The payment request could not be loaded. Check your connection and try again.",
      tooLarge: "This payment request is too large, so it wasn't opened.",
      malformed: "The payment request could not be read.",
      unsupportedSignature: "The payment request is signed in a way DashPay Desktop does not support.",
      badSignature: "This payment request's signature isn't valid: it may have been changed. Don't send this payment.",
      untrustedCertificate: "The merchant can't be confirmed: their certificate isn't trusted.",
      certificateExpired: "The merchant can't be confirmed: their certificate has expired or isn't valid yet.",
      expired: "This payment request has expired. Ask the merchant for a new one.",
      /** `network`: the network the request names. */
      wrongNetwork: "This payment request is for another network ({network}).",
      unsupportedOutput: "The payment request asks you to send to an address this wallet cannot send to.",
      invalidAmount: "The payment request asks for an amount that is not valid.",
    },
    /** The merchant's answer, said with the sent payment. */
    ack: {
      acknowledged: "The merchant confirmed the payment.",
      /** `memo`: the merchant's own words. */
      acknowledgedMemo: "The merchant confirmed the payment: “{memo}”",
      notAcknowledged: "Sent, but the merchant may not have been told. Keep the transaction ID in case they ask.",
    },
    /** dw-app's `uri.payment_request_*` refusals. */
    error: {
      expired: "This payment request has expired. The payment was not sent.",
      paid: "This wallet has already sent a payment for this request. Nothing was sent again.",
      changed: "The payment request is no longer open. Open its link again.",
    },
  },
  result: {
    title: {
      sent: "Payment sent",
      unknown: "Payment status unknown",
      failed: "Payment not sent",
    },
    unknownText: "{text} Check Activity before you pay again.",
    networkFee: "Network fee",
    txid: "Transaction ID",
    copyTxid: "Copy transaction ID",
    show: "Show in Activity",
    /** The phone's sent state: who was paid, under the amount. */
    to: "To {name}",
    view: "View details",
    toMany: { one: "{count} recipient", other: "{count} recipients" },
    close: "Close",
    sending: "Sending…",
    retry: "Try again",
    back: "Back to payment",
    sendingTitle: "Sending payment",
    sendingText: "The payment is being sent. Its result shows here.",
  },
  contact: {
    watchOnly: "A watch-only wallet cannot pay contacts.",
    noOwner: {
      error: "Could not read DashPay's state",
      registering: "Your username is being registered",
      registeringText: "You can pay your contacts once Dash Platform confirms it.",
      watchOnly: "No DashPay contacts",
      join: "Join DashPay",
      waitingForSync: "You can join DashPay once the wallet has synced.",
      createUsername: "Create a username to add contacts and pay them by name.",
    },
    groups: {
      contacts: "My Contacts",
      requests: "Contact Requests",
    },
    noOneFound: "No one found",
    searchFailed: "Could not search",
    peopleFound: { one: "{count} person found on DashPay", other: "{count} people found on DashPay" },
    rowAcceptAndPay: "Accept and pay",
    rowBroken: "Payments cannot be sent right now",
    foundSend: "You can pay {name} once they accept your contact request.",
    foundRequested: "Contact request sent. You can pay {name} once they accept.",
    banner: {
      readFailed: "Could not read this contact: {error}",
      gone: "This user is no longer in your contacts.",
      notContacts: "You can pay this user once you are contacts.",
      enableThenAccept: "Enable DashPay first. Then you can accept and send.",
      paymentLock: "A payment to this contact may have been sent. Check it again before you pay again.",
      paymentLockPlatform: "A payment to this contact from your Platform balance may have been sent.",
      paymentLockShielded: "A payment to this contact from your Shielded balance may have been sent.",
      mixingOnly: "The wallet is unlocked for mixing only. Unlock it fully to pay.",
      request: "They sent you a contact request. Accept and pay accepts it and pays in one step.",
    },
    resolve: {
      sent: "The payment was sent. You can pay this contact again.",
      notSent: "The payment was not sent. You can pay this contact again.",
      unknown: "Still not known. Check again once the wallet has synced.",
    },
    accepted: "You and {name} are now contacts.",
    nothingPaid: "Nothing was paid.",
    starting: "Starting DashPay…",
    joinLine: "Join DashPay to pay people by their username.",
    join: "Join DashPay",
    retry: "Try again",
    toAddress: "Send to an address",
    toAddressInstead: "Send to an address instead",
    pickerError: "Could not read your contacts: {error}",
    loading: "Loading contacts…",
    noOneMessage: "No contact or DashPay username starts with “{text}”.",
    noMatch: "No contacts match",
    noMatchMessage: "Search by name or username.",
    clear: "Clear search",
    updatingTitle: "Your contacts are being updated",
    noContacts: "No contacts yet",
    keepTyping: "Keep typing to search DashPay usernames.",
    typeUsername: "Type a username above to find someone on DashPay.",
    search: "Search contacts or a username",
    updating: "Your contacts are being updated.",
    notOnDashPay: "Sending to someone who is not on DashPay?",
    frequent: "Frequent contacts",
    form: "Send to {name}",
    change: "Change",
    note: "Note",
    noteHint: "Kept with the transaction in this wallet; not sent to the contact.",
    reading: "Reading the contact…",
    openInContacts: "Open in Contacts",
    showTransaction: "Show transaction",
    checking: "Checking…",
    checkAgain: "Check again",
    unlock: "Unlock",
    pay: "Send to {name}",
    acceptAndPay: "Accept and pay",
    unverified: "Unverified",
    /** The "From" step (C-funding D-C5, P16): each form starts on a source that can pay, never remembered. */
    from: {
      title: "From",
      /** The form started on `source` (a row's label) because the Dash wallet is empty and it can pay. */
      chosenForYou: "Selected because {source} has funds that can pay this recipient.",
      core: "Dash wallet",
      shielded: "Shielded balance",
      platform: "Platform balance",
      mixedEmpty: "No fully mixed funds available to send.",
      /** Mixed holds coins, none of them free to send, and some CoinJoin coins (mixed or not) are held after a mixing session. */
      mixedHeld: "None of your mixed coins can be sent right now. Some are held after mixing: Return to wallet in Settings ▸ CoinJoin frees them.",
      /** Mixed holds coins, none of them free to send now, and none is held after a mixing session. */
      mixedBusy: "None of your mixed coins can be sent right now. They're confirming, locked, or in use.",
      /** What Mixed can send did not read. */
      mixedUnread: "Could not read what Mixed can send.",
      mixedAvailable: "{amount} available to send",
      notOffered: "Not available on this network yet.",
      empty: "No balance to send from.",
      acceptsToo: "Accept and pay can only use your Dash wallet balance.",
      /** `name` the payee, `amount` and `received` with their unit, `source` a row's label. */
      confirm: "Send {amount} to {name} from your {source}. They receive about {received}. Network fee {fee}.",
      /** `total` the amount and the network fee, with its unit. */
      total: "About {total} leaves your {source}: {amount} to {contact} and about {fee} in Platform fees.",
      sent: "The payment is on its way to {name}’s wallet.",
      unknown: "We couldn't confirm this payment. It may still go through. Don't pay again until it's settled.",
      notSent: "The payment was not sent. You can pay this contact again.",
      belowMinimum: "The smallest payment from here is {min}. Send a smaller amount from your Dash wallet.",
      movePending: "Another Platform transfer is still being confirmed. Try again when it is done.",
      shieldedPending: "An earlier Shielded payment is still being checked. Try again when it's settled.",
      /** `shieldedPending` while what holds the payment back is a hold: no "Try again". */
      shieldedHeld: "Part of your Shielded balance is held by an earlier payment that may still go through. You can send from Shielded once it settles.",
    },
  },
  /** As `transfer.status`, for a payment from the Platform addresses. */
  status: {
    settledUnknown: {
      title: "Settled with another payment or move",
      text: "Only one of this payment and another one from the same Platform addresses went through. Check whether the recipient was paid before paying again.",
    },
  },
  /** Pay ▸ From Shielded (PayFromShielded.tsx): to a Shielded address, or out to a Dash address. */
  shielded: {
    title: "Send from Shielded",
    /** Only for a Shielded address: a Dash address takes no memo. */
    memo: "Memo (optional)",
    memoHint: "Up to 36 bytes, visible to the recipient only.",
    memoTooLong: "The memo is too long.",
    oneRecipient: "Shielded sends to one recipient at a time. Remove the others to send from Shielded.",
  },
  platform: {
    title: "Send from Platform",
    intro: "This is a Dash Platform address. It is paid from your Platform balance.",
    from: "From your Platform balance: {balance}",
    empty: "Your Platform balance is empty.",
    max: "Everything on your Platform addresses. The fee comes out of the amount.",
    fee: "Platform fee usually about {fee}",
    feeFromAmount: "Platform fee usually about {fee}, from the amount",
    quoting: "Working out the fee…",
    enterAmount: "Enter an amount first.",
    rows: {
      from: "From",
      fromValue: "Your Platform balance",
      to: "To",
      amount: "Amount",
      amountEverything: "{amount}, everything",
      fee: "Platform fee",
      total: "Taken from Platform, about",
      feeSource: "Fee taken from",
      totalExact: "Taken from Platform",
      recipientGets: "Recipient gets, about",
    },
    feeValue: "usually about {fee}",
    feeSource: 'The fee is taken from the "Fee taken from" address. It\'s usually about {fee}, but can be up to what that address holds ({keeps} after this payment, plus anything sent to it later).',
    feeFromAmountNote: "The fee comes out of the amount, so the recipient gets a little less.",
    confirmText: "Dash Platform pays the address below. This cannot be undone.",
    go: "Confirm & send",
    running: { title: "Sending…", text: "Dash Platform confirms the payment. You can close this: Activity shows it." },
    done: {
      title: "Sent",
      confirmed: "Dash Platform confirmed the payment.",
      debit: "{amount} left your Platform balance, including the fee.",
      debitAbout: "About {amount} left your Platform balance, including the fee.",
      text: "{taken} left your Platform balance, the fee included. Activity shows the payment.",
      textAbout: "About {taken} left your Platform balance, the fee included. Activity shows the payment.",
    },
    pending: {
      title: "Waiting for Platform",
      text: "Not confirmed yet. Activity shows it when it is. Don't pay again until then.",
    },
    failed: {
      title: "Did not go through",
      text: "Not taken in time. It may still go through; Activity shows it if it does. Until then, only this same payment can be retried.",
    },
    replaced: { title: "Replaced by a retry", text: "This payment was replaced by a retry. Activity shows the retry." },
    settled: {
      went: { title: "Sent", text: "That payment went through. Activity shows it." },
      refused: { title: "Not sent", text: "Dash Platform refused this payment. Nothing was sent; you can send it again." },
    },
    noRetry: "This can't be retried from here. Check Activity, then send again if it didn't go through.",
    waiting: "A payment or move from Platform isn't confirmed yet. Send again once Activity shows it went through.",
    held: "An earlier payment from Platform may still go through. Wait for it, or retry that same payment.",
    heldMove: "A move to your Dash wallet may still go through. Wait for it, or move again from Transfer.",
    heldOther: "An earlier payment or move from Platform may still go through. Wait for it to finish.",
    expired: "This payment's details expired. Review it again.",
    quoteChanged: "Balances changed since you reviewed this payment; review it again.",
    reviewAgain: "Review again",
    retry: "Retry this payment",
    retrying: "Working out the fee…",
    back: "Back",
    close: "Close",
    view: "View in Activity",
    went: "That payment went through.",
    retryNote: "This retries your earlier payment. If that one went through, nothing more is sent.",
    earlier: "An earlier payment of {amount} to {to} may still go through.",
    retryThat: "Retry that payment",
    gone: "That payment can no longer go through. Check the amount and send again.",
    recipient: {
      core: "This is a Dash address. Send to it from your Dash wallet.",
      shielded: "This is a shielded address. You can't send to it from Platform yet.",
      network: "This Platform address is for another network.",
      own: "This is one of your own Platform addresses.",
      invalid: "This is not a valid Platform address. Please recheck.",
    },
    outOfRangeMin:
      "The amount, and what it takes from each Platform address, must be at least {min}. Try another amount, or Max.",
    outOfRange: "Dash Platform does not take a payment of this amount.",
    trustMismatch: "Your Platform addresses couldn't be verified. Nothing was sent.",
  },
  /** Non-Dash cryptocurrency address detected on the Pay screen, handing off to Dash DEX. */
  external: {
    detected: "{chain} ({symbol}) address detected",
    subtitle: "Enter the amount. The swap converts it and delivers {symbol} to this address.",
    networkAsset: "Network & asset",
    denomination: "Amount denomination",
    available: "{label}: {amount}",
    uriAmountHint: "Payment request asks for {amount} {symbol}.",
    continueInDex: "Continue in Dash DEX",
    mainnetOnly: "Cross-chain swaps via Dash DEX are available on Mainnet only.",
    enterAmount: "Enter the {unit} amount to swap first.",
    loadingPrice: "Loading {unit} price…",
    priceUnavailable: "{unit} price is unavailable.",
    hiddenDiscreet: "Hidden while discreet mode is on.",
    invalidAssetAmount: "Enter a valid {symbol} amount.",
    amountTooSmall: "Amount is too small to swap.",
    exceedsBalance: "Amount exceeds your spendable balance.",
    watchOnly: "This watch-only wallet cannot sign Dash DEX swaps.",
  },
  /** Every source to every kind of address (sendMatrix.ts, SendRoute.tsx). */
  route: {
    /** Shielded or Platform balance paying a Dash address: the large warning above Review. */
    warning: {
      title: "Many merchants and exchanges won't recognize this payment",
      text: "Shops and exchanges often can't match a payment sent straight from your {source}. To be safe, move the funds to your Dash wallet first and send from there.",
      route: "Move to my Dash wallet, then send",
      direct: "Send directly anyway",
      directOff: "Your Platform balance can't send to a Dash address directly, so the move to your Dash wallet comes first.",
    },
    /** A source that pays this kind of address only through the address's own balance. */
    moveFirst: {
      toShielded: "{source} can't send to a Shielded address directly. Move funds to your Shielded balance, then send from there.",
      toPlatform: "{source} can't send to a Platform address directly. Move funds to your Platform balance, then send from there.",
      mixedToPlatform: "Mixed funds can't go to Platform directly. Move them to Shielded first, then to Platform.",
      actionShielded: "Move to Shielded",
      actionPlatform: "Move to Platform",
    },
    /** The route pays one recipient; the form holds more. */
    oneRecipient: "Two-step sends go to one recipient. Remove the others to send from your {source}.",
    confirm: {
      title: "Send in two steps",
      to: "To",
      amount: "Amount",
      from: "From",
      step1Title: "1. Move to your Dash wallet",
      step1Text: "{total} leaves your {source}, including a fee of about {fee}. About {arrives} arrives at a new address in your Dash wallet.",
      step2Title: "2. Send from your Dash wallet",
      step2Text: "Then the recipient gets exactly {amount}. Your Dash wallet pays the network fee of about {fee}.",
      leftOver: "About {amount} left over stays in your Dash wallet.",
      finishNote: "When the funds arrive, Finish sends them. You can cancel before then and keep the funds in your Dash wallet.",
      /** Step 2 runs on its own (an encrypted wallet that doesn't ask for the passphrase for every payment, and whose spending limit covers step 2). */
      finishNoteAuto: "When the funds arrive, they're sent automatically (or when you next unlock). You can cancel before then and keep the funds in your Dash wallet.",
      /** Step 2 runs on its own (an unencrypted wallet: nothing to unlock; after a restart Finish sends it). */
      finishNoteAutoOpen: "When the funds arrive, they're sent automatically. You can cancel before then and keep the funds in your Dash wallet.",
      /** While the reads the note rests on load: Start waits. */
      finishNoteChecking: "Checking whether step 2 can run on its own…",
      /** A read the note rests on failed: step 2 waits for Finish. */
      finishNoteUnknown: "When the funds arrive, Finish sends them. You can cancel before then and keep the funds in your Dash wallet.",
      back: "Back",
      go: "Start step 1",
      starting: "Moving…",
    },
    card: {
      title: "Two-step payments",
      to: "{amount} from your {source}",
      moving: "Step 1: moving the funds to your Dash wallet. This can take a few minutes.",
      /** Moving, step 2 armed to run on its own. */
      movingAuto: "Moving the funds to your Dash wallet. They're sent when they arrive.",
      ready: "The funds are in your Dash wallet. Finish to send them to the recipient.",
      /** Ready, step 2 armed, encrypted wallet: it waits for the next unlock (a fresh signing window). */
      readyAuto: "The funds are in your Dash wallet. They're sent when you next unlock, or Finish to send now.",
      /** Ready, step 2 armed, unencrypted wallet: it waits only for the network. */
      readyAutoOpen: "The funds are in your Dash wallet and are sent shortly, or Finish to send now.",
      /** The automatic step 2 was refused: Finish is offered; `reason` is Finish's own words. */
      autoRefused: "Couldn't send automatically. {reason}",
      /** Ready, but less is spendable at the route's address than step 2 pays: step 2 draws on other coins, if there are any. */
      readyShort: "Less arrived than this payment needs. Finish can still pay {amount} if your Dash wallet covers the rest.",
      sent: "Sent. The recipient was paid from your Dash wallet.",
      notMoved: "Step 1 didn't go through. Nothing was sent.",
      /** Not moved, yet coins reached the route's address. */
      notMovedArrived: "Nothing was sent to the recipient. The moved funds are in your Dash wallet.",
      /** Not moved by the lack of a record at the source, which a read can miss. */
      notMovedUnknown: "Nothing was sent to the recipient. Your {source} shows no record of step 1, so nothing is known to have moved. Anything from it that does reach your Dash wallet stays there.",
      cancelledMoved: "Cancelled. Nothing was sent to the recipient. Moved funds go to your Dash wallet.",
      cancelledNotMoved: "Cancelled. Nothing was moved or sent.",
      /** Cancelled while step 1 may have gone out: the source couldn't be read yet. */
      cancelledUnknown: "Cancelled. Nothing was sent to the recipient. Any funds that moved go to your Dash wallet.",
      /** Cancelled, the source holding no record of step 1, which a read can miss. */
      cancelledNoRecord: "Cancelled. Nothing was sent to the recipient. Your {source} shows no record of step 1; anything from it that does reach your Dash wallet stays there.",
      finish: "Finish",
      finishing: "Sending…",
      cancel: "Cancel",
      dismiss: "Dismiss",
    },
    /** A two-step payment as one pending payment: its history row, its sheet, Home's line when in trouble. */
    pending: {
      title: "Payment",
      to: "To",
      chip: "Pending",
      notMoved: "Payment of {amount} didn't go through",
      refused: "Couldn't send {amount}",
      /** Step 2 refused after its send was bound to the payment: it may have gone out. */
      unknown: "Can't tell yet whether {amount} was sent",
      /** Ready a long while, and only the user's Finish sends it. */
      waiting: "Payment of {amount} is waiting for you",
      short: "Not enough arrived to send {amount}",
      late: "Payment of {amount} is taking longer than usual",
    },
    cancelAsk: {
      title: "Cancel this payment?",
      text: "The recipient won't be paid. Moved funds stay in your Dash wallet.",
      confirm: "Cancel payment",
    },
    refused: {
      open: "Another two-step payment is still open. Finish or cancel it first.",
      changed: "The fees changed. Check the amounts and start again.",
      cancelled: "This payment was cancelled.",
      retry: "This step can't run now. Try again in a moment.",
      /** Finish refused for want of funds in the Dash wallet. */
      short: "Your Dash wallet doesn't have enough to pay the recipient. Add funds and Finish again, or Cancel.",
      /** Finish refused for a reason with no words of its own. */
      failed: "Step 2 didn't go through. Finish to try again, or Cancel.",
      /** Step 2's grant needs the passphrase (the signing window closed). */
      passphrase: "Step 2 needs your passphrase. Finish to send it, or Cancel.",
    },
  },
} as const satisfies Tree;
