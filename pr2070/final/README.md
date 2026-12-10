# PR 2070 final artifacts

Fixture data only, Chromium at 2x, light and dark.

- before/: main 177176a3209f90322ae1d7018303802afc1d624c, the PR's merge base
- after/: PR head 97b92851e6e13040a22ec2839167d39c284e03cc

The Platform → Dash wallet "before" uses main's funded fixture, because main has no reserve scenario. The "after" uses the platform-move-reserve scenario that this PR adds.
