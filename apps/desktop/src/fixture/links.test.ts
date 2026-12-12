// The fixture's link router routes a link to a Shielded address as dw-app's does (shell/links.rs,
// api/send/uri.rs): Pay with its amount and memo, decoded whole.

import { describe, expect, it } from "vitest";
import { routeLink } from "./links";

const SHIELDED = "tdash1zrlpvqcgyx2rag5d5rkhq0wy69hz3q37xe54xlrreqgp8htpv3gmm2l52gznxha0fd3kq9s9zx9et";
const ADDRESS = "yNPbcFfabtNmmxKdGwhHomdYfVs6gikbPf";

describe("fixture routeLink", () => {
  it("opens Pay for a Shielded address with the amount and the memo, decoded", () => {
    expect(routeLink(`dash:${SHIELDED}?amount=0.1&memo=F%C3%BCr%20Ana%20%E2%9D%A4%20a%2Bb+c`)).toEqual({
      kind: "pay",
      uri: { address: SHIELDED, amount: 10_000_000, label: null, message: null, memo: "Für Ana ❤ a+b+c" },
      username: null,
    });
    expect(routeLink(`dash:${SHIELDED.toUpperCase()}`)).toMatchObject({ kind: "pay", uri: { address: SHIELDED, memo: null } });
    expect(routeLink(`dash:${SHIELDED}?memo=${"x".repeat(60)}`)).toMatchObject({ uri: { memo: "x".repeat(60) } });
  });

  it("refuses an undecodable memo and a required key, and leaves a Dash address's memo alone", () => {
    expect(routeLink(`dash:${SHIELDED}?memo=%FF`)).toEqual({ kind: "rejected", reason: { kind: "payment", reason: { kind: "unparsable" } } });
    expect(routeLink(`dash:${SHIELDED}?memo=a%0Ab`)).toEqual({ kind: "rejected", reason: { kind: "payment", reason: { kind: "unparsable" } } });
    expect(routeLink(`dash:${SHIELDED}?req-memo=x`)).toEqual({ kind: "rejected", reason: { kind: "payment", reason: { kind: "unparsable" } } });
    expect(routeLink(`dash:dash1zrlpvqcgyx2rag5d5rkhq0wy69hz3q37xe54xlrreqgp8htpv3gmm2l52gznxha0fd3kq9s4l67rj`)).toMatchObject({ kind: "rejected", reason: { kind: "payment", reason: { kind: "invalidAddress" } } });
    expect(routeLink(`dash:${ADDRESS}?memo=hi&message=m`)).toEqual({
      kind: "pay",
      uri: { address: ADDRESS, amount: null, label: null, message: "m", memo: null },
      username: null,
    });
  });
});
