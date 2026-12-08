import type { Message } from "../core";

export const ru: Record<string, Message> = {
  "common.cancel": "Отмена", "common.save": "Сохранить", "common.listSeparator": ", ",
  "routes.home": "Главная", "routes.pay": "Отправить", "routes.receive": "Получить", "routes.contacts": "Контакты", "routes.activity": "Активность", "routes.settings": "Настройки", "routes.tools": "Инструменты",
  "settings.tabs.general": "Общие", "settings.tabs.security": "Безопасность", "settings.tabs.wallets": "Кошельки", "settings.general.display": "Экран", "settings.general.appearance": "Внешний вид", "settings.general.language": "Язык", "settings.general.languageSystem": "Системный ({language})", "settings.general.languageHint": "Язык собственных экранов DashPay Desktop.",
  "shell.status.connecting": "Подключение…", "shell.status.upToDate": "Обновлено", "shell.status.offline": "Не в сети", "shell.status.synced": "Синхронизировано", "shell.toolbar.wallet": "Кошелёк", "shell.toolbar.lockWallet": "Заблокировать кошелёк",
  "app.file.dialog": "Не удалось показать диалог файлов.", "app.file.read": "Не удалось прочитать файл.", "app.file.write": "Не удалось сохранить файл.",
  "app.errorBoundary.checkActivity": "Проверить активность", "app.errorBoundary.transferMessage": "Не удалось отобразить этот перевод. Проверьте раздел «Активность», чтобы узнать, был ли он отправлен.", "app.errorBoundary.lockFailed": "Не удалось заблокировать кошелёк. Попробуйте заблокировать его снова, прежде чем продолжить.",
  "onboarding.phrase.wordCount": "Фразы восстановления содержат 12, 15, 18, 21 или 24 слова.", "onboarding.phrase.unknownWords": { one: "Слово {words} отсутствует в списке.", few: "Слова {words} отсутствуют в списке.", many: "Слов {words} нет в списке.", other: "Слово {words} отсутствует в списке." }, "onboarding.forgot.title": "Сбросить пароль", "onboarding.unfinished.title": "Незавершённые переводы",
  "pay.coins.fee": "Комиссия транзакции", "pay.coins.recommended": "Рекомендуемая", "pay.coins.custom": "Своя", "pay.coins.targetLabel": "Целевое время подтверждения",
};
