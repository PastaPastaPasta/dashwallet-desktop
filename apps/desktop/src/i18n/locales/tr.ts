import type { Message } from "../core";

export const tr: Record<string, Message> = {
  "common.cancel": "İptal", "common.save": "Kaydet", "common.listSeparator": ", ",
  "routes.home": "Ana sayfa", "routes.pay": "Gönder", "routes.receive": "Al", "routes.contacts": "Kişiler", "routes.activity": "Etkinlik", "routes.settings": "Ayarlar", "routes.tools": "Araçlar",
  "settings.tabs.general": "Genel", "settings.tabs.security": "Güvenlik", "settings.tabs.wallets": "Cüzdanlar", "settings.general.display": "Ekran", "settings.general.appearance": "Görünüm", "settings.general.language": "Dil", "settings.general.languageSystem": "Sistem varsayılanı ({language})", "settings.general.languageHint": "DashPay Desktop ekranlarının dili.",
  "shell.status.connecting": "Bağlanıyor…", "shell.status.upToDate": "Güncel", "shell.status.offline": "Çevrimdışı", "shell.status.synced": "Senkronize edildi", "shell.toolbar.wallet": "Cüzdan", "shell.toolbar.lockWallet": "Cüzdanı kilitle",
  "app.file.dialog": "Dosya iletişim kutusu gösterilemedi.", "app.file.read": "Dosya okunamadı.", "app.file.write": "Dosya kaydedilemedi.",
  "app.errorBoundary.checkActivity": "Etkinlik’i kontrol et", "app.errorBoundary.transferMessage": "Bu aktarım gösterilirken bir sorun oluştu. Gönderilip gönderilmediğini görmek için Etkinlik’i kontrol edin.", "app.errorBoundary.lockFailed": "Cüzdan kilitlenemedi. Devam etmeden önce tekrar kilitlemeyi deneyin.",
  "onboarding.phrase.wordCount": "Kurtarma ifadeleri 12, 15, 18, 21 veya 24 kelimeden oluşur.", "onboarding.phrase.unknownWords": { one: "{words} kelimesi kelime listesinde yok.", other: "{words} kelimeleri kelime listesinde yok." }, "onboarding.forgot.title": "Parolayı sıfırla", "onboarding.unfinished.title": "Tamamlanmamış aktarımlar",
  "pay.coins.fee": "İşlem ücreti", "pay.coins.recommended": "Önerilen", "pay.coins.custom": "Özel", "pay.coins.targetLabel": "Onay süresi hedefi",
};
