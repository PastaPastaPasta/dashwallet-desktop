import type { Message } from "../core";

export const ko: Record<string, Message> = {
  "common.cancel": "취소", "common.save": "저장", "common.listSeparator": ", ",
  "routes.home": "홈", "routes.pay": "보내기", "routes.receive": "받기", "routes.contacts": "연락처", "routes.activity": "활동", "routes.settings": "설정", "routes.tools": "도구",
  "settings.tabs.general": "일반", "settings.tabs.security": "보안", "settings.tabs.wallets": "지갑", "settings.general.display": "화면", "settings.general.appearance": "모양", "settings.general.language": "언어", "settings.general.languageSystem": "시스템 기본값({language})", "settings.general.languageHint": "DashPay Desktop 자체 화면의 언어입니다.",
  "shell.status.connecting": "연결 중…", "shell.status.upToDate": "최신 상태", "shell.status.offline": "오프라인", "shell.status.synced": "동기화됨", "shell.toolbar.wallet": "지갑", "shell.toolbar.lockWallet": "지갑 잠그기",
  "app.file.dialog": "파일 대화 상자를 표시할 수 없습니다.", "app.file.read": "파일을 읽을 수 없습니다.", "app.file.write": "파일을 저장할 수 없습니다.",
  "app.errorBoundary.checkActivity": "활동 확인", "app.errorBoundary.transferMessage": "이 전송을 표시하는 중 문제가 발생했습니다. 전송되었는지 활동에서 확인하세요.", "app.errorBoundary.lockFailed": "지갑을 잠글 수 없습니다. 계속하기 전에 다시 잠그세요.",
  "onboarding.phrase.wordCount": "복구 문구는 12, 15, 18, 21 또는 24개의 단어입니다.", "onboarding.phrase.unknownWords": { one: "{words} 단어가 단어 목록에 없습니다.", other: "{words} 단어가 단어 목록에 없습니다." }, "onboarding.forgot.title": "암호 재설정", "onboarding.unfinished.title": "완료되지 않은 전송",
  "pay.coins.fee": "거래 수수료", "pay.coins.recommended": "권장", "pay.coins.custom": "사용자 지정", "pay.coins.targetLabel": "확인 시간 목표",
};
