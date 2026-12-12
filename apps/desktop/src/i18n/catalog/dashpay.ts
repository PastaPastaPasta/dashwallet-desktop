import type { Tree } from "../core";

export const dashpay = {
  /** The DashPay card on Home and the Join page, by state. `username` is "@" and the name. */
  card: {
    error: { title: "Could not read DashPay's state", message: "Your wallet works as usual.", action: "Try again" },
    looking: { title: "Looking for your DashPay account…" },
    notStarted: { title: "DashPay has not started", message: "It starts when the wallet connects to the Dash network." },
    unlockToLook: { title: "Unlock to find your DashPay account", message: "DashPay finds your account once the wallet is unlocked." },
    scanPassphrase: "Quick unlock opened your wallet. Enter your wallet passphrase to find your DashPay account.",
    enterPassphrase: "Enter passphrase",
    lookFailed: { title: "Couldn't find your DashPay account", message: "DashPay Desktop looks again the next time it starts." },
    unverified: { title: "Couldn't confirm your DashPay account", message: "Its keys could not be checked against this wallet's recovery phrase." },
    join: { title: "Get a DashPay username", message: "Pay friends by name instead of an address.", action: "Join DashPay" },
    joinWaiting: {
      note: "Available after sync finishes",
      /** `percent` is the sync's progress, with one decimal. */
      notePercent: "Available after sync finishes · {percent}%",
      openSync: "Available after sync finishes — Show sync progress",
      /** `percent` is the sync's progress, with one decimal. */
      openSyncPercent: "Available after sync finishes · {percent}% — Show sync progress",
    },
    watchOnly: { title: "DashPay needs this wallet's keys", message: "A watch-only wallet cannot join DashPay." },
    registering: { title: "Creating your username", message: "Your username is being created on the Dash network. It may take some time." },
    creating: "Creating – {username}",
    paused: "Registration paused",
    repair: {
      unknown: "The payment may have been sent",
      finish: "Funds locked — finishing",
      message: "Open Tools ▸ Repair to finish the transfer.",
      action: "Open Repair",
    },
    voting: {
      title: "Voting – {username}",
      deciding: "Masternode owners are deciding whether you get this username.",
      endsOn: "Results on {date}.",
      notify: "We will notify you when voting ends.",
      temporary: "Until then you are {username}.",
      action: "What is username voting?",
    },
    noUsername: { title: "Your identity is ready", message: "Register a username now or use the identity ID in My Profile to receive one from another wallet.", action: "Choose a username" },
    lowCredits: {
      title: "Your DashPay balance is low",
      message: "Top up your username's DashPay balance to keep editing your profile and adding contacts.",
    },
    emptyCredits: {
      title: "Your DashPay balance is fully depleted",
      message: "You can still pay, but top up your DashPay balance to change your profile or add contacts.",
    },
    buyCredits: "Top up",
    unlock: "Unlock",
    continue: "Continue",
    moveToCore: "Move to Dash wallet",
  },
  /** The instant username beside a contested request (iOS `CreateInstantUsernameSheet`). Quoted
   * names are bare labels. */
  instant: {
    title: "Create an instant username",
    /** `duration` is how long the vote runs ("2 weeks"). */
    offer: "Your username will be voted on for {duration}. Get a similar username you can use right away.",
    offerMore: "If the vote approves your username, you keep both.",
    create: "Create instant username",
    decline: "No, thanks",
    explainer: "“{username}” isn't yours until the vote ends. This one works right away and stays yours either way.",
    contested: "This username would also need a vote. Add a digit from 2 to 9, or use 20 characters or more.",
    same: "Your instant username must be different from the contested one",
    /** `username` is "@" and the name. */
    confirm: "You chose {username} as an instant username. It can't be changed once it's registered.",
    success: "Until then, friends can find you as “{instant}”. If you win “{requested}”, you keep both.",
    failure: "“{username}” couldn't be registered, so you have no username to use during the vote.",
    failureExtra: "The instant username “{username}” could not be registered.",
    retry: "Try again",
    weeks: { one: "{count} week", other: "{count} weeks" },
    /** A network without a known vote length: the existing voting copy's wording. */
    aboutTwoWeeks: "about two weeks",
  },
  /** The own vote's card and details. Quoted names are bare labels. */
  vote: {
    instantHint: "While “{requested}” is out for a vote, you can create an instant username to use now.",
    instantAction: "Create instant username",
    instantShort: "Your DashPay balance cannot cover an instant username.",
    topUp: "Top up",
    wonMain: "“{username}” is now your main username. Your instant username “{instant}” stays yours too.",
  },
  /** A registration's three steps. `step` is the step's number out of three ("1/3"); `text` is the step. */
  step: {
    shown: "({step}) {text}",
    progress: "Registration progress",
    checkingInvitation: "Checking the invitation",
    payment: "Processing payment",
    identity: "Creating your account",
    username: "Registering username",
  },
  /** What a running registration waits for. */
  wait: {
    payment: "Waiting for the network to confirm the payment.",
    network: "Waiting for the Dash network. It tries again on its own.",
    sync: "Waiting for the wallet to sync.",
    startup: "Waiting for DashPay to start.",
    unlock: "Unlock the wallet to continue.",
    authorize: "Waiting for your approval to continue.",
    paymentUnknown: "Checking whether the payment from your Platform balance went through.",
    paymentUnknownShielded: "Checking whether the payment from your Shielded balance went through.",
    /** Shown beside Continue, which checks again. */
    paymentUnknownShieldedIdle: "The payment from your Shielded balance hasn't been checked yet. Choose Continue to check it. Nothing is spent.",
    paymentHeld: "The payment from your Platform balance may still go through. Check back later before paying again.",
    /** Shown only beside both Continue and Move to Dash wallet, which it names. */
    paymentHeldActions: "DashPay Desktop can't tell yet whether the payment from your Platform balance went through. It may still go through. Choosing Continue tries the same payment again, so it can't pay twice. To free your Platform balance instead, choose Move to Dash wallet. Only one of the two can happen: if the move lands first, the registration isn't paid.",
  },
  /** Why a registration stopped. `needed` and `available` are amounts; `code` is the engine's. */
  failure: {
    fundingShort: "Not enough Dash to pay for the username.",
    fundingNeeded: "Not enough Dash to pay for the username: {needed} needed.",
    fundingNeededAvailable: "Not enough Dash to pay for the username: {needed} needed, {available} available.",
    coinsLocked: "The coins to pay with are held by another payment.",
    islockTimeout: "The network did not confirm the payment in time.",
    notSynced: "The wallet had not finished syncing.",
    grantExceeded: "The fee went above what you approved.",
    insufficientCredits: "The DashPay balance does not cover the username.",
    unavailable: "The Dash network did not answer.",
    /** A paid failure of a registration from the Platform balance (C-funding F10): the engine
     * reports no amount, so the line names none. */
    refundedPlatform:
      "The username couldn't be created. A fee and a penalty were taken from your Platform balance; the rest is untouched.",
    /** A paid failure of a registration from the Shielded balance (C-funding F12): Platform sent
     * the payment, less a penalty, to this wallet's Platform balance. */
    refundedShielded:
      "The username couldn't be registered. Part of the payment was kept as a penalty and the rest went to your Platform balance.",
    /** A registration from the Shielded balance whose coins read spent with no identity made
     * (C-funding F12): another device with the same recovery phrase may have spent them, so the
     * line claims no refund. */
    consumedShielded:
      "DashPay Desktop couldn't register the username. The Shielded funds chosen to pay for it have been spent, but no username was registered. Either this payment spent them, and Dash Platform kept a penalty and sent the rest to your Platform balance, or another device using this recovery phrase spent them. Check your Platform balance before you start a new registration.",
    /** A Shielded-funded run whose readiness no longer held when it was about to pay. */
    shieldedNotReady: "Your Shielded balance can't pay right now. Nothing was spent. Try again in a moment.",
    /** A Shielded payment that was refused before it was sent. */
    shieldedRefused: "The payment from your Shielded balance didn't go through, so nothing was spent. You can try again.",
    /** A run that stopped when its Platform plan changed (`registration.quote_changed` on the
     * row), whether or not its credits moved first; Confirm's start refusal has its own line. */
    quoteChanged:
      "The username wasn't paid for. If you moved Dash to your Dash wallet for it, it's there now, less the move's fee. Review the fee and confirm to try again.",
    stoppedWith: "It stopped with {code}.",
  },
  /** An invitation claim's refusals. */
  refusal: {
    hasIdentity: "This wallet already has a DashPay username. Use the invitation with another wallet.",
    claimed: { title: "This invitation has already been used", text: "Ask for a new one." },
    claimedSentence: "This invitation has already been used. Ask for a new one.",
    expired: { title: "This invitation is no longer saved", text: "Open the invitation link again." },
    expiredSentence: "This invitation is no longer saved. Open the invitation link again.",
    invalid: "This invitation link is not valid",
  },
  identityOnly: {
    advanced: "Advanced",
    create: "Create an identity without a username",
    hint: "Already own a username? Create an identity from this wallet’s recovery phrase, then transfer the username from your other wallet.",
    source: "Pay for your identity",
    privacy: "Your identity ID is public. Paying from your Dash wallet links the payment to your identity.",
    mix: "CoinJoin makes your wallet activity harder to trace. You can mix now and come back later. Paying from your Dash wallet links the payment to your identity.",
    confirm: "Confirm identity creation",
    message: "This creates a new identity without registering a username. Transferring a username later won’t move your old profile, contacts or balance.",
    cost: "Total payment",
    starts: "Your identity starts with about {amount}.",
    short: "You need at least {amount} to create this identity.",
    insufficient: "There isn’t enough available to create this identity.",
    existing: "This wallet already has a DashPay identity. Use its ID in My Profile to receive your username.",
    resting: "Your shielded funds will be ready around {time}. Paying from your Dash wallet instead links the payment to your identity.",
    shieldFirst: "Paying privately takes at least {need} in your Shielded balance. Allow a few hours for newly shielded funds to rest.",
    shieldedNotReady: "Your Shielded balance can’t pay for this identity right now. Nothing was spent. Try again later.",
    refunded: "Dash Platform couldn’t create the identity. It kept part of the payment as a penalty and sent the rest to your Platform balance.",
    consumed: "The identity wasn’t created. The selected Shielded funds were spent, either by this payment or by another device using this recovery phrase. If this payment spent them, Dash Platform kept a penalty and returned the rest to your Platform balance. Check that balance before starting again.",
    sync: "Wait for sync to finish before creating your identity.",
    creating: "Creating your identity",
    progress: "Dash Platform is registering your identity. This may take a few minutes.",
    authorize: "Confirm to finish creating your identity.",
    unlock: "Unlock this wallet to finish creating your identity.",
    ready: "Your identity is ready",
    receive: "In the wallet that owns your username, transfer it to this identity ID on the same network. Check the full ID before confirming. Transfers can’t be reversed.",
    check: "Check for transferred usernames",
    checking: "Checking usernames…",
    waiting: "No new username is showing yet. You can check again in My Profile.",
    failed: "Could not check for transferred usernames. Try again.",
    received: "Your username is now @{name}.",
    profile: "My Profile",
    done: "Done",
  },
  /** The Join page. `amount` is an amount with its unit. */
  join: {
    headline: "Pay friends by name",
    /** A phone's tab already titles the page "Join DashPay" and its pinned button says "Create username". */
    features: {
      usernames: { title: "Pay by username", },
      friends: { title: "Add friends and family", },
      profile: { title: "Add a photo and name", },
    },
    shortfall: "You need at least {amount} to create a username.",
    /** Neither the Dash wallet nor the Shielded balance can pay. Every placeholder is an amount
     * with its unit. */
    shortfallBoth: "You need at least {amount} to create a username. Your Dash wallet has {core}. Your Shielded balance has {shielded}.",
    /** As `shortfallBoth` in discreet mode, which shows the price but no balance. */
    shortfallBothDiscreet: "You need at least {amount} to create a username. Neither your Dash wallet nor your Shielded balance has enough.",
    create: "Create username",
    mixFirst: {
      title: "Mix Dash First",
      message: "Mixing first makes your username harder to link to your past payments.",
      continue: "Continue without mixing",
      start: "Start mixing",
    },
    watchOnly: "A watch-only wallet cannot join DashPay. Use a separate software wallet to join. Never enter your hardware wallet’s recovery words on this computer.",
    "watchOnly@mobile": "A watch-only wallet cannot join DashPay. Use a separate software wallet to join. Never enter your hardware wallet’s recovery words on this device.",
    joinedAs: "You have joined DashPay as {username}.",
    joined: "You have joined DashPay.",
    shieldedReadiness: {
      title: "Private funding readiness",
      ready: "Your Shielded funds are ready to pay.",
      waiting: "Your Shielded funds need a little longer before they can pay.",
      poolNotes: "{notes} / {required} Shielded notes",
      checks: {
        poolActive: { title: "Shielded pool", ready: "Available", notReady: "Unavailable on this network" },
        featureOn: { title: "Private registration", ready: "Supported", notReady: "Not supported on this network" },
        denomination: { title: "Registration amount", ready: "A matching amount is ready", notReady: "Waiting for a matching amount" },
        balance: { title: "Shielded balance", ready: "Enough funds", notReady: "Add more Shielded funds" },
        noUnsettledSpend: { title: "Pending spends", ready: "None pending", notReady: "Wait for the pending spend to finish" },
        synced: { title: "Shielded sync", ready: "Up to date", notReady: "Wait for Shielded to sync" },
        rested: { title: "Funds settled", ready: "Ready to spend", notReady: "Let the funds settle before registering" },
        poolSize: { title: "Privacy set", ready: "Enough notes", notReady: "Wait for more Shielded notes" },
      },
    },
    faqLink: "About DashPay",
  },
  votingInfo: {
    title: "What is username voting?",
    intro: "The Dash network has to vote to approve some usernames before they are created",
    items: {
      someCases: { title: "Voting is only required in some cases", text: "Any username that has a number 2–9 or 20 or more characters will be automatically approved" },
      blocked: { title: "Some usernames can be blocked", text: "If enough of the network determines that a username is inappropriate, they can block it" },
      second: {
        title: "A second username to use meanwhile",
        text: "While the network votes you can register an instant username too, and use it until the vote ends",
      },
      notified: { title: "You will be notified", text: "When the voting ends, DashPay Desktop tells you whether you got the username" },
      phrase: { title: "Keep your recovery phrase safe", text: "In case you lose your recovery phrase you will lose your right to your requested username" },
      masternodes: {
        title: "Masternode owners vote",
        text: "Masternodes vote to approve or block a requested username.",
      },
    },
  },
  faq: {
    title: "About DashPay",
    headline: "Pay people, not addresses",
    pitch: "DashPay replaces long cryptic addresses with usernames. Add friends as contacts, send money to a name, and keep every payment organized by person.",
    items: {
      what: {
        question: "What is DashPay?",
        answer:
          "DashPay is Dash's social payments experience, built on Dash Platform. You register a username, add other users as contacts, and pay them by name — no more copying addresses.",
      },
      cost: {
        question: "What is the fee?",
        answer:
          "A one-time fee, shown before you pay. Part of it becomes your DashPay balance, which pays for contact requests and profile changes.",
      },
      privacy: {
        question: "How private is DashPay?",
        answer:
          "Payments are private: the addresses you exchange with a contact travel inside an encrypted payload only the two of you can read, and are never published — so your payments aren't trivially linkable to your username. They are still regular transparent-chain payments, though: sophisticated chain analysis might leak information. Contact requests themselves are currently not private: anyone can see that two identities are connected. Your username and profile are also public on Dash Platform.",
      },
      privateRequests: {
        question: "When will contact requests become private?",
        answer:
          "Private contact requests are in development. Today the request itself is public — anyone can see that two identities are connected, even though the payment details inside it are encrypted. Once private contact requests ship, you will have the choice of having your friendship be public or private.",
      },
      bitcoin: {
        question: "How does this compare to Bitcoin in terms of privacy?",
        answer:
          "On Bitcoin there is no name layer, so people share and reuse addresses out in the open — once an address is known, everything it ever received is linkable to its owner. With DashPay your username is public, but it never points at a payment address: addresses are exchanged privately per contact and rotate, so paying by name doesn't publish where your money goes. Both are transparent chains, so chain analysis still applies to the coins themselves.",
      },
      ethereum: {
        question: "How does this compare to Ethereum accounts in terms of privacy?",
        answer:
          "An Ethereum account is one reusable address: your entire balance and payment history sit publicly under it, and a name (like an ENS domain) typically points straight at that address for anyone to resolve. DashPay is the opposite shape — the name resolves to an identity, not a payment address, and actual payment addresses stay inside encrypted contact exchanges, fresh for each contact.",
      },
      nameServices: {
        question: "What about Unstoppable Domains and similar name services?",
        answer:
          "Name services like Unstoppable Domains map a human-readable name to a fixed public address on-chain. Anyone can resolve the name and see every payment ever made to it. A DashPay username never publicly resolves to a payment address — addresses are revealed only inside the encrypted exchange with each contact, so your name and your money stay unlinked to outside observers.",
      },
      lostPhrase: {
        question: "What if I lose my recovery phrase?",
        answer:
          "Your username belongs to the identity your recovery phrase creates. Restoring the wallet from the phrase brings the username, your contacts and your payments back. Without the phrase nobody, DashPay Desktop included, can recover them.",
      },
    },
  },
  /** The registration wizard. `username` is "@" and the name. */
  registration: {
    header: "Step {n} of 2",
    /** What a screen reader hears when the screen changes: its title, then its lines. */
    announced: "{title}. {lines}",
    name: {
      title: "Choose your Dash username",
      addTitle: "Add a Dash username",
      field: "Username",
      /** Beside an ⓘ that explains voting; shown only for a name that goes to a vote. */
      contested: "This username goes to a vote.",
      votingLink: "What is username voting?",
      instantTitle: "Create instant username",
      instantOnly: "An instant username needs a number 2–9 or 20 characters or more.",
      /** Shown while the wallet is still syncing: availability checks run, registration waits. */
      syncWait: "You can create a username once the wallet has synced.",
      next: "Continue",
      cancel: "Cancel",
    },
    /** The "Pay with" step before the name (C-funding F19): where the registration's payment
     * comes from. */
    payWith: {
      /** The Join page's secondary link to the step. */
      link: "Pay another way",
      title: "Pay with",
      core: "Dash",
      platform: "Platform",
      shielded: "Shielded",
      /** `amount` is the least the source must hold, with its unit. */
      short: "Not enough here. You need at least {amount}.",
      notOffered: "Not available on this network yet.",
      movePending: "Another Platform transfer is still being confirmed. Try again when it is done.",
      /** `time` is a clock time, HH:MM. */
      resting: "Your shielded funds arrived less than 3 hours ago. For your privacy, you can use them from {time}.",
      unsettled: "An earlier shielded payment is still being checked. Try again when it is settled.",
      /** `unsettled` while what holds the payment back is a hold: no "Try again". */
      held: "Part of your Shielded balance is held by an earlier payment that may still go through. You can pay from Shielded once it settles.",
      syncing: "Your shielded balance is still syncing.",
    },
    /** "Make your username private", the step before the name (C-funding F19; the iOS and Android
     * wallets' copy, "Dash balance" read as "Dash wallet", and the Shielded note says what it hides:
     * the link between the funds and the username, which itself is public). */
    privacy: {
      title: "Make your username private",
      titleNoShielded: "Pay for your username",
      shieldedNote: "Helps hide the link between your funds and your username",
      coreNote: "Funds will be traceable to your username",
      advanced: "Advanced",
      shieldFirst: "Shield your funds first",
      withoutPrivacy: "Continue without privacy",
      /** The card shown in place of the sources while the Shielded balance cannot pay. */
      tip: {
        restingTitle: "Funds are resting",
        /** `time` is a clock time, HH:MM. */
        resting: "Your Shielded funds are ready around {time}. Creating your username before then links it to where they came from.",
        poolTitle: "Privacy pool too small",
        /** `notes` and `required` are counts of notes. */
        pool: "Not enough people use Shielded yet for a private payment ({notes} of {required}). Try again later.",
        partlyTitle: "Not enough shielded funds",
        /** `have`, `need` and `more` are amounts with their unit. */
        partly: "Your Shielded balance has {have} of the {need} needed. Add {more} more, then wait a few hours.",
        nothingTitle: "Privacy tip",
        /** `need` is an amount with its unit. */
        nothing: "Paying privately takes at least {need} in Shielded. Move it there, then wait a few hours.",
        waitTitle: "Shielded balance",
      },
    },
    /** The name's checklist. */
    rule: {
      minLength: "At least 3 characters",
      maxLength: "At most 23 characters",
      allowedCharacters: "Letters, numbers and hyphens only",
      noEdgeHyphen: "Must start and end with a letter or number",
      noDoubleHyphen: "No two hyphens in a row",
    },
    /** The line under the checklist. */
    availability: {
      checking: "Checking…",
      available: "Username available",
      contestOpen: "Someone else asked for this username.",
      taken: "Username taken",
      alreadyOwned: "You already own this username",
      locked: "This username is blocked",
      invalid: "This username is not valid",
      unknown: "Could not check availability. You can still continue.",
    },
    confirm: {
      title: "Confirm your username",
      addTitle: "Confirm your new username",
      message: "{username} can't be changed once it's registered.",
      /** The phone's fee card (Dash wallet quotes): the username fee, the network fee and the total. */
      offer: {
        networkFee: "Network fee",
        total: "Total",
        /** `duration` as in `contested`; shown only for a contested name. */
        contested: "The network votes on this name for {duration}. If someone else gets it, the voting fee isn't returned.",
      },
      fee: "Username fee",
      /** `duration` is how long the vote runs, e.g. "2 weeks" or "1 hour 30 minutes". */
      contested:
        "The network votes on this username for {duration}. If it isn't approved, the payment isn't returned and you can choose another username.",
      /** `duration` as in `contested`. */
      contestedCredits:
        "The network votes on this username for {duration}. If it isn't approved, the voting fee isn't returned.",
      quoting: "Working out the fee…",
      quoteFailed: "Could not work out the fee.",
      shortfall: "You need at least {amount} to create this username.",
      /** `credits` is a number of credits. */
      fromCredits: "Paid from your DashPay balance: up to {amount}",
      /** Paid from the Platform balance (C-funding F9). `total`, `funding` and `fee` are amounts:
       * `funding` what the identity receives, exactly; `fee` the Platform fee, about; `total` both. */
      fromPlatform: "About {total} leaves your Platform balance, including a fee of about {fee}. Your DashPay balance starts at {funding}.",
      /** Paid from the Shielded balance (C-funding F20). Every placeholder is an amount with its
       * unit. */
      shielded: {
        leaves: "{denomination} leaves your Shielded balance.",
        fee: "Network fee: about {fee}.",
        starts: "The username and profile are paid from {start}. About {left} stays in your DashPay balance for contacts and profile changes.",
        /** `starts` when nothing is left after the username and profile. */
        startsNoneLeft: "The username and profile are paid from {start}.",
        change: "{change} returns to your Shielded balance after the next sync.",
        whole: "This uses your whole Shielded balance.",
      },
      accept: "I accept",
      syncWait: "Creating and paying for a username is available after sync finishes.",
      pay: "Confirm & pay",
      register: "Confirm",
      back: "Back",
    },
    progress: {
      title: "Creating your username",
      close: "You can leave this screen.",
      home: "Let me know when it's done",
      /** The same button on a phone that shows no notifications: Home shows the progress. */
      ok: "OK",
      readFailed: "Could not read the registration's progress. It goes on; Home shows it.",
      authorize: "Paused. Confirm to finish creating {username}.",
      unlock: "Unlock the wallet to finish creating {username}.",
      finish: "Finish transfers",
    },
    recovery:
      "Your funds are safe. DashPay Desktop finishes the registration once the payment confirms; if it doesn't, use Tools ▸ Repair.",
    failed: { title: "Registration failed", another: "Choose another username", startNew: "Start a new registration", reviewCost: "Review the fee" },
    stopped: { title: "Registration stopped" },
    done: {
      title: "Welcome to DashPay, {username}",
      next: "What's next",
      action: "Go to wallet",
      requestSent: "A contact request was sent to your inviter.",
      requestRefused: "The contact request to your inviter could not be sent. You can add them from Contacts.",
    },
    /** Completion of an extra username added to an existing identity. */
    extraDone: {
      title: "Added {username}",
      message: "{username} is now yours. Choose your main username in My Profile.",
      backToProfile: "Back to My Profile",
      backToIdentities: "Back to Identities",
    },
    /** The welcome's next steps. */
    welcome: {
      editProfile: { title: "Add a photo and name", },
      findFriends: { title: "Find friends", },
      share: { title: "Share my username", },
    },
    nameFailed: {
      title: "Your account is ready",
      /** `why` is a sentence. */
      message: "{username} could not be registered. {why}",
      another: "Choose another username",
      review: "Review username",
    },
    /** Why a name was refused for good. */
    nameFailure: {
      taken: "Username was taken by another user.",
      contestOpen: "Another user requested it, and the network is voting on it.",
      locked: "The network blocked this username.",
      invalid: "This username is not valid.",
      credits: "The DashPay balance did not cover it.",
    },
    voting: {
      title: "Voting for your username has begun",
      message: "Your username {username} has been requested on the Dash network.",
      action: "Done",
      info: "What is username voting?",
    },
    wedge: {
      title: "Start a new registration?",
      text: "An earlier registration's payment could not be confirmed, and it may still appear on the network. You can start a new registration now. The earlier payment may still confirm. If it does, its funds show up as a transfer this wallet can recover later with Tools ▸ Repair ▸ Finish transfers, as a separate identity, so you may have paid for two registrations. The earlier registration can't be discarded.",
      confirm: "Start a new registration",
      cancel: "Cancel",
    },
    /** Why a start, a resume or a name was refused. `wait` is a time ("5 minutes"). */
    startError: {
      coinsLocked: "The coins to pay with are held by another payment. Try again once it ends.",
      notSynced: "Wait until the wallet has finished syncing, then try again.",
      fundingUnknownLater: "This wallet can't yet tell when the earlier registration's payment was sent. Try again later.",
      fundingUnknownWait: "The earlier registration's payment was sent less than an hour ago. Try again in {wait}.",
      hasUsername: "This wallet already has a username.",
      inProgress: "This registration's payment must be finished first. Open Repair to finish it.",
      grantExceeded: "The fee went above what you approved. Try again.",
      insufficientCredits: "The DashPay balance does not cover this username.",
      taken: "Username taken. Choose another one.",
      locked: "This username is blocked. Choose another one.",
      invalid: "This username is not valid.",
      contestOpen: "The network is already voting on this username, and it can no longer be joined.",
      unreachable: "Could not reach the Dash network. Try again.",
      unlock: "Unlock the wallet and try again.",
      quoteChanged: "The fee changed. Review it and confirm again. Nothing was paid.",
    },
  },
  /** Finish transfers' report. Each value but `kind` and `kinds` is a count. */
  finished: {
    counts: "{resumed} resumed, {completed} completed, {stillPending} still pending.",
    countsUsed: "{resumed} resumed, {completed} completed, {stillPending} still pending, {alreadyUsed} already used.",
    /** `kind` is a kind of transfer ("Shielded"). */
    byKind: "{kind}: {completed} completed.",
    byKindPending: "{kind}: {completed} completed, {stillPending} still pending.",
    /** `kinds` lists the kinds of transfer ("Shielded and Platform"). */
    unread: "{kinds} transfers couldn't be checked; try again.",
    kind: { shielded: "Shielded", platformAddress: "Platform" },
  },
  /** Credits as My Profile and the top-up and withdraw sheets show them. `credits` is a number of credits. */
  credits: {
    only: "{amount}",
    /** What a balance buys: `requests` is `contactRequests` and `updates` is `profileUpdates`. */
    estimate: "≈ {requests} · {updates}",
    contactRequests: { one: "{count} contact request", other: "{count} contact requests" },
    profileUpdates: { one: "{count} profile update", other: "{count} profile updates" },
    /** `n` is masked (discreet mode) or "—" (the cost not known). */
    contactRequestsHidden: "{n} contact requests",
    profileUpdatesHidden: "{n} profile updates",
    pendingFirst: "Finish the pending top-up first.",
    title: "DashPay balance",
    tooltipLabel: "About DashPay balance",
    tooltip: "Your DashPay balance pays for your username, profile and contacts.",
    unknown: "DashPay balance unknown",
    unknownLine: "DashPay Desktop reads it from the network.",
    updating: "Updating…",
    low: {
      title: "Your DashPay balance is low",
      text: "Top up your username's DashPay balance to keep editing your profile and adding contacts.",
    },
    empty: {
      title: "Your DashPay balance is fully depleted",
      text: "You can still pay, but top up your DashPay balance to change your profile or add contacts.",
    },
    topUp: "Top up",
    toppingUp: "Topping up…",
    /** A top-up that ended while the sheet was hidden. */
    unseen: "Your top-up has an update.",
    showResult: "Show",
  },
  /** My Profile. `username` is a username with its "@" ("@alice"). */
  profile: {
    loading: "Loading your profile…",
    noProfile: "You have no DashPay profile yet",
    editProfile: "Edit Profile",
    share: "Share",
    /** My Profile's button to Connect an app; a phone draws a link glyph over the word. */
    connectApp: "Connect an app",
    "connectApp@mobile": "Connect",
    usernames: "Usernames",
    identity: "DashPay ID",
    copyIdentityId: "Copy DashPay ID",
    noUsername: "No username",
    /** The requested name while its vote runs and no other name is held. */
    contested: "{username} · Pending",
    updating: "Updating…",
    notLoaded: "Username not loaded",
    chooseName: "Choose a username",
    addUsername: "Add username",
    marketplace: "Username marketplace",
    primaryName: "Primary",
    setPrimary: "Set as primary",
    setPrimaryFor: "Set {username} as primary",
    primaryNotOwned: "You no longer own this username.",
    primaryFailed: "Could not change your primary username. Try again.",
    /** A top-up waiting to be added. `amount` is an amount with its unit. */
    pending: {
      title: "Top-up of {amount} pending",
      unproved: "Waiting for the network to confirm the payment.",
      proved: "Ready to add.",
      unknown: "The network says this payment was already used. Check your balance.",
      finish: "Finish",
      arrived: "Funds arrived",
    },
    stuck: {
      willBeSent: "The payment is being sent",
      text: "This top-up may not have gone through. Tools ▸ Repair settles it; then you can top up again.",
    },
    /** The own username request's card. */
    request: {
      instantLine: "Register a second username now and use it until the vote ends.",
      won: { title: "{username} is yours", text: "The network approved your username." },
      lost: "{username} went to another user",
      lostNoWinner: "Voting on {username} ended with no winner",
      locked: { title: "{username} was blocked", text: "The network voted to block this username." },
      readFailed: "Could not read the votes.",
      retry: "Try again",
      votingLink: "What is username voting?",
      votesFor: "Votes for you",
      others: "Other requests",
      /** `others` is how many other requests there are; `count` their votes. */
      othersValue: { one: "{others}, {count} vote", other: "{others}, {count} votes" },
      /** Their votes not known. */
      othersUnknown: "{others}, — votes",
      block: "Votes to block",
      abstain: "Abstained",
    },
    outcomes: {
      title: "Username voting results",
      won: "{username} — yours",
      lost: "{username} — went to another user",
      locked: "{username} — blocked",
    },
  },
  /** Edit Profile. */
  edit: {
    title: "Edit Profile",
    displayName: "Display Name",
    aboutMe: "About me",
    /** `count` is the characters typed and the limit, as one value ("12/25"). */
    count: "{count} characters",
    countOver: "{count} characters. At most {max} characters.",
    save: "Save Changes",
    saving: "Saving…",
    uploading: "Uploading your picture to the network",
    cancel: "Cancel",
    saved: "Your profile was saved.",
    empty: "A profile needs a display name, an about text or a picture.",
    picture: {
      change: "Change picture",
      chooseFile: "Choose photo",
      url: "Paste image link",
      gravatar: "Use Gravatar",
      remove: "Remove picture",
      undo: "Undo",
      isNew: "New picture",
      isRemoved: "Picture removed",
      drop: "Drop or paste a picture here",
      "drop@mobile": "A photo from this device, a link to a picture, or your Gravatar.",
      noUpload: "Upload isn't available yet. Use an image link or Gravatar.",
      off: "Profile pictures are off. Turn on “Load contact pictures” in Settings to choose a new picture.",
      openSettings: "Open Settings",
    },
    url: {
      title: "Image link",
      text: "Paste a link to a picture anyone can open on the internet.",
      field: "Image link",
      fetch: "Fetch Image",
      fetching: "Fetching Image",
    },
    gravatar: {
      title: "Gravatar",
      field: "Enter your Gravatar Email ID",
      placeholder: "sample@email.com",
      disclaimer:
        "Your email is only used to look up your Gravatar. It isn't stored.",
      fetch: "Fetch Gravatar",
      fetching: "Fetching your Gravatar",
    },
    crop: {
      title: "Move and zoom your photo to find the perfect fit",
      zoom: "Zoom",
      use: "Use Photo",
      preparing: "Preparing your picture…",
      frame: "Picture crop. Drag, or use the arrow keys to move it and + or − to zoom.",
      "frame@mobile": "Picture crop. Drag to move it.",
    },
    back: "Back",
    discard: {
      title: "Discard your changes?",
      text: "You made changes to your profile that are not saved.",
      keep: "Keep Editing",
      confirm: "Discard",
    },
    errors: {
      tooLarge: "This picture is too large. Choose one under 5 MB.",
      /** `max` is the largest side in pixels. */
      tooManyPixels: "This picture is too large. Choose one at most {max} pixels wide and high.",
      /** `max` is the field's limit in characters. */
      displayNameTooLong: "The display name can be at most {max} characters.",
      aboutTooLong: "About me can be at most {max} characters.",
      unsupported: "Use a PNG, JPEG or GIF picture.",
      unreadable: "This picture could not be read.",
      urlFailed: "Unable to fetch image. Please enter a valid image URL.",
      urlInvalid: "Enter the picture's https:// address.",
      gravatarFailed: "Unable to fetch your Gravatar. Please enter a valid Gravatar email ID.",
      emailInvalid: "Enter a valid email address.",
      uploadFailed: "Unable to upload your picture. Please try again.",
      uploadUnconfigured: "Uploading pictures is not available in this version.",
      candidateGone: "The picture you chose is no longer ready. Choose it again.",
      conflict: "Your profile changed on another device. Save to replace it with yours, or cancel to keep it.",
      conflictMatches: "Your profile was changed on another device since you opened it, and it now matches your changes.",
      unsupportedContract: "This version cannot edit profiles on the network's DashPay contract. Update DashPay Desktop.",
      credits: "Your DashPay balance is too low. Top it up and try again.",
      unavailable: "Could not reach Dash Platform. Try again.",
      unlock: "Unlock the wallet and try again.",
      context: "Still syncing. Try again shortly.",
      trust: "Couldn't verify your profile with the network. Nothing was changed.",
      grant: "The fee went above what you approved.",
      dialog: "The file dialog could not be shown.",
      fileRead: "The file could not be read.",
    },
  },
  /** The top-up sheet. `amount` and `min` are amounts with their unit. */
  topUp: {
    title: "Top up DashPay balance",
    shortfall: {
      confirm: "Add funds from your Dash wallet to continue.",
      running: "Dash Platform is confirming the payment.",
      receive: "Receive Dash",
      continue: "Continue",
      refresh: "Refresh quote",
      costUnavailable: "Could not read the top-up fee.",
      finish: "Finish top-up",
    },
    amount: {
      custom: "Other amount",
      field: "Amount",
      /** `unit` is the unit's name ("tDASH"). */
      fieldUnit: "Amount ({unit})",
      below: "The smallest top-up is {min}.",
      /** `available` is what the chosen source holds, with its unit. */
      over: "Not enough here: {available} available.",
      overHidden: "Not enough here.",
      invalid: "Enter an amount.",
      first: "Enter an amount first.",
      next: "Continue",
      cancel: "Cancel",
    },
    confirm: {
      message: "This amount is taken from your balance.",
      amount: "Amount",
      fee: "Top-up fee",
      total: "Total",
      /** `estimate` is what the credits buy. */
      adds: "Adds about {amount}: {estimate}",
      quoting: "Working out the fee…",
      back: "Back",
      pay: "Confirm & pay",
    },
    running: {
      title: "Adding to DashPay balance…",
      text: "This can take a minute. You can close this: My Profile shows the top-up.",
    },
    done: "Done",
    close: "Close",
    /** The outcomes. `balance` is the credit balance as shown. */
    outcome: {
      added: "Funds added",
      plus: "+{amount}.",
      balance: "Your balance is {balance}.",
      plusBalance: "+{amount}. Your balance is {balance}.",
      sent: { title: "Payment sent", text: "Your DashPay balance updates once the network confirms it." },
      notApplied: { title: "The funds were not added yet", text: "Your payment is safe. Finish the top-up from My Profile." },
      unknown: {
        title: "Check your DashPay balance",
        text: "This payment was already used. If your balance went up, choose 'Funds arrived' in My Profile; otherwise Finish tries again.",
      },
    },
    /** "Pay with" (C-routes D-C3): the sources a top-up is paid from. */
    payWith: {
      title: "Pay with",
      core: "Dash",
      platform: "Platform",
      shielded: "Shielded",
      nothing: "Your Platform addresses don't hold enough for a top-up and its fee.",
      max: "Max",
    },
    /** Why a "Pay with" source cannot pay, where it differs from the other sheets' reasons. */
    source: {
      shieldedEmpty: "Your Shielded balance is empty.",
      shieldedAbsent: "Shielded is not available.",
    },
    /** A two-step top-up from Shielded: unshield to Platform, then top up from Platform.
     * `amount` and `fee` are amounts with units; `identity` is the username or "your identity". */
    fromShielded: {
      confirm: "Move {amount} from Shielded and top up {identity}. The fee is about {fee}.",
      amount: "To Platform",
      fee: "Shielded pool fee",
      total: "Total from Shielded",
      running: {
        title: "Moving to Platform",
        text: "Moving funds from Shielded. This takes a moment.",
      },
      done: {
        title: "Funds on Platform",
        text: "Your Shielded funds arrived. Topping up now.",
      },
    },
    /** As `transfer.status`, for a top-up from the Platform addresses. */
    status: {
      settledUnknown: {
        title: "Settled with another payment or move",
        text: "This top-up may not have gone through. Check your DashPay balance before topping up again.",
      },
    },
    /** A top-up from the Platform addresses. `identity` is the username or "your identity"; `amount`,
     * `total` and `fee` are amounts; `address` is the address the fee is taken from. */
    fromPlatform: {
      you: "your DashPay balance",
      confirm: "Top up {identity} with {amount} from Platform? About {total} leaves it, including a fee of about {fee} from {address}.",
      fee: "Estimated Platform fee",
      pending: {
        title: "Top-up sent",
        text: "This top-up may still go through. Don't top up from Platform again until it's done.",
      },
      held: {
        text: "This top-up may still go through. To free your Platform balance, move this Dash to your Dash wallet; only one of the two can happen.",
        action: "Move to Dash wallet",
      },
      failed: { title: "The top-up did not go through", text: "Nothing left your Platform addresses." },
      error: {
        short: "Your Platform addresses don't hold enough for this top-up and its fee.",
        quoteChanged: "What you can pay from Platform changed. Review it again.",
        /** `min` is an amount. */
        below: "The smallest top-up from Platform is {min}.",
      },
    },
    /** Why a top-up was refused. `needed` and `available` are amounts; `code` is the engine's. */
    error: {
      short: "Not enough Dash.",
      needed: "Not enough Dash: {needed} needed.",
      neededAvailable: "Not enough Dash: {needed} needed, {available} available.",
      belowMin: "The smallest top-up is {min}.",
      below: "The amount is below the smallest top-up.",
      coinsLocked: "The coins to pay with are held by another payment.",
      maybeSent: "The payment may have been sent. Open Tools ▸ Repair to settle it; you can top up again once it has.",
      willBeSent: "The payment is still being sent. Try again in a minute.",
      context: "Still syncing. Try again shortly.",
      trust: "Couldn't verify with the network. Nothing was paid.",
      unavailable: "Dash Platform did not answer. Try again.",
      signer: "Unlock the wallet fully and try again.",
      grantExceeded: "The fee went above what you approved.",
      stoppedWith: "It stopped with {code}.",
    },
  },
  /** The withdraw sheet and My Profile's withdrawals. `amount` is an amount with its unit. */
  withdraw: {
    title: "Withdraw from DashPay balance",
    action: "Withdraw",
    form: {
      amount: "Amount",
      /** `unit` is the unit's name ("tDASH"). */
      amountUnit: "Amount ({unit})",
      max: "Max",
      to: "To",
      toHint: "Your own address.",
      invalidAmount: "Enter an amount.",
      first: "Enter an amount first.",
      noCosts: "Waiting for the network's prices. Try Max, or wait a moment.",
      invalidTo: "Enter a Dash address.",
      platformTo: "This is a Dash Platform address. Withdraw to a Dash address.",
      unconfirmed: "Your last withdrawal may still go through. If you withdraw again, at most one of the two goes through.",
      next: "Continue",
      cancel: "Cancel",
    },
    confirm: {
      message: "Dash Platform pays this from your DashPay balance to the address below.",
      quoting: "Working out the fee…",
      back: "Back",
      go: "Confirm & withdraw",
    },
    /** Followed by the document id. */
    document: "Withdrawal document:",
    running: {
      title: "Withdrawing…",
      text: "Dash Platform confirms the withdrawal. You can close this: My Profile shows it.",
    },
    done: {
      title: "Withdrawal queued",
      /** `to` is a Dash address. */
      text: "About {amount} is on its way to {to}.",
      timing: "Dash Platform pays out when the withdrawal is mined. The daily withdrawal limit can delay it by hours.",
      balance: "Your DashPay balance is {balance}.",
      landed: "Your DashPay balance updates shortly.",
    },
    recent: {
      title: "Withdrawals",
      row: "Withdrawal of {amount}",
      rowUnknown: "Withdrawal of an unknown amount",
      unconfirmed: "Withdrawal not on Dash Platform yet",
      /** Followed by the document id. */
      unconfirmedText: "It may have been sent, and shows here once Dash Platform takes it. Document:",
      status: {
        pending: "Pending",
        complete: "Sent",
        failed: "Failed: the Dash was not returned",
        unknown: "Status unknown",
      },
    },
    unseen: "Your withdrawal has an update.",
    show: "Show",
    close: "Close",
    /** Why a withdrawal was refused. `min`, `max`, `needed` and `available` are credit figures as shown. */
    error: {
      range: "Withdraw between {min} and {max}.",
      rangeUnknown: "Dash Platform does not take a withdrawal of this amount.",
      credits: "Not enough Dash: {needed} needed with the fee, {available} available.",
      creditsShort: "Not enough Dash.",
      keysMissing: "This wallet can't withdraw from this account.",
      address: "Enter a Dash address of this network.",
      maybeSent: "It may have been sent. Check your withdrawals in My Profile before trying again.",
      landed: "Your last withdrawal went through after all, so this one didn't. Withdraw again only if you want a second one.",
      context: "Still syncing. Try again shortly.",
      trust: "Couldn't verify with the network. Nothing was withdrawn.",
      unavailable: "Dash Platform did not answer. Try again.",
      signer: "Unlock the wallet fully and try again.",
      grantExceeded: "The fee went above what you approved.",
      stoppedWith: "It stopped with {code}.",
    },
  },
  /** An invitation's claim. `username` is "@" and the name; `who` is that, or an identity id. */
  claim: {
    title: { welcome: "You have been invited to DashPay", join: "DashPay invitation" },
    checking: "Checking the invitation…",
    checkFailed: "Could not check the invitation. Your wallet works as usual.",
    wrongNetwork: "This invitation is for another Dash network than {network}",
    assetLockNotFound: "The network does not know this invitation's funding yet. Try again later.",
    invited: {
      from: "Invited by",
      checked: "{username} is a DashPay username. Only accept links from people you know.",
      unnamed: "This invitation does not name who sent it.",
    },
    paid: "Paid by the invitation: nothing is paid from this wallet.",
    confirm: {
      recipient: "A contact request goes to {who}, so you can pay each other. It shares your extended public key, so {who} can see the payments between you.",
      recipientId: "Their DashPay ID",
      copyIdentityId: "Copy DashPay ID",
      request: "Send a contact request to {who}",
      claim: "Claim invitation",
    },
    contestedRefused: "An invitation can't pay for a username the network votes on. Use a number 2–9, or 20 or more characters.",
    notCovered: "This invitation does not cover this username.",
    paste: {
      open: "Have an invitation?",
      title: "Open an invitation",
      field: "Invitation link",
      refused: "This is not a DashPay invitation link.",
      cancel: "Cancel",
      ok: "Open invitation",
      qr: {
        scan: "Scan QR",
        description: "Scan the invitation's QR code with your camera, from your screen or from an image.",
        descriptionCameraImage: "Scan the invitation's QR code with your camera or from an image.",
        descriptionScreenImage: "Scan the invitation's QR code from your screen or from an image.",
        descriptionImage: "Scan the invitation's QR code from an image.",
        back: "Back",
        screenShortcut: "Take a screenshot, then paste the QR image here.",
        invalid: "The QR code does not contain a valid DashPay invitation.",
        unreadable: "The QR code could not be read. Try another image.",
      },
    },
    kept: "This claim may already be on the network, so it is not cancelled. Continue to finish it.",
    accept: "Accept invitation",
    notNow: "Not now",
    dismiss: "Dismiss invitation",
    retry: "Try again",
  },
  /** "Sign in to an app" (App Connect): the sheet a `dashpay://connect` request opens. `label` is
   * the app's own name for itself, never verified; `host` is where the app's return link goes. */
  connect: {
    title: "Sign in to an app",
    loading: "Checking this request with Platform…",
    app: {
      claim: "“{label}” (name given by the app, not verified)",
      unverified: "DashPay Desktop can't tell which app sent this. Approve only if you just started signing in on that app's own website.",
      id: "App ID",
      copyId: "Copy App ID",
      owner: "App owner",
      ownerLoading: "Loading…",
    },
    returnsTo: "Returns you to {host}",
    walletConnectOrigin: "Requested over WalletConnect by {host} — domain not verified",
    walletConnectOriginVerified: "Requested over WalletConnect by {host} — verified domain",
    signInAs: "Sign in as",
    asks: "The app asks for:",
    grant: {
      contract: "A key for the app's contract",
      docType: "A key for “{type}” documents",
      profile: "A key that can edit your DashPay profile",
      encryption: "An encryption key for the app",
      /** `count` is how many contracts the group has now. */
      group: "A key for the app's contracts ({count}). It also works for contracts the app adds later.",
      groupAdmins: "A key for the app's contracts ({count}). It also works for contracts the app or its admins add later.",
    },
    /** The group row's details: who controls the group and what is in it now. */
    group: {
      owner: "Owner",
      admins: "Admins",
      contracts: "Contracts",
      documentTypes: "Document types",
      tokens: "Tokens",
      none: "None",
    },
    /** Under a CRITICAL binding that can reach tokens: a group, or a contract with tokens or one an
     * update could add tokens to. Only CRITICAL keys can sign token transitions. */
    critical: "This key can do anything these contracts allow, including sending the app's tokens you hold. The funding limit doesn't cap tokens.",
    /** Under a CRITICAL binding that can't reach tokens: a read-only contract without tokens, or one document type. */
    criticalNoTokens: "This key has critical access: within what it covers, it can do anything your identity can.",
    /** Under a binding when document writes may spend tokens, but the token name or cap isn't known
     * (contract fetch/parse failed, external token, mutable whole-contract, or group). */
    tokenCost: "This key can also spend tokens you hold. The funding limit doesn't apply to tokens.",
    /** Under a binding whose document types declare fixed token costs. `charges` lists each token and
     * its maximum per-action amount, e.g. "50 Yappr Points". */
    tokenCostKnown: "This key can spend up to {charges} per action. The funding limit doesn't apply to tokens.",
    /** Under a non-read-only whole-contract binding whose document types declare token costs now, and
     * where a future contract update could add more. */
    tokenCostKnownMutable: "This key can spend up to {charges} per action, and the contract can add more. The funding limit doesn't apply to tokens.",
    cannot: "It can't spend Dash from this wallet or change your other keys. It can spend your DashPay balance up to the funding limit.",
    limit: "Funding limit (Dash)",
    limitHint: "The most this app can spend from your DashPay balance.",
    /** `max` is the most the wallet lets an approval set, in Dash. */
    limitInvalid: "Enter an amount of Dash more than 0 and at most {max}, like 0.5.",
    expiry: "Access ends",
    expiryPreset: {
      day1: "1 day",
      days7: "7 days",
      days30: "30 days",
      days90: "90 days",
      year1: "1 year",
      custom: "Custom",
    },
    expiryCustomLabel: "End date",
    expiryError: {
      invalid: "Enter a valid end date.",
      past: "Choose a date after today.",
      /** `max` is the latest allowed end date, formatted in the user's locale. */
      tooFar: "Access can last at most 1 year (on or before {max}).",
    },
    fee: "Fee: about {amount}.",
    approve: "Approve",
    deny: "Deny",
    close: "Close",
    step: {
      keys: "Adding keys…",
      confirm: "Waiting for Platform…",
      send: "Sending to the app…",
    },
    done: "You're signed in to “{label}”.",
    denied: "You declined. Nothing was added.",
    /** Declined after an approval of this request stopped before its response was sent. */
    deniedAfterApprove: "You declined. Keys from your earlier approval may already be with the app.",
    return: "Return to {host}",
    retrySend: "Retry sending",
    /** Under a quote that failed: quotes the same choice again. */
    retryQuote: "Try again",
    sendFailed: "The app may not have received the keys yet. Retry, or go back to the app and start again.",
    planChanged: "This request changed since you opened it. Check it again before you approve.",
    err: {
      network: "This request is for {requested}, but this wallet uses {current}.",
      unsupported: "This app uses a sign-in method this version of DashPay Desktop doesn't support.",
      invalid: "This sign-in request can't be read. Ask the app for a new one.",
      newer: "This link needs a newer version of DashPay Desktop.",
      /** A new request while every request kept is on screen or being approved. */
      busy: "Too many sign-ins in progress. Finish or close one, then start again from the app.",
      stale: "This sign-in request has expired. Ask the app for a new one.",
      /** An approval that added the keys after the app's WalletConnect request had expired. */
      expiredGranted: "The app's request expired, but it may still have access. Review or disconnect it in Settings ▸ Advanced ▸ Connected apps.",
      protocol: "This network doesn't support app sign-in yet.",
      noIdentity: "You need a DashPay username to sign in to apps. Create one in DashPay first.",
      hint: "This sign-in is for a DashPay account that isn't in this wallet.",
      owner: "DashPay Desktop refused this request: the app asked for keys covering contracts it doesn't own.",
      credits: "You need {amount} more in your DashPay balance. Top up, then try again.",
      answered: "You've already answered this request. Ask the app for a new one.",
      check: "Couldn't check this request with Platform. Try again.",
      platformRestored: "Finish checking the restored wallet data with Dash Platform before trying again. If you finish the restore without Dash Platform, reopen DashPay Desktop with Dash Platform on before trying again.",
      platformUnavailable: "Dash Platform isn't available right now. Try again.",
      failed: "Sign-in didn't finish: {detail}",
      returnFailed: "DashPay Desktop couldn't open {host}. Switch back to the app yourself.",
    },
    /** After `err.failed`, only where the wallet read the identity back: never after `notConfirmed`. */
    failed: {
      added: "The keys were added.",
    },
    /** `err.failed`'s `detail`, by where the approval stopped. */
    failure: {
      keyConflict: "a key for this app is already on your identity, with different limits.",
      notConfirmed: "The new keys weren't confirmed in time. If you try again, DashPay Desktop checks first.",
      noResponseKey: "your identity has no key that can sign the answer to the app.",
      nothingToSend: "Nothing to send back to the app. Start again from the app.",
      scopeChanged: "the app changed its contracts or keys on Dash Platform after your keys were added.",
      unverifiedKey: "In Settings ▸ Advanced ▸ Connected apps, review and disconnect this app’s older keys. Then start sign-in again from the app.",
      feeTooHigh: "the Dash Platform fee to disable these keys is higher than DashPay Desktop's limit.",
      disconnectConflict: "this identity changed on Dash Platform before the earlier disconnect finished.",
      pendingFeeTooHigh: "the Dash Platform fee to resend this disconnect is above DashPay Desktop's limit.",
      pendingWrite: "another change on this identity hasn't settled on Dash Platform yet.",
      unknown: "something went wrong on the way.",
    },
    /** Settings ▸ Advanced ▸ Connected apps and the Disconnect confirmation sheet. */
    connected: {
      title: "Connected apps",
      intro: "Signed in with {who}.",
      introSelf: "Signed in from this wallet.",
      refresh: "Refresh",
      checking: "Checking…",
      loading: "Checking connected apps on Dash Platform…",
      empty: "No connected apps.",
      loadError: "DashPay Desktop couldn't load connected apps from Dash Platform.",
      tryAgain: "Try again",
      returnsTo: "Returns to",
      keys: "Keys",
      keyId: "Key {id}",
      fundingLimit: "Funding limit",
      approved: "Approved",
      expiry: "Access ends",
      expiryPast: "Access ended {date}",
      disconnect: "Disconnect",
      disconnected: "Disconnected “{label}”.",
      disconnectedResponsePending: "Disconnected “{label}”. A key may already have reached the app.",
      disconnectedPartial: "{disabled} of {total} keys disabled. Disconnect again to finish.",
      disconnectKeysUnresolved: "Disconnect pending for “{label}”. DashPay Desktop couldn’t confirm all keys are disabled.",
      responsePending: "A sign-in response was still in flight, so a key may already have reached the app.",
      checkAttempt: "Check earlier attempt",
      checkAttemptBody: "DashPay Desktop can check the earlier attempt without sending an update or charging a fee.",
      legacyKeysLabel: "Confirm older app keys",
      legacyKeysBody: "Confirm each key belongs to this app before disabling it.",
      legacyKeyConfirm: "Key {id} belongs to this app",
      sheetTitle: "Disconnect this app?",
      sheetBody: "This app can no longer sign for {who}. Anything it already did stays as it is.",
      sheetBodySelf: "This app can no longer sign for you. Anything it already did stays as it is.",
      keysLabel: "Keys to disable",
      fee: "Fee: about {amount}.",
      priorChargeKnown: "An earlier disconnect attempt couldn't finish after another change to this identity, and up to {amount} were debited. Disconnecting again sends a new paid update.",
      priorChargePossible: "An earlier disconnect attempt couldn't finish after another change to this identity and may already have been charged a Dash Platform fee. Disconnecting again sends a new paid update.",
      lowCredits: "You need {amount} more in your DashPay balance to disable these keys. Top up, then try again.",
      busy: "Disabling keys on Dash Platform…",
      cancel: "Cancel",
      err: {
        notConfirmed: "The change wasn't confirmed, so the keys may already be disabled. Try again: DashPay Desktop checks first, so you don't pay twice.",
        unverifiedKey: "Couldn't tell which keys belong to this app, so nothing was changed. To get help, choose Report a problem in Settings ▸ About.",
        feeTooHigh: "The fee is higher than DashPay Desktop's limit, so nothing was changed. Try again later.",
        grantExceeded: "The Dash Platform fee changed while disconnecting, so review the updated fee and try again.",
        disconnectConflict: "This identity changed on Dash Platform before the earlier disconnect finished. Review the fee and disconnect again.",
        pendingFeeTooHigh: "The fee is higher than DashPay Desktop's limit, so it wasn't resent. The earlier attempt may still be in flight: refresh in a moment.",
        pendingWrite: "Another change hasn't finished yet. Wait for it, then try again.",
        generic: "DashPay Desktop couldn't disconnect this app. Try again.",
        genericUnsent: "DashPay Desktop couldn't disconnect this app. Try again. Nothing was changed.",
      },
    },
    /** "Connect an app" entry sheet: paste a `dashpay://connect` link or scan its QR code. */
    entry: {
      open: "Connect an app",
      title: "Connect an app",
      intro: "Paste the sign-in link from the app, or scan its QR code.",
      noReturnNote: "After approving, switch back to the app yourself.",
      field: "Sign-in link",
      placeholder: "dashpay://connect?…",
      paste: "Paste",
      scanLabel: "Or scan a QR code",
      reading: "Reading image…",
      capturing: "Choose the area on screen…",
      submit: "Continue",
      cancel: "Cancel",
      notConnectLink: "This isn't an app sign-in link. Paste a dashpay://connect link from the app.",
      noConnectQr: "No app sign-in link found in that QR code.",
      clipboardEmpty: "Your clipboard is empty. Copy the sign-in link from the app first.",
      clipboardFailed: "DashPay Desktop couldn't read the clipboard. Paste the link into the field instead.",
    },
  },
  /** OS notifications while the app runs (dashpay/alerts.ts); `username` is "@name". */
  alerts: {
    readyTitle: "Your username is ready",
    readyBody: "{username} is yours. Friends can now find you and pay you by name.",
    votingTitle: "Your username request is in",
    votingBody: "The network is now voting on {username}.",
    failedTitle: "Your username wasn't created",
    failedBody: "{username} couldn't be registered. Open DashPay to see why and try again.",
    requestTitle: "New contact request",
    requestBody: "{who} wants to add you as a contact.",
    requestBodySomeone: "Someone wants to add you as a contact.",
    requestsTitle: "New contact requests",
    requestsBody: { one: "{count} person wants to add you as a contact.", other: "{count} people want to add you as a contact." },
  },
  /** Phone-only labels for controls a phone adds around DashPay's screens. */
  mobile: {
    /** Shows the private-funding checks folded under the Join page's readiness summary. */
    readinessDetails: "What was checked",
  },
} as const satisfies Tree;
