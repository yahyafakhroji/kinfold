# The backup and recovery recording: `vhs assets/backup.tape`, run from the
# repository root, writes assets/backup.gif. It runs tools/demo.ts, whose header
# and assets/demo.tape explain the fake machines and the two variables.

Output assets/backup.gif

Set Shell "bash"
Set FontSize 14
Set Width 1280
Set Height 440
Set Padding 24
Set Theme "Catppuccin Mocha"
Set TypingSpeed 45ms
Set Framerate 20
Set PlaybackSpeed 1.0

Hide
Type `export KINFOLD_DEMO_ROOT="$(mktemp -d /tmp/kinfold-demo.XXXXXX)" KINFOLD_DEMO_VERSION="${KINFOLD_DEMO_VERSION:-0.6.3}" && clear && exec "${KINFOLD_DEMO_BUN:-bun}" tools/demo.ts`
Enter
Sleep 2.5s

Type "setup"
Enter
Sleep 8s
Type "clear"
Enter
Sleep 1s
Show

Sleep 500ms
Type "kinfold key show-recovery"
Sleep 400ms
Enter
Sleep 5s
Type "clear"
Enter
Sleep 300ms
Type "kinfold backup kinfold.kfb"
Sleep 400ms
Enter
Sleep 6s

# The new Mac: the backup file is copied over and Kinfold installed, off camera.
Hide
Type "new-mac"
Enter
Sleep 8s
Type "clear"
Enter
Sleep 1s
Show

Type "# On the new Mac: Kinfold is installed and the backup file is copied over."
Sleep 600ms
Enter
Sleep 800ms
Type "kinfold restore kinfold.kfb"
Sleep 400ms
Enter
Sleep 11s
