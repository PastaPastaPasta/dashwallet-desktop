import type { Message } from "../core";

export const fr: Record<string, Message> = {
  "common.cancel": "Annuler", "common.save": "Enregistrer", "common.listSeparator": ", ",
  "routes.home": "Accueil", "routes.pay": "Envoyer", "routes.receive": "Recevoir", "routes.contacts": "Contacts", "routes.activity": "Activité", "routes.settings": "Réglages", "routes.tools": "Outils",
  "settings.tabs.general": "Général", "settings.tabs.security": "Sécurité", "settings.tabs.wallets": "Portefeuilles", "settings.general.display": "Affichage", "settings.general.appearance": "Apparence", "settings.general.language": "Langue", "settings.general.languageSystem": "Valeur par défaut du système ({language})", "settings.general.languageHint": "La langue des écrans de DashPay Desktop.",
  "shell.status.connecting": "Connexion…", "shell.status.upToDate": "À jour", "shell.status.offline": "Hors connexion", "shell.status.synced": "Synchronisé", "shell.toolbar.wallet": "Portefeuille", "shell.toolbar.lockWallet": "Verrouiller le portefeuille",
  "app.file.dialog": "La boîte de dialogue de fichiers n’a pas pu s’afficher.", "app.file.read": "Le fichier n’a pas pu être lu.", "app.file.write": "Le fichier n’a pas pu être enregistré.",
  "onboarding.phrase.wordCount": "Les phrases de récupération comportent 12, 15, 18, 21 ou 24 mots.", "onboarding.phrase.unknownWords": { one: "Le mot {words} n’est pas dans la liste.", other: "Les mots {words} ne sont pas dans la liste." }, "onboarding.forgot.title": "Réinitialiser le mot de passe", "onboarding.unfinished.title": "Transferts inachevés",
  "pay.coins.fee": "Frais de transaction", "pay.coins.recommended": "Recommandé", "pay.coins.custom": "Personnalisé", "pay.coins.targetLabel": "Objectif de délai de confirmation",
  "common.pendingAmount": "{amount} en attente",
  "common.fundsConfirming": "{amount} est en cours de confirmation. Réessayez dans quelques minutes.",
  "common.noSpendable": "Aucun Dash disponible à dépenser.",
  "dex.sell.maxBelowMinimum": "Le montant minimum de l’échange est de {amount}.",
  "dex.sell.maxAboveMaximum": "Le montant maximum de l’échange est de {amount}.",
  "dex.sell.maxUnavailable": "Impossible de calculer le maximum. Réessayez.",
  "lock.mixingContinues": "Verrouillé, le mélange continue. Le portefeuille se verrouille entièrement quand le mélange se termine ou s’arrête.",
  "settings.security.lockedMixingContinues": "Verrouillé automatiquement. Le mélange continue.",
  "coinjoin.autoLock": "Le verrouillage automatique est activé ({after}) : quand il verrouille le portefeuille, le mélange continue et tout le reste demande votre mot de passe.",
};
