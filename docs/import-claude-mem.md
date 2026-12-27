# Bring your claude-mem memory

`kinfold import claude-mem` copies the memory [claude-mem](https://github.com/thedotmack/claude-mem) has on this computer into Kinfold's. It adds to the memory you have, and never changes claude-mem's database.

```sh
kinfold import claude-mem
```

## What happens

1. Kinfold finds claude-mem's database: in the folder `CLAUDE_MEM_DATA_DIR` names (in your environment or in claude-mem's `settings.json`), else in `~/.claude-mem`. To use another file, give its path: `kinfold import claude-mem /path/to/claude-mem.db`.
2. It shows which project each claude-mem project goes into, whether Kinfold knows that project already, and how much there is. Nothing has changed yet.
3. It asks. Without a terminal, pass `--yes`.
4. It stops the daemon and backs up the memory you have to `backups/` in the data folder. A store with nothing in it gets no backup.
5. It copies the sessions, prompts, memories and summaries, starts the daemon again, and prints what it added and what it left out, with the reason.

A database with 127,750 memories took 38 seconds in a Linux container on a Mac with 10 cores. Search by words finds the new memories at once. Search by meaning needs a vector for each one, which the daemon makes in the background; a history that large takes hours.

## What you get

- **Marked as claude-mem's.** Each imported memory names claude-mem as its writer and carries the evidence level `interpretation`, Kinfold's weakest, because Kinfold did not see the session itself. An imported memory never replaces one that a tool result or your own words back up.
- **Kinfold's own memory wins.** When both tools recorded a session, the one Kinfold made is kept and claude-mem's is left out. A project Kinfold knows keeps its name.
- **Secrets taken out first.** The text of each prompt, memory and summary passes the same [redaction](security-and-backups.md#security) as anything Kinfold captures, before it is stored. Text between `<private>` and `</private>` is left out.
- **Long texts are cut.** One text keeps its first 16,000 characters, as in anything Kinfold captures. The report counts the rows this touched.
- **Your retention applies.** Memories older than your [retention](how-it-works.md#data-control) keeps are left out.
- **What stays behind.** claude-mem's vectors, settings and cloud data are not copied.

## Run it again, or stop it

- Running it again adds only what claude-mem has recorded since. It never adds a memory twice, and one you purged from Kinfold stays gone.
- Ctrl+C stops it after the rows it is writing, and the daemon starts again. The same command goes on from there.
- If the computer goes down in the middle, the daemon stays stopped and `kinfold status` says so. Run the import again, or `kinfold install`, to start it.
- If claude-mem starts up while its database is being read, the import may stop and ask you to run it again.
- Each run writes a new backup. Delete the ones you no longer need; each is about the size of your store.

## Undo it

```sh
kinfold import claude-mem --undo
```

This removes what was imported. Everything Kinfold recorded itself stays, including anything it has added since to an imported session or project. An imported prompt that Kinfold has written a summary or a reply for stays with it.

## Change where a project goes

claude-mem files memory under a folder's name, and Kinfold under the git repo. When a folder is gone, Kinfold matches by name, and keeps the name as a project of its own when nothing matches. To change that, do it in two steps:

```sh
kinfold import claude-mem --plan mapping.json
# edit mapping.json: change "into", or set "skip" to true
kinfold import claude-mem --apply mapping.json
```

The file keeps working while claude-mem records more. A project it does not name is left out, and the report says so.

After an import, `kinfold project merge <old> <into>` joins two projects.

## Turn claude-mem off

With both running, each session is recorded twice and both add context to it. Once you have imported, and checked that search finds what you expect:

```sh
npx claude-mem uninstall
```

Kinfold never turns claude-mem off for you.

## Limits

- **Older claude-mem versions.** Databases from claude-mem 9 to 17 work. An older one is refused with a message that asks you to update claude-mem and start it once.
- **Central memory.** On a device that uses a [hub](central-hub.md), run the import on the hub.

[Back to the README](../README.md)
