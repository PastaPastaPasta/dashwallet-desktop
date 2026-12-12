// Share my username (PRODUCT #4, #12): Add contact's My QR in a sheet, its code large enough to
// scan across a table, under whose it is. The welcome and My Profile open it.

import type { IdentitySummary } from "../../api/generated/types";
import { Sheet } from "../../components/sheet";
import { myQr } from "../../contacts/add";
import { useMyUserLink } from "../../contacts/queries";
import { shareTitle } from "../../dashpay/registration";
import { useT } from "../../i18n";
import { Avatar } from "../contacts/Avatar";
import { MyQrTab } from "../contacts/AddContact";

export const SHARE_QR_SIZE = 280;

export function useCanShareUsername(walletId: string, main: IdentitySummary | undefined, shareable: boolean) {
  const enabled = shareable && !!main?.mainName;
  const link = useMyUserLink(walletId, main?.identity ?? "", enabled);
  return enabled && myQr(link, main.mainName).kind === "link";
}

/** Whose code the sheet shows: the display name if any, and the username without its "@". */
export interface ShareWho {
  name: string | null;
  username: string;
}

export function ShareSheet({
  walletId,
  identity,
  who,
  testId,
  returnFocus,
  onClose,
}: {
  walletId: string;
  identity: string;
  who: ShareWho | null;
  testId: string;
  returnFocus?: () => HTMLElement | null;
  onClose: () => void;
}) {
  useT();
  const initials = who ? (Array.from(who.name ?? who.username)[0] ?? "?").toUpperCase() : "";
  return (
    <Sheet title={shareTitle()} width="small" testId={testId} returnFocus={returnFocus} onClose={onClose}>
      {who && (
        <div className="share-who" data-testid="share-who">
          <Avatar letters={initials} identity={identity} own />
          <span className="share-who-text">
            <span className="share-who-name">{who.name ?? `@${who.username}`}</span>
            {who.name && <span className="share-who-username">@{who.username}</span>}
          </span>
        </div>
      )}
      <MyQrTab walletId={walletId} identity={identity} qrSize={SHARE_QR_SIZE} username={who?.username ?? null} />
    </Sheet>
  );
}
