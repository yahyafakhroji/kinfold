# The handoff recording: `vhs assets/handoff.tape`, run from the repository root,
# writes assets/handoff.gif. It runs tools/demo.ts, whose header says what is
# staged: no agent or model runs, while the hooks, the store and the recall line
# are Kinfold's own.

Output assets/handoff.gif

Set Shell "bash"
Set FontSize 16
Set Width 1280
Set Height 300
Set Padding 24
Set Theme "Catppuccin Mocha"
Set TypingSpeed 45ms
Set Framerate 20
Set PlaybackSpeed 1.0

Hide
Type `export KINFOLD_DEMO_ROOT="$(mktemp -d /tmp/kinfold-demo.XXXXXX)" KINFOLD_DEMO_VERSION="${KINFOLD_DEMO_VERSION:-0.6.3}" && clear && exec "${KINFOLD_DEMO_BUN:-bun}" tools/demo.ts`
Enter
Sleep 2.5s

Type "handoff-setup"
Enter
Sleep 10s
Type "clear"
Enter
Sleep 1s
Show

Sleep 500ms
Type "# Scripted agents, real Kinfold. In Claude Code:"
Enter
Sleep 300ms
Hide
Type "claude"
Enter
Sleep 500ms
Show
Sleep 500ms
Type "We pin Bun 1.4.4. Newer versions break the build."
Sleep 600ms
Enter
Sleep 2s

Type "# Later, you open Codex in the same project:"
Enter
Sleep 800ms
Type "codex"
Sleep 300ms
Enter
Wait+Screen@30s /1 memory/
Sleep 6s
