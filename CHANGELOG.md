# Changelog

All notable changes to OpenExam are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases follow
[Semantic Versioning](https://semver.org/) from `1.0.0` on — see "Versioning," below.

## [Unreleased]

### Security

- Store only the fields that belong to an answer when it is saved over the
  WebSocket, as the REST route already does. A migration removes any other
  fields from answers that are already stored.

### Fixed

- Print an exam regardless of how deeply the stored content of an answer is
  nested.

## [1.1.1] - 2026-12-26

### Security

- Update pnpm from 12.3.4 to 12.30.1 (GHSA-jg5c-8mvg-5wph), `domutils` to 4.1.2
  (GHSA-67qx-9g9r-35qr, GHSA-42h4-gpjh-8xhf) and `postcss-selector-parser` to
  7.2.1. Building from source now needs pnpm 12.30.1.

## [1.1.0] - 2026-12-22

> **After upgrading:** re-run `scripts/setup-monitoring.sh` if you use the
> monitoring profile (it moves two cron logs out of `/var/log`), and deploy
> between exams: with encrypted SFTP backups Postgres is recreated. Exams
> archived before they were marked as graded no longer show results to
> students; unarchive and mark them as graded to release them. Exams archived
> by a version that did not record this keep showing them.

### Changed

- Upgrade the Cap CAPTCHA from 3.1.17 to 4.1.5 and its widget to 0.1.69.
  `deploy.sh` resets the site key's secret when Cap 4 would refuse it (keys
  created by Cap 3.1.10 or older) and updates `CAP_SECRET_KEY` itself; deploy
  between exams. Cap still keeps only hourly totals, no IP addresses, and does
  not contact the Cap project. See DEPLOYMENT.md, "Cap 3 → Cap 4 upgrade".
- Teacher registration gives up on an unresponsive Cap after 5 seconds and
  rejects the attempt instead of hanging.

### Fixed

- Close and extend exams while many answers are being saved, and never drop an
  answer that was acknowledged just before the exam closed.
- Do not auto-submit an exam whose time was extended after a failed automatic
  submission, and refuse a timeout submission before the stored deadline.
- Never replay a replaced tab's old answers over newer ones, also when that tab
  takes the exam back or retries a failed save.
- Do not start a waiting student's exam when it is closed at the same moment.
- Keep unsaved answers when the exam page fails to load or is reloaded while
  loading, and remove leftover answers from the browser once an exam is
  submitted, also when the teacher closes it.
- Answer the clicked question when a duplicated single-choice question is in
  the same exam, let students confirm an ordering or matching that needs no
  change, and allow copy and paste inside code answers.
- Accept allowed file types however they were written (`PDF`, `pdf, docx`).
- Keep results hidden when an exam is archived before grading is finished, and
  for sessions that were never submitted; the exam list says when released
  results still wait for grading.
- Count characters, not bytes, when checking the length of a live-saved answer,
  so long answers with umlauts are accepted.
- Print long questions and answers across PDF pages instead of cutting them off,
  and a code answer as one block.
- Export and list every question bank item exactly once.
- Sign an account out everywhere on `create-teacher --reset-password`, and
  record accounts created and passwords reset by it in the audit log.
- Make the backup and Postgres connection alerts fire, write the monitoring cron
  logs where a non-root deploy user can, and keep `max_connections=150` with
  encrypted SFTP backups.
- Prune offsite dumps only while a recent one is offsite, and never leave a
  partial dump that looks complete.
- Run migrations before replacing containers, so a failed one leaves the running
  release up, and explain recovery in `rollback.sh`.
- Stop `deploy.sh` from paging a false critical `ContainerDown` for a web
  replica that the deploy itself replaced. It recreated Prometheus on every
  deploy, right after rolling the app, so the restart dropped the marker that
  retires a removed target and `up == 0` lingered for five minutes. Prometheus
  is now recreated only when its config, rules or target files changed, and
  before the app roll.
