export const WRITE_FILE_NAME = 'write_file'
export const WRITE_FILE_DESCRIPTION = `Write a file inside the workspace; "content" is the full new content (without line-number prefixes). Overwrites existing files — read_file first if the file exists. Prefer edit_file for changes to existing files. The write is proposed as a diff and needs approval unless Accept Edits is on; rejected if the file has unsaved editor changes.`

export const EDIT_FILE_NAME = 'edit_file'
export const EDIT_FILE_DESCRIPTION = `Replace exact strings in a file; "path" is workspace-relative. Read the file first, match indentation exactly, and never include read_file's line-number prefixes. Fails if "old_string" is not unique — add context or set "replace_all": true. Shown as a diff needing approval unless Accept Edits is on.`

export const DELETE_FILE_NAME = 'delete_file'
export const DELETE_FILE_DESCRIPTION = `Delete a file from the workspace; "path" is workspace-relative. Destructive: needs explicit approval unless Accept Edits is on. Only delete when removal is explicitly required — don't clean up files you created in this turn (leave that to the user), and prefer edit_file/write_file for content changes.`
