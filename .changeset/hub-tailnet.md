---
"kinfold": patch
---

BREAKING: A device sends nothing to its hub while Tailscale is down on that device. Captures wait and recall says the hub is unreachable. `kinfold central join` says that Tailscale is not up.

Before, the device called the hub's address anyway, over whatever network it was on. Kinfold looks for Tailscale's address on the device's own network interfaces. A device that runs Tailscale in userspace mode, or reaches the tailnet only through its host as a container or virtual machine can, has no such interface and can no longer use the hub. Run Tailscale on the device itself, with its network interface.

Also: the hub refuses requests sent by web pages or addressed to another name; a device whose hub does not take its captures waits longer between tries, up to a minute, and sends as soon as a prompt or `kinfold status` finds the hub answering.
