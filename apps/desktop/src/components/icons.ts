// The exported icons the screens use (Resources/Icons, listed in Resources/Tokens/tokens.json).
// Imported one by one so the bundle carries only these. Ids match tokens.generated.ts.

import type { IconId } from "../styles/tokens.generated";
import dashCurrency from "@icons/glyph-dash-currency@2x.png";
import txReceived from "@icons/tx-received@2x.png";
import txReceivedDark from "@icons/tx-received-dark@2x.png";
import txSent from "@icons/tx-sent@2x.png";
import txSentDark from "@icons/tx-sent-dark@2x.png";
import txInternal from "@icons/tx-internal-transfer@2x.png";
import txInternalDark from "@icons/tx-internal-transfer-dark@2x.png";
import txMixing from "@icons/tx-mixing@2x.png";
import txMixingDark from "@icons/tx-mixing-dark@2x.png";
import txError from "@icons/tx-error@2x.png";
import txErrorDark from "@icons/tx-error-dark@2x.png";
import txMining from "@icons/tx-mining@2x.png";
import txMiningDark from "@icons/tx-mining-dark@2x.png";
import txAll from "@icons/tx-all@2x.png";
import txAllDark from "@icons/tx-all-dark@2x.png";
import txDetailReceived from "./icons/tx-detail-received.svg";
import txDetailReceivedDark from "./icons/tx-detail-received-dark.svg";
import txDetailSent from "./icons/tx-detail-sent.svg";
import txDetailSentDark from "./icons/tx-detail-sent-dark.svg";
import txDetailError from "./icons/tx-detail-error.svg";
import txDetailErrorDark from "./icons/tx-detail-error-dark.svg";
import shortcutReceive from "@icons/shortcut-receive@2x.png";
import shortcutSend from "@icons/shortcut-send@2x.png";
import shortcutScanQR from "@icons/shortcut-scan-qr@2x.png";
import shortcutBackup from "@icons/shortcut-backup@2x.png";
import dashLogo from "@icons/brand-dash-logo@2x.png";
import copy from "@icons/action-copy@2x.png";
import messageWarning from "@icons/message-warning@3x.png";
import searchMagnifyingGlass from "@icons/form-search@2x.png";
import searchMagnifyingGlassDark from "@icons/form-search-dark@2x.png";
import coinjoin from "@icons/coinjoin@2x.png";
import coinjoinMixing from "@icons/coinjoin-mixing@2x.png";
import coinjoinShuffle from "@icons/coinjoin-shuffle@2x.png";
import coinjoinProtected from "@icons/coinjoin-protected@2x.png";
import transfer from "@icons/action-transfer@2x.png";
import transferDark from "@icons/action-transfer-dark@2x.png";

export interface IconFiles {
  light: string;
  dark?: string;
}

export const iconFiles = {
  dashCurrency: { light: dashCurrency },
  txReceived: { light: txReceived, dark: txReceivedDark },
  txSent: { light: txSent, dark: txSentDark },
  txInternalTransfer: { light: txInternal, dark: txInternalDark },
  txMixing: { light: txMixing, dark: txMixingDark },
  txError: { light: txError, dark: txErrorDark },
  txMining: { light: txMining, dark: txMiningDark },
  txAll: { light: txAll, dark: txAllDark },
  txDetailReceived: { light: txDetailReceived, dark: txDetailReceivedDark },
  txDetailSent: { light: txDetailSent, dark: txDetailSentDark },
  txDetailError: { light: txDetailError, dark: txDetailErrorDark },
  shortcutReceive: { light: shortcutReceive },
  shortcutSend: { light: shortcutSend },
  shortcutScanQR: { light: shortcutScanQR },
  shortcutBackup: { light: shortcutBackup },
  dashLogo: { light: dashLogo },
  copy: { light: copy },
  messageWarning: { light: messageWarning },
  searchMagnifyingGlass: { light: searchMagnifyingGlass, dark: searchMagnifyingGlassDark },
  coinjoin: { light: coinjoin },
  coinjoinMixing: { light: coinjoinMixing },
  coinjoinShuffle: { light: coinjoinShuffle },
  coinjoinProtected: { light: coinjoinProtected },
  transfer: { light: transfer, dark: transferDark },
} satisfies Partial<Record<IconId, IconFiles>>;

export type UsedIcon = keyof typeof iconFiles;
