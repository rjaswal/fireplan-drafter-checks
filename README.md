# FirePlan Drafter release checks

There is nothing to download here. FirePlan Drafter's installers are kept in a private
repository.

This repository exists so that each release can be tried on Windows before it goes out: its
`Check release` workflow installs the new release on a Windows machine, starts it, imports two
PDFs, exports a project, and lets an installed copy of the release before update itself to the
new one. It is public because GitHub's Windows machines are free for public repositories.

The workflow, `check/` and the test files in `check/fixtures/` (all made up) are copied here at
every release from the app's own repository. Change them there.
