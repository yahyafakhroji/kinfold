# One memory for all your devices

```mermaid
sequenceDiagram
    participant D as Device
    participant H as Hub
    D->>H: join with one-time code
    H-->>D: device key accepted
    D->>H: signed captures
    D->>H: signed recall query
    H-->>D: signed memories
```

If your machines are on one [Tailscale](https://tailscale.com) tailnet, one of them can hold the memory for all of them. Pick a machine that is usually on, such as a Mac mini, and make it the hub:

```sh
kinfold central serve
```

It shows a code, valid for 10 minutes and for one device, and the command to run on that device:

```sh
kinfold central join mini.tail1234.ts.net
```

The command asks for the code; in a script, pipe it in. The code is the only secret in pairing, so it is not part of the command line, where other programs on the device could read it.

![The hub shows a one-time code, the laptop joins by typing it, and the hub lists the laptop as paired](../assets/pair.gif)

From then on the device's agents capture into the hub's memory and recall from it. `kinfold central invite` on the hub gives a code for the next device. A fresh device can join while it installs with `kinfold install --central <hub>`.

- **Your projects when you join.** Joining copies each project the hub has never seen from the device's own memory: sessions, prompts and replies, observations and summaries.
  - The hub embeds the copied observations itself.
  - Recall records are not copied, so copied memories start at zero recalls on the hub's Memory page.
  - A project the hub already has keeps the hub's version.
  - Joining leaves the device's own memory as it was, and `kinfold central import --project <key>` copies a kept project in later, adding only what the hub doesn't have yet.
- **Project identity.** A project with a git remote is the same project on every device. A folder without one, such as `~/scratch`, belongs to the device it is on, so two devices' scratch folders never mix.
- **When the hub is away.** Captures wait on the device, which sends them when the hub is back. It tries again after 2 seconds, then less and less often, up to once a minute, and within 2 seconds of a prompt or `kinfold status` finding the hub answering. Recall says `kinfold · central memory unreachable; this prompt is saved and will be sent when it's back` instead of making the prompt wait.
- **What a device can do.** Read and capture: recall, search, MCP reads, and the dashboard's Sessions, Memory, Activity and Impact pages, all showing the hub's memory.
  - Anything that changes or removes stored memory runs on the hub only: remember, correct, pin, unpin, purge, retention, findings, backup, restore, encrypt, decrypt, rekey, key recover and observer settings.
  - `kinfold pause` stops only the device you run it on. The other devices keep saving and recalling.
  - A purge on the hub does not reach the memory a device kept from before it joined. To purge that too, run `kinfold central leave` on the device, then `kinfold purge`, then join again with a new code.
  - The device's dashboard shows those controls disabled and says to use the hub.
- **Where things run.** The device redacts and strips `<private>` before anything leaves it, and works out project keys itself. The hub runs the observer with its own settings, embeds recall queries, and never reads a device's files. Keys, recovery codes and provider keys stay on their own machine.
- **Versions.** The hub and its devices must run the same major.minor version. When they don't, recall says which side to update, and captures wait until they match.
- **Managing devices.** `kinfold central devices` lists them on the hub and `kinfold central remove <device>` revokes one at once, by its id or its name. When two devices share a name it removes neither and lists their ids.
  - `kinfold central leave` on a device returns it to its own memory; what it captured centrally stays on the hub.
  - `kinfold central serve --off` stops being the hub.
  - `kinfold status` shows which mode a machine is in, whether the hub answers and how many captures are waiting.

## How Kinfold keeps it private

- The hub listens on its Tailscale address only, on port 37812 (or the one `kinfold central serve --port <n>` sets), never on a LAN or public address.
- Only nodes owned by the hub's own Tailscale user can pair; shared-in and tagged nodes are refused.
- The hub answers only requests addressed to its own Tailscale address and port, and refuses any that a web page sent.
- Pairing proves the code on both sides without sending it, and gives the device its own Ed25519 key.
- The device signs every request with that key, the hub checks it against the node the device paired from, and the hub signs every answer.
- Tailscale encrypts the traffic. While it is down on a device, or runs there in userspace mode without a network interface of its own, the device sends nothing to the hub: captures wait, and recall says the hub is unreachable.

[Back to the README](../README.md)
