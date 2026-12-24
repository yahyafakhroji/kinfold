---
"kinfold": patch
---

BREAKING: `kinfold <command> --help` prints that command's usage and exits 0. `kinfold status --help` used to be a usage error, and `kinfold hook --help` and `kinfold mcp --help` started the command.
