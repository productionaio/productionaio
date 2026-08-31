# Autotrack salvage from productionaio-dev

Ported from `productionaio-dev` PR #83 ("Supervision AI autotrack v0.2") before that
repo was archived. The dev repo remains readable — archiving hides nothing — but its
tree had diverged from stable, so the work was moved here to be usable.

## What ported cleanly

All 13 new files (autotrack + ptz_arbiter packages, docs), plus the integration hooks
in `main.js`, `py_backend/main.py`, `py_backend/requirements.txt`, `src/constants.js`
and `src/styles/workspace.css`. Every hunk in the original PR was purely additive.

Also carried across: `py_backend/modules/x32_client.py` (1118 lines), which existed on
`productionaio-dev` main but never on stable. Relevant to the audio-console
abstraction work (stable PR #57).

## What did NOT port — action required

`src/components/V1Workspace.jsx` (+162 lines) conflicts, because stable's
`feat/workspace-redesign` (PR #55) is actively rewriting that component.

The hunk is preserved verbatim at `autotrack-V1Workspace-ui.patch`. It adds the
autotrack UI panel. **Apply it by hand after PR #55 lands**, not before — otherwise
you will be resolving the same conflict twice.

Until that patch is applied the autotrack backend is present and wired, but has no UI
control surface.

## Not yet verified

This is a port, not a validation. The autotrack code has not been run against stable's
tree. `py_backend/modules/autotrack/smoke_test.py` and
`py_backend/modules/ptz_arbiter/smoke_test.py` come with the package — run those first.
Note the known cost from earlier profiling: loading the torch backend takes RAM from
~40MB to ~457MB and stalls the toggle for ~3.5s.
