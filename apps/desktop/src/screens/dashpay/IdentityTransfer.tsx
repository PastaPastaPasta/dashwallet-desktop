import { useMutation, useQueryClient } from "@tanstack/react-query";
import { keys, useBackend, useQrMatrix } from "../../api/queries";
import { DashButton } from "../../components/basics";
import { CopyValue } from "../../components/detail";
import { QrCode } from "../../components/qr";
import { PROFILE_COPY } from "../../dashpay/profile";
import { useT } from "../../i18n";

type TransferProps = { walletId: string; identity: string };

export function CheckTransfers({ walletId, identity }: TransferProps) {
  const tr = useT();
  const backend = useBackend();
  const queries = useQueryClient();
  const check = useMutation({
    mutationFn: () => backend.refreshUsernames(walletId, identity),
    onSuccess: () => queries.invalidateQueries({ queryKey: keys.identities(walletId) }, { throwOnError: true }),
  });
  return (
    <div>
      <DashButton variant="tintedGray" size="small" data-testid="identity-check-transfers" disabled={check.isPending} onClick={() => check.mutate()}>
        {check.isPending ? tr("dashpay.identityOnly.checking") : tr("dashpay.identityOnly.check")}
      </DashButton>
      <div role="status" className="field-hint">
        {check.isError ? tr("dashpay.identityOnly.failed") : check.isSuccess ? tr("dashpay.identityOnly.waiting") : null}
      </div>
    </div>
  );
}

export function IdentityTransfer({ walletId, identity }: TransferProps) {
  const qr = useQrMatrix(identity);
  return (
    <div className="identity-transfer" data-testid="identity-transfer">
      {qr.data && <QrCode matrix={qr.data} size={144} label={PROFILE_COPY.identity} testId="identity-qr" />}
      <strong>{PROFILE_COPY.identity}</strong>
      <CopyValue value={identity} action={PROFILE_COPY.copyIdentityId} mono ltr />
      <CheckTransfers walletId={walletId} identity={identity} />
    </div>
  );
}
