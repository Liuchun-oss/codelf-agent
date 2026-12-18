export const READ_FILE_NAME = 'read_file'

export const READ_FILE_DESCRIPTION = `Read a file (text or image) inside the workspace. "path" is workspace-relative or an absolute path inside the workspace. Optional "offset" (1-based start line) and "limit" (max lines) read a slice. Output uses "line<TAB>content" prefixes — never copy them into edit_file arguments. Images return their content directly. For directories use list_dir.`
