# Changing the docs folder of a project

A file-backed note stores the real path of its file. A `docsFolderPath` identical to the stored one re-points nothing, so renaming a project touches no note. Sending the identical path still imports the files no note holds (a link aimed at another folder, files copied back). `PATCH /api/projects/:id` with another `docsFolderPath` aims each file-backed note at `<new folder>/<docs subfolder>/<same file name>`, also when its file is already somewhere inside the new folder (a parent or a child of the old one). A note already at that path stays; the others are re-pointed, within the limits below, and keep their id and history. The daemon moves, copies and deletes no file.

If one of these notes has no usable file there, the change answers 409 `docs_folder_notes_unmatched` with the number of such notes, and writes nothing. Copy the content of the old docs folder into the new one, subfolders included (or rename the old folder to the new path), then send the change again. A file that leads outside the new folder through a link does not count.

## Limits

- A folder the project keeps, reached through a link or under another spelling, is never refused for notes without a file there: they stay where they are.
- Only the existence of the file is checked. A different file with the same name becomes the body of the note as a `disk` revision, unless it is over 1 MiB, in which case the note keeps its body; the history of the note is kept.
- Notes left over from an older docs folder count too.
- A note is re-pointed only to a file no note holds. When several notes aim at one such file, the one that is under the current docs folder of the project is re-pointed; with none or several under it, none is. A note is under the folder when the real path of its file is; a note whose file is a dead link is not under it, nor is a note whose path cannot be read. Only when nothing is left at the path of the note are the stored paths compared, so a folder stored through a link or under another spelling then counts no note.
- The notes left stay where they are and the change goes through. Nothing is deleted or moved; a note whose file is outside the new folder cannot be written. Two live notes that aim at one file stay that way: no action yet detaches or removes a file-backed note. The daemon log gives the number of notes left, never their paths; the API response does not.
- A file that no note holds and that none of the notes aiming at it receives is imported like any other file of the folder.
- A folder that another project already uses is refused with `docs_folder_already_used`.
