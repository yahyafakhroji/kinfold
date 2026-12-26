# Kinfold for Claude Code

Kinfold is one memory shared by your coding agents, encrypted on your own machines. Tell one agent something, and the next one you open knows it.

Install the plugin in Claude Code 2.1.275 or later:

```text
/plugin install kinfold --marketplace yahyafakhroji/kinfold
```

This plugin adds one command, `/kinfold:setup`. It runs the Kinfold installer with `--dry-run`, shows you each change it would make, and gives you the install command to run in your own terminal. The plugin holds no hooks and no search server. The installer sets those up for Claude Code and for the other agents it finds.

To remove Kinfold, run `kinfold uninstall`. Removing this plugin leaves Kinfold installed.

Source and docs: https://github.com/yahyafakhroji/kinfold
