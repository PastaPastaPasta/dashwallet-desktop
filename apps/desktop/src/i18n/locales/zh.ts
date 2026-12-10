import type { Message } from "../core";

export const zh: Record<string, Message> = {
  "common.cancel": "取消", "common.save": "保存", "common.listSeparator": "、",
  "routes.home": "主页", "routes.pay": "发送", "routes.receive": "接收", "routes.contacts": "联系人", "routes.activity": "活动", "routes.settings": "设置", "routes.tools": "工具",
  "settings.tabs.general": "常规", "settings.tabs.security": "安全", "settings.tabs.wallets": "钱包", "settings.general.display": "显示", "settings.general.appearance": "外观", "settings.general.language": "语言", "settings.general.languageSystem": "系统默认（{language}）", "settings.general.languageHint": "DashPay Desktop 自有界面的语言。",
  "shell.status.connecting": "正在连接…", "shell.status.upToDate": "已是最新", "shell.status.offline": "离线", "shell.status.synced": "已同步", "shell.toolbar.wallet": "钱包", "shell.toolbar.lockWallet": "锁定钱包",
  "app.file.dialog": "无法显示文件对话框。", "app.file.read": "无法读取文件。", "app.file.write": "无法保存文件。",
  "onboarding.phrase.wordCount": "恢复短语包含 12、15、18、21 或 24 个单词。", "onboarding.phrase.unknownWords": { one: "单词 {words} 不在单词列表中。", other: "单词 {words} 不在单词列表中。" }, "onboarding.forgot.title": "重置密码", "onboarding.unfinished.title": "未完成的转账",
  "pay.coins.fee": "交易手续费", "pay.coins.recommended": "推荐", "pay.coins.custom": "自定义", "pay.coins.targetLabel": "确认时间目标",
  "common.pendingAmount": "{amount} 待确认",
  "common.fundsConfirming": "{amount} 仍在等待确认。请几分钟后重试。",
  "common.noSpendable": "没有可用的达世币。",
  "dex.sell.maxBelowMinimum": "最低兑换金额为 {amount}。",
  "dex.sell.maxAboveMaximum": "最高兑换金额为 {amount}。",
  "dex.sell.maxUnavailable": "无法计算最大金额。请重试。",
  "lock.mixingContinues": "已锁定，混币继续进行。混币完成或停止后，钱包将完全锁定。",
  "settings.security.lockedMixingContinues": "已自动锁定。混币继续进行。",
  "coinjoin.autoLock": "自动锁定已开启（{after}）：锁定钱包时混币会继续，其他所有操作都需要输入密码。",
};
