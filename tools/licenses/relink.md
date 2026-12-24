## Rebuilding with changed LGPL libraries

The programs are built from these sources. Each repository below is Kinfold's copy of the upstream one, tagged `kinfold-bun-1.5.0` at the commit used.

| Source | Commit | Copy |
|---|---|---|
| Bun 1.5.0 | `9749a871ac9f4fec0bc51eea60116890314e5e37` | https://github.com/yahyafakhroji/bun |
| JavaScriptCore (WebKit) | `98ba5155977261a0fdb17431816ab17b7fff031b` | https://github.com/yahyafakhroji/WebKit |
| tinycc, plus `patches/tinycc/` in Bun | `05f0fafaa3be31e31d7b4b5c17dc60f62c991171` | https://github.com/yahyafakhroji/tinycc |

### Written offer of source

For three years from the day a Kinfold release is published, Kinfold's maintainer will give anyone who has that release the complete source code of JavaScriptCore and tinycc as built into it, with the source of Bun and of Kinfold needed to relink them, for no more than the cost of providing it. To ask, open an issue at https://github.com/yahyafakhroji/kinfold/issues.

### Steps

1. Set up what Bun needs to build itself, including the LLVM version it names: https://github.com/yahyafakhroji/bun/blob/kinfold-bun-1.5.0/CONTRIBUTING.md
2. Get Bun, and WebKit inside it:

   ```sh
   git clone --branch kinfold-bun-1.5.0 https://github.com/yahyafakhroji/bun
   cd bun
   git clone --branch kinfold-bun-1.5.0 https://github.com/yahyafakhroji/WebKit vendor/WebKit
   ```

3. Change JavaScriptCore in `vendor/WebKit`, then build:

   ```sh
   bun run build:release:local
   ```

   The new `bun` is in `build/release-local`. To change tinycc, edit `vendor/tinycc`, which the first build downloads, and build again.

4. Build Kinfold with that `bun`. Check out the tag of the release you have and follow "Build from source" (in its CONTRIBUTING.md, or its README in older releases), running the last step with the new program:

   ```sh
   /path/to/bun/build/release-local/bun tools/build-release.ts <target> <version>
   ```

   A compiled program carries the Bun that compiled it, so the result contains your changed libraries.
