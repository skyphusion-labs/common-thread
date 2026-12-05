# Security policy

Common Thread is self-hosted. Skyphusion Labs retired the public service on
2026-11-09. This policy covers vulnerabilities in the reference implementation
and its deployment instructions. Report incidents on a self-hosted instance to
its operator.

## Report a vulnerability

Use [GitHub private vulnerability reporting](https://github.com/skyphusion-labs/common-thread/security/advisories/new).
Include the affected version or commit, the impact, and steps to reproduce with
synthetic data. Keep tokens, keys, and real investigation data out of the report.
Use the private report for coordination until disclosure.

## Trust model

- The **operator** controls the instance, configuration, and storage. The
  operator is responsible for access controls and deployment security. See the
  data and encryption limits in [Privacy](docs/PRIVACY.md) and
  [Encryption at rest](docs/ENCRYPTION-AT-REST.md).
- The **investigator** supplies seed accounts and holds the investigation access
  token. The token authorizes access to the investigation. Treat it as a secret.
- **Investigated accounts** provide public signals. Treat content from those
  accounts as untrusted input. Common Thread attributes coordination at the
  cluster level and stops there.

## Response expectations

During the bounded v1 maintenance window, maintainers prioritize security fixes
on `main`. Response and fix times depend on severity and maintainer availability.
See [Maintenance](docs/MAINTENANCE.md) for the current scope and window.
