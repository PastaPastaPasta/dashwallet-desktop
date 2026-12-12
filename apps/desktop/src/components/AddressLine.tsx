import { addressFit } from "../format/addressFit";

const TAIL = 8;

/** An address on one line: whole when it fits, else with its middle elided. Its text is always
 * the whole address; the style truncates the head and keeps the tail. */
export function AddressLine({ address, testId, mono = false }: { address: string; testId?: string; mono?: boolean }) {
  const cut = Math.max(0, address.length - TAIL);
  return (
    <span className={mono ? "address-line verbatim mono" : "address-line verbatim"} style={addressFit(address)} title={address} data-testid={testId}>
      <span className="address-line-head">{address.slice(0, cut)}</span>
      <span className="address-line-tail">{address.slice(cut)}</span>
    </span>
  );
}
