# The pairing recording: `vhs assets/pair.tape`, run from the repository root,
# writes assets/pair.gif. It runs tools/demo.ts, whose header and assets/demo.tape
# explain the fake machines and the two variables.

Output assets/pair.gif

Set Shell "bash"
Set FontSize 14
Set Width 1280
Set Height 560
Set Padding 24
Set Theme "Catppuccin Mocha"
Set TypingSpeed 45ms
Set Framerate 20
Set PlaybackSpeed 1.0

Hide
Type `export KINFOLD_DEMO_ROOT="$(mktemp -d /tmp/kinfold-demo.XXXXXX)" KINFOLD_DEMO_VERSION="${KINFOLD_DEMO_VERSION:-0.6.3}" && clear && exec "${KINFOLD_DEMO_BUN:-bun}" tools/demo.ts`
Enter
Sleep 2.5s

Type "pair-setup"
Enter
Sleep 10s
Type "clear"
Enter
Sleep 1s
Show

Sleep 500ms
Type "# mini is usually on, so it becomes the hub."
Enter
Sleep 600ms
Type "kinfold central serve"
Sleep 400ms
Enter
Wait+Screen@30s /On the device: kinfold central join/
Sleep 5s

Hide
Type "laptop"
Enter
Sleep 1s
Show

Type "# On the laptop, on the same tailnet:"
Enter
Sleep 600ms
Type "kinfold central join mini.tail1234.ts.net"
Sleep 400ms
Enter
Wait+Screen@60s /to use central memory/
Sleep 5s

Hide
Type "mini"
Enter
Sleep 1s
Show

Type "kinfold central devices"
Sleep 400ms
Enter
Wait+Screen@30s /paired 20/
Sleep 6s
