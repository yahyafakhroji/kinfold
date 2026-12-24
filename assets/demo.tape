# The README's terminal recording: `vhs assets/demo.tape`, run from the
# repository root, writes assets/demo.gif.
#
# It shows a real install on a terminal (the wizard, the progress bar, the
# summary) and then `kinfold status`. A real install loads a LaunchAgent,
# writes Keychain entries and takes the daemon's port, and a throwaway HOME
# isolates none of those. So nothing here runs the installed program. The tape
# starts tools/demo.ts, a small shell that runs `kinfold install` and
# `kinfold status` in one process over the installer's test world:
#   - HOME and the memory folder are temp folders under a mktemp directory
#   - launchctl is scripted, and "loading" the service starts a daemon in the
#     same process on a free loopback port, never 37811
#   - the Keychain is an in-memory map
#   - `claude` and `opencode` are scripted commands that answer --version
#   - sqlite-vec is the pinned build, copied from .cache/vec0, so the install
#     downloads nothing; fetch it once with `bun tools/fetch-vec0.ts`
# tools/demo.ts refuses to start unless its world is under that mktemp
# directory, and it turns the daemon's update check off, so the recording
# reaches no network. Its header lists the three things it does for the camera.
#
# Two variables, so this file holds no local paths:
#   KINFOLD_DEMO_BUN=/path/to/bun        the pinned Bun (default: bun on PATH)
#   KINFOLD_DEMO_VERSION=0.4.0           the version the frames show

Output assets/demo.gif

Set Shell "bash"
Set FontSize 14
Set Width 1280
Set Height 1040
Set Padding 24
Set Theme { "name": "Kinfold", "background": "#151b23", "foreground": "#f0f6fc", "cursor": "#9d8bff", "selection": "#2f3742", "black": "#2f3742", "red": "#ff7b72", "green": "#7ee787", "yellow": "#e3b341", "blue": "#79c0ff", "magenta": "#9d8bff", "cyan": "#a5d6ff", "white": "#d1d9e0", "brightBlack": "#9198a1", "brightRed": "#ffa198", "brightGreen": "#7ee787", "brightYellow": "#e3b341", "brightBlue": "#79c0ff", "brightMagenta": "#b9acff", "brightCyan": "#a5d6ff", "brightWhite": "#ffffff" }
Set TypingSpeed 45ms
Set Framerate 20
Set PlaybackSpeed 1.0

Hide
Type `export KINFOLD_DEMO_ROOT="$(mktemp -d /tmp/kinfold-demo.XXXXXX)" KINFOLD_DEMO_VERSION="${KINFOLD_DEMO_VERSION:-0.6.4}" && clear && exec "${KINFOLD_DEMO_BUN:-bun}" tools/demo.ts`
Enter
Sleep 2.5s
# Typed off camera, so the first frame already shows the command.
Type "kinfold install"
Show
Sleep 600ms
Sleep 300ms
Enter

# Each step waits for its question, so a changed wizard stops the tape instead of
# getting the keys meant for another question. Every answer is the preselected one.
Wait+Screen@30s /◆  Memory folder/
Sleep 900ms
Enter
Wait+Screen@30s /◆  Which agents/
Sleep 2s
Enter
Wait+Screen@30s /◆  Summaries for Claude Code/
Sleep 900ms
Enter
Wait+Screen@30s /◆  Observer for claude-code/
Sleep 900ms
Enter
Wait+Screen@30s /◆  When [^\n]* is out of usage, Claude Code/
Sleep 900ms
Enter
Wait+Screen@30s /◆  Summaries for OpenCode/
Sleep 900ms
Enter
Wait+Screen@30s /◆  Observer for opencode/
Sleep 900ms
Enter
Wait+Screen@30s /◆  When [^\n]* is out of usage, OpenCode/
Sleep 900ms
Enter
Wait+Screen@30s /◆  Encrypt memory/
Sleep 900ms
Enter

# The recovery code is shown, and tools/demo.ts types its last two groups, since a
# tape cannot read the code off the screen.
Wait+Screen@30s /◆  Updates/
Sleep 1200ms
Enter
Wait+Screen@30s /◆  Run the impact test/
Sleep 900ms
Enter
Wait+Screen@30s /◆  Embeddings/
Sleep 900ms
Enter
Wait+Screen@30s /◆  Add kinfold to your PATH/
Sleep 900ms
Enter
Wait+Screen@30s /◆  Install with these choices/
Sleep 3s
Enter

Wait+Screen@60s /Check it in a new terminal/
Sleep 4s

Type "clear"
Enter
Sleep 300ms
Type "kinfold status"
Sleep 300ms
Enter
Wait+Screen@30s /Open the dashboard with/
Sleep 6s