- Validate a changed Prometheus config against the files on disk. The check ran
  inside the running container, which still sees the previous
  `prometheus.yml`, so a broken new file passed and Prometheus was recreated
  into a crash loop.
- Keep the submit button of the login, registration and forgot-password forms
  disabled until the captcha is solved, with a hint saying to confirm «Ich bin
  ein Mensch». Clicking earlier sent the request without a captcha token, which
  the server rejected with a 400 that users saw as a failed login.
  If the captcha script cannot load, the hint says so instead of pointing at a
  widget that never appears.
- Stop automatic grading from sending overlapping queries on one database
  connection. Its transaction loaded the session's answers, grades and
  questions in parallel, which `pg` 8 tolerates with a deprecation warning and
  `pg` 9 will refuse; they are now read one after another.

### Security

- Update dependencies with known vulnerabilities (vite, plist, mysql2, dompurify,
  minimatch) and build ws-backend with Go 1.27.5 (excessive CPU use on many HTTP
  trailers, GO-2026-7052). Also updates Next.js to 16.5, better-auth to 1.7.31 and the
  other minor and patch releases. Generated `.seb` files are unchanged.

## [1.0.1] - 2026-12-03

> **Upgrading from 1.0.0 needs manual steps.** This release is numbered as a
> patch, but `./openexam update` and `deploy.sh` only take care of the
> database migration. Also regenerate SEB Config Keys and hand out fresh `.seb`
> files, run `scripts/setup-monitoring.sh` if you use the monitoring profile,
> and run `scripts/create-cap-site-key.sh` and recreate nginx. Deploy between
> exams. See **Upgrade notes** below.

### Fixed

- Preserve queued answers through submission, reconnects, storage denial and
  WebSocket worker interruption; serialize grading and metadata saves.
- Coordinate exam joins, closing and draft deletion; start SEB timers only when
  the verified client loads the exam, and preserve waiting-room handoffs.
- Record macOS SEB page-focus loss separately from attention events and prevent
  Windows SEB task-view focus loss; keep matching and ordering controls usable.
- Deliver both email-change confirmation messages with signed callback state and
  a per-account mail budget.
- Repair unattended installs and monitoring setup. Validate restore archives
  before changing data; refuse historical restore targets pending scratch recovery.
- Harden proxy paths and upload-origin checks; refresh dependencies and image pins.
- Improve exam-start burst handling, answer-save batching and monitoring alerts.
- Admit a whole class launching SEB from one school network address; the
  launch-token check refused the 21st student.
- Size per-IP sign-in and passkey limits for a class behind one school NAT
  address (200/min, was 5/min; Microsoft sign-in was 3 per 10 s) and sign-up
  for a class registering together (40 per 10 min). Per-account limits and the
  Cap proof-of-work still bound guessing.
- Limit failed password sign-ins to 50 per 15 minutes per IP, so the higher
  per-IP sign-in limit cannot be used to try one password against many
  accounts. Correct sign-ins are not counted, so a class is not affected.
- Give the Cap site key a class-sized rate limit (600/min per IP, was Cap's
  default 30 per 5 s); `create-cap-site-key.sh` sets it on existing keys too.

### Security

- Update the edge proxy to nginx 1.30.7, fixing the HTTP/2 remote code
  execution vulnerabilities CVE-2026-123007 and CVE-2026-123633.
- Update Next.js to 16.4.6, better-auth to 1.7.28, @sentry/nextjs to 11.23,
  nodemailer, sanitize-html, Prisma 7.10.1 and the remaining minor/patch
  dependencies; clear all production `pnpm audit` findings (Next.js, DOMPurify,
  nodemailer, sanitize-html, and the cross-spawn, ws, glob and minimatch
  advisories reached through build and test tooling).
