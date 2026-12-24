# Security policy

## Report a vulnerability

Report it privately through GitHub: [open a private report](https://github.com/yahyafakhroji/kinfold/security/advisories/new). Please don't open a public issue, a discussion or a pull request for it.

Say what an attacker can do, how to reproduce it, and which Kinfold version and operating system you used. `kinfold --version` prints the version.

Leave out real memories, API keys, recovery codes and `daemon.token`. If you need an example secret, make one up.

## Supported versions

Security fixes go into the latest release. Run `kinfold update` to get it.

## What counts

Kinfold stores what your coding agents see, so these matter most:

- Reading or changing the memory store without its key.
- A secret that is stored or sent unredacted.
- Getting an answer from the daemon, the dashboard or a hub without the right to it.
- Making `kinfold install`, `kinfold update` or the install scripts run a program that isn't the published one.
- Text in a recalled memory or a session that makes Kinfold run a command.

[Security and backups](docs/security-and-backups.md) describes how Kinfold protects the store and what leaves your machine.
