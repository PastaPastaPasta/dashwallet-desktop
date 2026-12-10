import type { Message } from "../core";

export const pt: Record<string, Message> = {
  "common.cancel": "Cancelar", "common.save": "Guardar", "common.listSeparator": ", ",
  "routes.home": "Início", "routes.pay": "Enviar", "routes.receive": "Receber", "routes.contacts": "Contactos", "routes.activity": "Atividade", "routes.settings": "Definições", "routes.tools": "Ferramentas",
  "settings.tabs.general": "Geral", "settings.tabs.security": "Segurança", "settings.tabs.wallets": "Carteiras", "settings.general.display": "Ecrã", "settings.general.appearance": "Aparência", "settings.general.language": "Idioma", "settings.general.languageSystem": "Predefinição do sistema ({language})", "settings.general.languageHint": "O idioma dos ecrãs do DashPay Desktop.",
  "shell.status.connecting": "A ligar…", "shell.status.upToDate": "Atualizado", "shell.status.offline": "Offline", "shell.status.synced": "Sincronizado", "shell.toolbar.wallet": "Carteira", "shell.toolbar.lockWallet": "Bloquear carteira",
  "app.file.dialog": "Não foi possível mostrar a caixa de diálogo de ficheiros.", "app.file.read": "Não foi possível ler o ficheiro.", "app.file.write": "Não foi possível guardar o ficheiro.",
  "onboarding.phrase.wordCount": "As frases de recuperação têm 12, 15, 18, 21 ou 24 palavras.", "onboarding.phrase.unknownWords": { one: "A palavra {words} não está na lista.", other: "As palavras {words} não estão na lista." }, "onboarding.forgot.title": "Repor palavra-passe", "onboarding.unfinished.title": "Transferências inacabadas",
  "pay.coins.fee": "Taxa de transação", "pay.coins.recommended": "Recomendada", "pay.coins.custom": "Personalizada", "pay.coins.targetLabel": "Objetivo de tempo de confirmação",
  "common.pendingAmount": "{amount} pendente",
  "common.fundsConfirming": "{amount} ainda está a ser confirmado. Tente novamente dentro de alguns minutos.",
  "common.noSpendable": "Não há Dash disponível para gastar.",
  "dex.sell.maxBelowMinimum": "O valor mínimo da troca é {amount}.",
  "dex.sell.maxAboveMaximum": "O valor máximo da troca é {amount}.",
  "dex.sell.maxUnavailable": "Não foi possível calcular o máximo. Tente novamente.",
  "lock.mixingContinues": "Bloqueada, a mistura continua. A carteira é bloqueada por completo quando a mistura termina ou para.",
  "settings.security.lockedMixingContinues": "Bloqueada automaticamente. A mistura continua.",
  "coinjoin.autoLock": "O bloqueio automático está ativado ({after}): quando ele bloqueia a carteira, a mistura continua e todo o resto precisa da sua senha.",
};
