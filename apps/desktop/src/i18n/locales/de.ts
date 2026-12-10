import type { Message } from "../core";

export const de: Record<string, Message> = {
  "common.cancel": "Abbrechen", "common.save": "Speichern", "common.listSeparator": ", ",
  "routes.home": "Startseite", "routes.pay": "Senden", "routes.receive": "Empfangen", "routes.contacts": "Kontakte", "routes.activity": "Aktivität", "routes.settings": "Einstellungen", "routes.tools": "Werkzeuge",
  "settings.tabs.general": "Allgemein", "settings.tabs.security": "Sicherheit", "settings.tabs.wallets": "Wallets", "settings.general.display": "Anzeige", "settings.general.appearance": "Darstellung", "settings.general.language": "Sprache", "settings.general.languageSystem": "Systemstandard ({language})", "settings.general.languageHint": "Die Sprache der eigenen Bildschirme von DashPay Desktop.",
  "shell.status.connecting": "Verbindung wird hergestellt…", "shell.status.upToDate": "Aktuell", "shell.status.offline": "Offline", "shell.status.synced": "Synchronisiert", "shell.toolbar.wallet": "Wallet", "shell.toolbar.lockWallet": "Wallet sperren",
  "app.file.dialog": "Der Dateidialog konnte nicht angezeigt werden.", "app.file.read": "Die Datei konnte nicht gelesen werden.", "app.file.write": "Die Datei konnte nicht gespeichert werden.",
  "onboarding.phrase.wordCount": "Wiederherstellungsphrasen haben 12, 15, 18, 21 oder 24 Wörter.", "onboarding.phrase.unknownWords": { one: "Wort {words} ist nicht in der Wortliste.", other: "Wörter {words} sind nicht in der Wortliste." }, "onboarding.forgot.title": "Passwort zurücksetzen", "onboarding.unfinished.title": "Unfertige Übertragungen",
  "pay.coins.fee": "Transaktionsgebühr", "pay.coins.recommended": "Empfohlen", "pay.coins.custom": "Benutzerdefiniert", "pay.coins.targetLabel": "Bestätigungszeit-Ziel",
  "common.pendingAmount": "{amount} ausstehend",
  "common.fundsConfirming": "{amount} wird noch bestätigt. Versuche es in ein paar Minuten erneut.",
  "common.noSpendable": "Kein Dash zum Ausgeben verfügbar.",
  "dex.sell.maxBelowMinimum": "Der Mindestbetrag für den Tausch ist {amount}.",
  "dex.sell.maxAboveMaximum": "Der Höchstbetrag für den Tausch ist {amount}.",
  "dex.sell.maxUnavailable": "Der Höchstbetrag konnte nicht berechnet werden. Versuche es erneut.",
  "lock.mixingContinues": "Gesperrt, das Mischen läuft weiter. Die Wallet wird vollständig gesperrt, wenn das Mischen endet oder stoppt.",
  "settings.security.lockedMixingContinues": "Automatisch gesperrt. Das Mischen läuft weiter.",
  "coinjoin.autoLock": "Automatische Sperre ist an ({after}): Wenn sie die Wallet sperrt, läuft das Mischen weiter, und alles andere braucht dein Passwort.",
};
