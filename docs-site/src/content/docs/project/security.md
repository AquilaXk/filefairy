---
title: Security and Privacy
description: How to report a vulnerability, how FileFairy handles files, and how long uploads and results are kept.
---

## Reporting a vulnerability

Do not open a public issue, pull request, or discussion for a suspected vulnerability.

Report it privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability**. Include:

- the affected endpoint, converter, or file format
- a minimal input or request that reproduces the problem
- the impact you observed (for example code execution, path traversal, data exposure, or resource exhaustion)

Reports are acknowledged as soon as possible. Fixes are developed in a private advisory and disclosed after a release is available.

The full policy is [SECURITY.md](https://github.com/AquilaXk/filefairy/blob/main/SECURITY.md).

### Scope

In scope: the web application and API under `src/app/`, the conversion engines under `src/lib/`, the worker runtime and sandbox under `src/worker/`, and the container and CI configuration in this repository.

Out of scope: denial of service through traffic volume, findings that require a compromised host, and reports produced only by automated scanners without a demonstrated impact.

### Supported versions

Only the latest commit on `main` receives security fixes.

## How files are handled

- **Fails closed.** Zero-byte files, spoofed magic bytes, corrupt headers, and unsupported pairs are refused with HTTP 400 or 422. There is no silent fallback.
- **Sandboxed engines.** The external conversion programs run in an isolated sandbox without network access.
- **Scheduled deletion.** A result is deleted 10 minutes after its first complete download or 1 hour after conversion. An upload is deleted 10 minutes after the last job that reads it (policy decision 125 in [docs/policy-decisions.md](https://github.com/AquilaXk/filefairy/blob/main/docs/policy-decisions.md)).

## Privacy summary

A conversion that your browser supports runs on your device: its file is not uploaded, and nothing of it reaches the servers. We do not sell personal data, and we do not use your files to train any model.

| Data | Retention |
| --- | --- |
| Uploaded file | Deleted 10 minutes after the last conversion that reads it ends. An upload that no conversion uses is deleted after at most 1 day. |
| Converted result | Deleted 10 minutes after its first complete download, or 1 hour after it was made if nobody downloads it. Conversions on the website that return the result in the same response keep no copy. |
| Temporary files of a conversion | Deleted at the latest 2 hours after the conversion started. |
| Conversion job | Deleted 25 hours after the job ends. |

Security measures from the privacy policy:

- Every connection is encrypted (TLS).
- Passwords are stored only as salted hashes. API keys are stored only as keyed hashes. Webhook signing secrets are encrypted at rest.
- The external conversion programs run in an isolated sandbox without network access.

The binding text, with every retention period and your rights, is the [privacy policy](https://convert.aquilaxk.site/privacy) on the live service.
