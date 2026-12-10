import type { Message } from "../core";

export const tr: Record<string, Message> = {
  "common.cancel": "İptal", "common.save": "Kaydet", "common.listSeparator": ", ",
  "routes.home": "Ana sayfa", "routes.pay": "Gönder", "routes.receive": "Al", "routes.contacts": "Kişiler", "routes.activity": "Etkinlik", "routes.settings": "Ayarlar", "routes.tools": "Araçlar",
  "settings.tabs.general": "Genel", "settings.tabs.security": "Güvenlik", "settings.tabs.wallets": "Cüzdanlar", "settings.general.display": "Ekran", "settings.general.appearance": "Görünüm", "settings.general.language": "Dil", "settings.general.languageSystem": "Sistem varsayılanı ({language})", "settings.general.languageHint": "DashPay Desktop ekranlarının dili.",
  "shell.status.connecting": "Bağlanıyor…", "shell.status.upToDate": "Güncel", "shell.status.offline": "Çevrimdışı", "shell.status.synced": "Senkronize edildi", "shell.toolbar.wallet": "Cüzdan", "shell.toolbar.lockWallet": "Cüzdanı kilitle",
  "app.file.dialog": "Dosya iletişim kutusu gösterilemedi.", "app.file.read": "Dosya okunamadı.", "app.file.write": "Dosya kaydedilemedi.",
  "onboarding.phrase.wordCount": "Kurtarma ifadeleri 12, 15, 18, 21 veya 24 kelimeden oluşur.", "onboarding.phrase.unknownWords": { one: "{words} kelimesi kelime listesinde yok.", other: "{words} kelimeleri kelime listesinde yok." }, "onboarding.forgot.title": "Parolayı sıfırla", "onboarding.unfinished.title": "Tamamlanmamış aktarımlar",
  "pay.coins.fee": "İşlem ücreti", "pay.coins.recommended": "Önerilen", "pay.coins.custom": "Özel", "pay.coins.targetLabel": "Onay süresi hedefi",
  "common.pendingAmount": "{amount} beklemede",
  "common.fundsConfirming": "{amount} hâlâ onaylanıyor. Birkaç dakika sonra tekrar deneyin.",
  "common.noSpendable": "Harcanabilir Dash yok.",
  "dex.sell.maxBelowMinimum": "Takas için asgari tutar {amount}.",
  "dex.sell.maxAboveMaximum": "Takas için azami tutar {amount}.",
  "dex.sell.maxUnavailable": "Azami tutar hesaplanamadı. Tekrar deneyin.",
  "lock.mixingContinues": "Kilitli, karıştırma devam ediyor. Karıştırma bittiğinde veya durduğunda cüzdan tamamen kilitlenir.",
  "settings.security.lockedMixingContinues": "Otomatik olarak kilitlendi. Karıştırma devam ediyor.",
  "coinjoin.autoLock": "Otomatik kilit açık ({after}): cüzdanı kilitlediğinde karıştırma devam eder ve diğer her şey için parolanız gerekir.",
};
