# Changing the docs folder of a project

A file-backed note stores the real path of its file. A `docsFolderPath` identical to the stored one re-points nothing, so renaming a project touches no note. `PATCH /api/projects/:id` with another `docsFolderPath` aims each file-backed note at `<new folder>/<docs subfolder>/<same file name>`, also when its file is already somewhere inside the new folder (a parent or a child of the old one). A note already at that path stays; each other note that alone aims at a file no note holds is re-pointed and keeps its id and history. The daemon moves, copies and deletes no file.

If one of these notes has no usable file there, the change answers 409 `docs_folder_notes_unmatched` with the number of such notes, and writes nothing. Copy the content of the old docs folder into the new one, subfolders included (or rename the old folder to the new path), then send the change again. A file that leads outside the new folder through a link does not count.

## Limits

- A folder the project keeps, reached through a link or under another spelling, never refuses: a note without its file there stays where it is.
- Sending the same path re-points nothing, but still imports the files no note holds (a link aimed at another folder, files copied back).
- Only the existence of the file is checked. A different file with the same name becomes the body of the note as a `disk` revision, unless it is over 1 MiB, in which case the note keeps its body; the history of the note is kept.
- Notes left over from an older docs folder count too.
- A note is re-pointed only when it alone aims at its file. When another note holds that file, or two notes aim at it, these notes stay where they are and the change goes through. Nothing is deleted or moved; a note whose file is outside the new folder cannot be written. No action removes such a note. The daemon log gives the number of notes left, never their paths; the API response does not.
- A file that only notes in a disputed pair aim at is imported as one more note.
- A folder that another project already uses is refused with `docs_folder_already_used`.
