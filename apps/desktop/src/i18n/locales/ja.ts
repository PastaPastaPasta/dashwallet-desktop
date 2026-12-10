import type { Message } from "../core";

export const ja: Record<string, Message> = {
  "common.cancel": "キャンセル", "common.save": "保存", "common.listSeparator": "、",
  "routes.home": "ホーム", "routes.pay": "送金", "routes.receive": "受取", "routes.contacts": "連絡先", "routes.activity": "アクティビティ", "routes.settings": "設定", "routes.tools": "ツール",
  "settings.tabs.general": "一般", "settings.tabs.security": "セキュリティ", "settings.tabs.wallets": "ウォレット", "settings.general.display": "表示", "settings.general.appearance": "外観", "settings.general.language": "言語", "settings.general.languageSystem": "システムの既定（{language}）", "settings.general.languageHint": "DashPay Desktop の画面で使用する言語です。",
  "shell.status.connecting": "接続中…", "shell.status.upToDate": "最新", "shell.status.offline": "オフライン", "shell.status.synced": "同期済み", "shell.toolbar.wallet": "ウォレット", "shell.toolbar.lockWallet": "ウォレットをロック",
  "app.file.dialog": "ファイルダイアログを表示できませんでした。", "app.file.read": "ファイルを読み込めませんでした。", "app.file.write": "ファイルを保存できませんでした。",
  "onboarding.phrase.wordCount": "リカバリーフレーズは 12、15、18、21、24 個の単語です。", "onboarding.phrase.unknownWords": { one: "単語 {words} は単語リストにありません。", other: "単語 {words} は単語リストにありません。" }, "onboarding.forgot.title": "パスフレーズをリセット", "onboarding.unfinished.title": "未完了の転送",
  "pay.coins.fee": "取引手数料", "pay.coins.recommended": "推奨", "pay.coins.custom": "カスタム", "pay.coins.targetLabel": "確認時間の目標",
  "common.pendingAmount": "{amount} は承認待ち",
  "common.fundsConfirming": "{amount} は承認待ちです。数分後にもう一度お試しください。",
  "common.noSpendable": "使用できる Dash がありません。",
  "dex.sell.maxBelowMinimum": "交換の最低額は {amount} です。",
  "dex.sell.maxAboveMaximum": "交換の上限額は {amount} です。",
  "dex.sell.maxUnavailable": "最大額を計算できませんでした。もう一度お試しください。",
  "lock.mixingContinues": "ロック中ですが、ミキシングは続いています。ミキシングが完了または停止すると、ウォレットは完全にロックされます。",
  "settings.security.lockedMixingContinues": "自動的にロックされました。ミキシングは続いています。",
  "coinjoin.autoLock": "自動ロックはオンです（{after}）：ウォレットをロックしてもミキシングは続き、それ以外の操作にはパスフレーズが必要です。",
};