- Build ws-backend with Go 1.27.4 (net/http HTTP/1 server crash, CVE-2026-97033),
  pgx 5.13.0 and go-redis 9.24.1.
- Rebase the web image on node:26-alpine 2026-12-01 (Node 26.14.0) and patch
  OpenSSL to 3.5.10 (QUIC denial of service, CVE-2026-107494, CVE-2026-124709)
  and BusyBox to 1.37.0-r32 (CVE-2026-140044) ahead of the upstream image.
- Update the Cap captcha server to 3.1.17 (Bun 1.4.4 for CVE-2026-111497, a
  forged-instrumentation fix, Debian 13.7 base) and pin the dev image too.
- Refuse non-JSON bodies and bodies over 32 KB on the public Cap routes, closing
  Cap's quadratic multipart parsing (elysia, CVE-2026-56669) at the edge.

### Upgrade notes

- `deploy.sh` applies the additive `PAGE_FOCUS_LOST` database migration itself.
  The web service waits for it; the WebSocket service starts alongside it and
  does not, so deploy between exams. Deploy both services together.
- Regenerate stored SEB Config Keys and download fresh `.seb` files before testing
  or starting another exam; existing clients retain their launch configuration.
- Run `scripts/setup-monitoring.sh` before starting the updated monitoring profile
  to set `ALERTMANAGER_CONFIG_GID`.
- After deploying, run `scripts/create-cap-site-key.sh` once: it keeps the
  existing site key and gives it the class-sized Cap rate limit. Then recreate
  nginx together with its log exporter
  (`up -d --force-recreate --no-deps nginx nginx-log-exporter`) so the new Cap
  request checks load; `deploy.sh`'s reload keeps the previously rendered
  config. Recreating nginx alone leaves the exporter in a dead network
  namespace (see DEPLOYMENT.md, "Recreating single containers by hand").
- Node 26 and pnpm 12.3.4 are required. The WebSocket module requires Go 1.26;
  its production image and CI use Go 1.27.4.


## [1.0.0] - 2026-10-13

First public release. See [`README.md`](README.md) for the feature set and
[`DEPLOYMENT.md`](DEPLOYMENT.md) for installation.

## Versioning

Releases are tagged `vMAJOR.MINOR.PATCH` in git, and `package.json`'s `version` matches the latest
release.

- New entries go under **[Unreleased]** above, grouped by `Added` / `Changed` / `Fixed` /
  `Removed` / `Security` (per Keep a Changelog).
- On release, rename that section to `## [X.Y.Z] - YYYY-MM-DD`, add a fresh empty
  `## [Unreleased]`, update the links at the end of this file, bump `package.json`, and push a
  `vX.Y.Z` tag on the merge commit. `.github/workflows/release.yml` then publishes the GitHub
  release with that section as its notes (preview: `scripts/release-notes.sh X.Y.Z`).
- MAJOR: breaking operator-facing changes — a removed or renamed env var, or a
  migration that drops or renames something an older release reads (so
  `scripts/rollback.sh` can no longer go back without a restore).
- MINOR: new features, and any release that needs a manual operator step
  (regenerate keys, run a script, recreate a container by hand).
- PATCH: fixes and dependency updates that need no operator action. An
  additive migration that `deploy.sh` applies on its own is not a manual step.
- A release with manual steps opens with a short warning naming them, above its
  first section, and repeats it at the top of the GitHub release notes.
- 1.0.1 predates these rules and shipped manual steps as a patch; its notes
  carry that warning.
- Entries should describe user/operator-visible impact, not restate the commit message —
  "Added X so Y is now possible," not "refactored X."

[Unreleased]: https://github.com/Foolian2/openexam/compare/v1.1.1...HEAD
[1.1.1]: https://github.com/Foolian2/openexam/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/Foolian2/openexam/compare/v1.0.1...v1.1.0
[1.0.1]: https://github.com/Foolian2/openexam/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/Foolian2/openexam/releases/tag/v1.0.0
