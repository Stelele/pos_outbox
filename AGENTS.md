# Agent notes — pos_outbox

- **Cross-project conventions:** the shared board is at
  `~/Documents/code-projects/hivemind`. Read `core/INDEX.md` before starting work; it routes you to
  the rules that apply (git policy, Frappe architecture, testing, communication).
- **This app's history and docs:** `docs/README.md` is the index. Start with the design at
  `docs/design/2026-12-18-pos-outbox-design.md`; the release 1a plan is in `docs/plans/` and the
  netlab evidence in `docs/netlab/FINDINGS.md`.
- **Tests and acceptance:** see the README ("Running the tests"). Browser acceptance runs through
  the bench's `pos-netlab/` harness; run one browser at a time.
- **Never commit** `pos-netlab/.api_token` or site credentials.
