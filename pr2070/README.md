# PR 2070 UI artifacts

Before: main `3166e0b98b8932db9eb9a836e34864306b10790b` (the PR's merge base).
After: PR head `672c3929550867782ca6a80c07ded42c8284190a`.

Each revision was built with its own `pnpm build:fixture` and shot in the pinned Playwright image (Chromium, 1280×820 at 2×), light and dark. Both use the same built-in `funded` scenario and the same steps.

The two Platform → Dash wallet states replace the fixture's withdrawal quote in the page with the same quote on both revisions:
- the four-input reserve case: a 10,000,000-credit reserve beside a 2,000,000 estimate and a 190-duff payout fee;
- a withdrawal that holds half a duff: 2,000,500 credits kept, with a 190-duff payout fee.

| State | Before | After |
| --- | --- | --- |
| Send: Close selected while a payment sends | before/{light,dark}-send-closed-while-sending.png | after/… |
| Dash wallet → Platform, Max confirm | before/{light,dark}-core-platform-max-confirm.png | after/… |
| Dash wallet → Shielded, Max confirm | before/{light,dark}-core-shielded-max-confirm.png | after/… |
| Dash wallet → Shielded, Max result | before/{light,dark}-core-shielded-max-result.png | after/… |
| Platform → Dash wallet form, four-input reserve | before/{light,dark}-platform-core-form-fee.png | after/… |
| Platform → Shielded confirm | before/{light,dark}-platform-shielded-confirm.png | after/… |
| Platform → Shielded done | before/{light,dark}-platform-shielded-done.png | after/… |
| Platform → Dash wallet confirm, withdrawal with half a duff | before/{light,dark}-platform-core-confirm-subduff.png | after/… |
