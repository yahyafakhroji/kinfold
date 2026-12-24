# The handoff recording: `vhs assets/handoff.tape`, run from the repository root,
# writes assets/handoff.gif. It runs tools/demo.ts, whose header says what is
# staged: no agent or model runs, while the hooks, the store and the recall line
# are Kinfold's own.

Output assets/handoff.gif

Set Shell "bash"
Set FontSize 26
Set Width 1280
Set Height 280
Set Padding 32
Set Theme { "name": "Kinfold", "background": "#151b23", "foreground": "#f0f6fc", "cursor": "#9d8bff", "selection": "#2f3742", "black": "#2f3742", "red": "#ff7b72", "green": "#7ee787", "yellow": "#e3b341", "blue": "#79c0ff", "magenta": "#9d8bff", "cyan": "#a5d6ff", "white": "#d1d9e0", "brightBlack": "#9198a1", "brightRed": "#ffa198", "brightGreen": "#7ee787", "brightYellow": "#e3b341", "brightBlue": "#79c0ff", "brightMagenta": "#b9acff", "brightCyan": "#a5d6ff", "brightWhite": "#ffffff" }
Set TypingSpeed 45ms
Set Framerate 20
Set PlaybackSpeed 1.0

Hide
Type `export KINFOLD_DEMO_ROOT="$(mktemp -d /tmp/kinfold-demo.XXXXXX)" KINFOLD_DEMO_VERSION="${KINFOLD_DEMO_VERSION:-0.6.4}" && clear && exec "${KINFOLD_DEMO_BUN:-bun}" tools/demo.ts`
Enter
Sleep 2.5s

Type "handoff-setup"
Enter
Sleep 10s
Type "clear"
Enter
Sleep 1s
# The first line is typed off camera, so a page that shows only the first
# frame still says what this is.
Type "# Scripted agents, real Kinfold. In Claude Code:"
Enter
Sleep 300ms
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
