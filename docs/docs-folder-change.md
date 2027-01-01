# Changing the docs folder of a project

A file-backed note stores the real path of its file. `PATCH /api/projects/:id` with another `docsFolderPath` re-points each note whose file is outside the new folder to `<new folder>/<docs subfolder>/<same file name>`. The note keeps its id and history. The daemon moves, copies and deletes no file.

If one of these notes has no usable file there, the change answers 409 `docs_folder_notes_unmatched` with the number of such notes, and writes nothing. Copy the content of the old docs folder into the new one, subfolders included (or rename the old folder to the new path), then send the change again. A file that leads outside the new folder through a link does not count.

## Limits

- Only the existence of the file is checked. A different file with the same name becomes the body of the note as a `disk` revision; the history of the note is kept.
- Notes left over from an older docs folder count too.
- Two notes that point at the same file name in the same subfolder are refused.
- A folder that another project already uses is refused with `docs_folder_already_used`.
