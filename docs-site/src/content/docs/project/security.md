---
title: Security and Privacy
description: How to report a vulnerability, how FileFairy confines engines and accounts, and how long files, accounts, and backups are kept.
---

## Reporting a vulnerability

Do not open a public issue, pull request, or discussion for a suspected vulnerability.

Report it privately through GitHub. Open the repository's **Security** tab, choose **Report a vulnerability**, and include:

- the affected endpoint, converter, or file format
- a minimal input or request that reproduces the problem
- the impact you observed (for example code execution, path traversal, data exposure, or resource exhaustion)

We acknowledge reports as soon as possible. Fixes are built in a private advisory and disclosed after a release ships.

Read the full policy in [SECURITY.md](https://github.com/AquilaXk/filefairy/blob/main/SECURITY.md).

### Scope

- **In scope**: web app and API (`src/app/`), engines (`src/lib/`), worker and sandbox (`src/worker/`, `native/`), and container or CI configs.
- **Out of scope**: volumetric denial of service, findings requiring a compromised host, and automated scanner output without demonstrated impact.

### Supported versions

Only the latest commit on `main` receives security fixes.

## How files are handled

- **Fail-closed validation.** Zero-byte files, spoofed magic bytes, corrupt headers, and unsupported pairs return HTTP 400 or 422. There is no silent fallback.
- **Sandboxed engines.** Native CLI engines run inside user, PID, and network namespaces with `pid-init` Linux Landlock confinement. Supported kernels enforce ABI v4+ TCP denial and ABI v6 signal and abstract-socket scoping. Website capture (`capture.website`) uses a relay-only network namespace with Landlock file confinement, and production `libvips` uses `sharp-sandbox-helper`.
- **Scheduled deletion.** Results are deleted 10 minutes after first complete download or 1 hour after conversion. Uploads are deleted 10 minutes after the last job that reads them ends (policy decision 125 in [docs/policy-decisions/001-199.md](https://github.com/AquilaXk/filefairy/blob/main/docs/policy-decisions/001-199.md#125-results-are-deleted-after-delivery-a-result-goes-ten-minutes-after-its-first-complete-download-or-an-hour-after-it-was-stored-and-an-upload-goes-ten-minutes-after-the-last-job-that-reads-it-ends)).

## Privacy summary

Browser-supported conversions run locally on your device without uploading files to our servers. We never sell personal data or use your files to train models.

| Data | Retention |
| --- | --- |
| Uploaded file | Deleted 10 minutes after the last conversion reading it ends. Unused uploads are deleted within 1 day. |
| Converted result | Deleted 10 minutes after first complete download, or 1 hour after creation if never downloaded. Inline website responses keep no copy. |
| Temporary conversion files | Deleted within 2 hours after conversion starts. |
| Conversion job | Deleted 25 hours after the job ends. |
| Unverified accounts | Accounts with unconfirmed email addresses are deleted automatically after 30 days, along with their keys, credentials, files, and usage. |
| Encrypted off-host backups | Account, API key, and job metadata are backed up every 6 hours, replicated off-host with AES-256-GCM encryption, and deleted after at most 7 days. Uploaded files and results are never backed up. |

Key security controls from the privacy policy:

- Every connection uses TLS encryption.
- Accounts support Google and GitHub OAuth, WebAuthn passkeys, TOTP two-factor authentication (2FA), salted password hashes, and granular v2 API key scopes (`scopeVersion: 2`).
- API keys are stored only as keyed hashes, and webhook signing secrets are encrypted at rest.
- Native conversion engines run inside isolated namespace and Landlock sandboxes, with website capture restricted to a relay-only network namespace.

Read the binding [privacy policy](https://convert.aquilaxk.site/privacy) on the live service for complete retention schedules and your rights.
