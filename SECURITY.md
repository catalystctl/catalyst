# Security Policy

## Supported versions

Catalyst follows a rolling-release model: only the most recent release receives
security fixes. There are no long-term support branches.

| Version | Supported |
| --- | --- |
| [Latest release](https://github.com/catalystctl/catalyst/releases/latest) | Yes |
| Any older release | No |

Upgrade to the latest release before reporting an issue that may already be
fixed.

## Reporting a vulnerability

**Do not report a suspected vulnerability through public GitHub issues, pull
requests, or Discord.** Public disclosure before a fix is available puts users
at risk.

Report it privately through GitHub's private vulnerability reporting:

1. Open <https://github.com/catalystctl/catalyst/security/advisories/new>
   (or go to the repository's **Security** tab and choose **Report a
   vulnerability**).
2. Describe the issue, the affected component and version, and the impact.
3. Include steps to reproduce or a proof of concept, plus any suggested fix or
   mitigation.

Your report stays private between you and the maintainers until an advisory is
published. There is no bug bounty, but we will credit you in the published
advisory unless you ask to remain anonymous.

For general security questions that do not involve a vulnerability, use
[GitHub Discussions](https://github.com/catalystctl/catalyst/discussions) or
[Discord](https://discord.gg/mybxhmru3y).

## What to expect

- **Acknowledgement:** we aim to respond within 5 business days.
- **Initial assessment:** we aim to confirm whether the report is accepted and
  share a remediation plan within 10 business days.
- **Updates:** we keep you informed while a fix is prepared. Timing depends on
  severity and complexity; if our estimate changes, we will tell you.

If we decline a report, we explain why. If we accept it, we coordinate the fix
and disclosure with you.

## Disclosure policy

We follow coordinated disclosure:

- Give us reasonable time to investigate and ship a fix before any public
  disclosure.
- Once a fix is released, we publish a
  [GitHub Security Advisory](https://github.com/catalystctl/catalyst/security/advisories)
  listing affected versions, patched versions, and reporter credit.
- Do not disclose details publicly before the advisory is published. If a fix is
  taking longer than expected, contact us through the same private channel so we
  can agree on a timeline.

## Scope

In scope:

- `catalyst-backend`, `catalyst-frontend`, and `catalyst-agent`
- `packages/plugin-sdk` and `packages/mcp-server`
- `install.sh` and the `catalyst-docker` deployment files

Out of scope:

- Plugins and templates maintained in separate repositories; report those to
  their respective maintainers.
- Vulnerabilities in third-party dependencies. Report them upstream; if
  Catalyst's use of a dependency creates a distinct vulnerability, report it
  here.
- Findings from automated scanners without a demonstrated, reproducible impact.
- Social engineering, physical attacks, and denial-of-service testing against
  project infrastructure or instances you do not own.

Only test against your own installation or a local development environment.
