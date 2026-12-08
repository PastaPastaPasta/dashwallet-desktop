import type { Message } from "../core";

export const ar: Record<string, Message> = {
  "common.cancel": "إلغاء", "common.save": "حفظ", "common.listSeparator": "، ",
  "routes.home": "الرئيسية", "routes.pay": "إرسال", "routes.receive": "استلام", "routes.contacts": "جهات الاتصال", "routes.activity": "النشاط", "routes.settings": "الإعدادات", "routes.tools": "الأدوات",
  "settings.tabs.general": "عام", "settings.tabs.security": "الأمان", "settings.tabs.wallets": "المحافظ", "settings.general.display": "العرض", "settings.general.appearance": "المظهر", "settings.general.language": "اللغة", "settings.general.languageSystem": "إعداد النظام الافتراضي ({language})", "settings.general.languageHint": "لغة شاشات DashPay Desktop الخاصة.",
  "shell.status.connecting": "جارٍ الاتصال…", "shell.status.upToDate": "محدّث", "shell.status.offline": "غير متصل", "shell.status.synced": "تمت المزامنة", "shell.toolbar.wallet": "المحفظة", "shell.toolbar.lockWallet": "قفل المحفظة",
  "app.file.dialog": "تعذر عرض مربع حوار الملفات.", "app.file.read": "تعذر قراءة الملف.", "app.file.write": "تعذر حفظ الملف.",
  "app.errorBoundary.checkActivity": "التحقق من النشاط", "app.errorBoundary.transferMessage": "حدث خطأ أثناء عرض هذا التحويل. تحقق من النشاط لمعرفة ما إذا كان قد أُرسل.", "app.errorBoundary.lockFailed": "تعذر قفل المحفظة. حاول القفل مرة أخرى قبل المتابعة.",
  "onboarding.phrase.wordCount": "تتكون عبارات الاسترداد من 12 أو 15 أو 18 أو 21 أو 24 كلمة.", "onboarding.phrase.unknownWords": { one: "الكلمة {words} ليست في قائمة الكلمات.", other: "الكلمات {words} ليست في قائمة الكلمات." }, "onboarding.forgot.title": "إعادة تعيين عبارة المرور", "onboarding.unfinished.title": "التحويلات غير المكتملة",
  "pay.coins.fee": "رسوم المعاملة", "pay.coins.recommended": "موصى به", "pay.coins.custom": "مخصص", "pay.coins.targetLabel": "الوقت المستهدف للتأكيد",
};
