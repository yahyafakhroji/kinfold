---
"kinfold": patch
---

Fix delete buttons on the dashboard that could act on the wrong record or project, a Backup page that lost sight of a running restore, and removed records that stayed on screen.

- A double click on "Remove the record" of a leak finding no longer confirms itself. Opening another memory starts Forget from its first step again.
- The preview of what a removal would delete is shown only for the project and agent you asked about.
- The Backup page follows a restore after a reload, keeps going through a short loss of contact, and holds its buttons until the restore ends.
- After you remove memory, every page asks for its records again.
- A list link to a page that no longer exists opens the last page.
- Closing the side panel puts the keyboard back on the row you opened, and the list stays readable beside the panel.
- Hidden and direction-changing characters in stored text can no longer rearrange what stands around them.

Also: the list of a provider's models is answered only to the dashboard's own page.
