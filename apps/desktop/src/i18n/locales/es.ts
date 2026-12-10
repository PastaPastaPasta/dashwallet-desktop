import type { Message } from "../core";

export const es: Record<string, Message> = {
  "common.cancel": "Cancelar", "common.save": "Guardar", "common.listSeparator": ", ",
  "routes.home": "Inicio", "routes.pay": "Enviar", "routes.receive": "Recibir", "routes.contacts": "Contactos", "routes.activity": "Actividad", "routes.settings": "Ajustes", "routes.tools": "Herramientas",
  "settings.tabs.general": "General", "settings.tabs.security": "Seguridad", "settings.tabs.wallets": "Billeteras", "settings.general.display": "Pantalla", "settings.general.appearance": "Apariencia", "settings.general.language": "Idioma", "settings.general.languageSystem": "Predeterminado del sistema ({language})", "settings.general.languageHint": "El idioma de las pantallas propias de DashPay Desktop.",
  "shell.status.connecting": "Conectando…", "shell.status.upToDate": "Actualizado", "shell.status.offline": "Sin conexión", "shell.status.synced": "Sincronizado", "shell.toolbar.wallet": "Billetera", "shell.toolbar.lockWallet": "Bloquear billetera",
  "app.file.dialog": "No se pudo mostrar el diálogo de archivos.", "app.file.read": "No se pudo leer el archivo.", "app.file.write": "No se pudo guardar el archivo.",
  "onboarding.phrase.wordCount": "Las frases de recuperación tienen 12, 15, 18, 21 o 24 palabras.", "onboarding.phrase.unknownWords": { one: "La palabra {words} no está en la lista.", other: "Las palabras {words} no están en la lista." }, "onboarding.forgot.title": "Restablecer contraseña", "onboarding.unfinished.title": "Transferencias sin terminar",
  "pay.coins.fee": "Comisión de transacción", "pay.coins.recommended": "Recomendada", "pay.coins.custom": "Personalizada", "pay.coins.targetLabel": "Objetivo de tiempo de confirmación",
  "common.pendingAmount": "{amount} pendiente",
  "common.fundsConfirming": "{amount} aún se está confirmando. Inténtalo de nuevo en unos minutos.",
  "common.noSpendable": "No hay Dash disponible para gastar.",
  "dex.sell.maxBelowMinimum": "El importe mínimo del intercambio es {amount}.",
  "dex.sell.maxAboveMaximum": "El importe máximo del intercambio es {amount}.",
  "dex.sell.maxUnavailable": "No se pudo calcular el máximo. Inténtalo de nuevo.",
  "lock.mixingContinues": "Bloqueada, la mezcla continúa. La billetera se bloquea por completo cuando la mezcla termina o se detiene.",
  "settings.security.lockedMixingContinues": "Bloqueada automáticamente. La mezcla continúa.",
  "coinjoin.autoLock": "El bloqueo automático está activado ({after}): cuando bloquea la billetera, la mezcla continúa y todo lo demás necesita tu contraseña.",
};
