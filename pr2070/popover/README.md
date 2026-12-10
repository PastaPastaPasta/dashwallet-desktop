# PR 2070: fee breakdown that moves nothing

Fixture data only (the built-in `funded` scenario, 0.5 tDASH), Chromium at 1280×820, 2×, light and dark, shot in the pinned Playwright image.

- before/: PR head 97b92851e6e13040a22ec2839167d39c284e03cc (the breakdown opens as rows inside the dialog, which grows and re-centres)
- after/: PR head ef165bf33ff9756fca7e066fcbbe5757e385a722 (the breakdown opens as a popover above the fees line; the dialog keeps its size)

Each state: `<theme>-<route>-<confirm|done>[-breakdown].png`, routes Dash wallet → Shielded (`core-shielded`) and Dash wallet → Platform (`core-platform`).
