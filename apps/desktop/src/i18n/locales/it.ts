import type { Message } from "../core";

export const it: Record<string, Message> = {
  "common.cancel": "Annulla", "common.save": "Salva", "common.listSeparator": ", ",
  "routes.home": "Home", "routes.pay": "Invia", "routes.receive": "Ricevi", "routes.contacts": "Contatti", "routes.activity": "Attività", "routes.settings": "Impostazioni", "routes.tools": "Strumenti",
  "settings.tabs.general": "Generali", "settings.tabs.security": "Sicurezza", "settings.tabs.wallets": "Portafogli", "settings.general.display": "Schermo", "settings.general.appearance": "Aspetto", "settings.general.language": "Lingua", "settings.general.languageSystem": "Predefinita del sistema ({language})", "settings.general.languageHint": "La lingua delle schermate di DashPay Desktop.",
  "shell.status.connecting": "Connessione…", "shell.status.upToDate": "Aggiornato", "shell.status.offline": "Offline", "shell.status.synced": "Sincronizzato", "shell.toolbar.wallet": "Portafoglio", "shell.toolbar.lockWallet": "Blocca portafoglio",
  "app.file.dialog": "Impossibile mostrare la finestra dei file.", "app.file.read": "Impossibile leggere il file.", "app.file.write": "Impossibile salvare il file.",
  "onboarding.phrase.wordCount": "Le frasi di recupero contengono 12, 15, 18, 21 o 24 parole.", "onboarding.phrase.unknownWords": { one: "La parola {words} non è nell’elenco.", other: "Le parole {words} non sono nell’elenco." }, "onboarding.forgot.title": "Reimposta passphrase", "onboarding.unfinished.title": "Trasferimenti incompleti",
  "pay.coins.fee": "Commissione di transazione", "pay.coins.recommended": "Consigliata", "pay.coins.custom": "Personalizzata", "pay.coins.targetLabel": "Obiettivo del tempo di conferma",
  "common.pendingAmount": "{amount} in sospeso",
  "common.fundsConfirming": "{amount} è ancora in attesa di conferma. Riprova tra qualche minuto.",
  "common.noSpendable": "Non ci sono Dash disponibili da spendere.",
  "dex.sell.maxBelowMinimum": "L’importo minimo dello scambio è {amount}.",
  "dex.sell.maxAboveMaximum": "L’importo massimo dello scambio è {amount}.",
  "dex.sell.maxUnavailable": "Impossibile calcolare il massimo. Riprova.",
  "lock.mixingContinues": "Bloccato, il mixing continua. Il wallet si blocca del tutto quando il mixing finisce o si ferma.",
  "settings.security.lockedMixingContinues": "Bloccato automaticamente. Il mixing continua.",
  "coinjoin.autoLock": "Il blocco automatico è attivo ({after}): quando blocca il wallet, il mixing continua e tutto il resto richiede la tua password.",
};
