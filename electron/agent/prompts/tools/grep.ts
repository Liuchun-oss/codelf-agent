export const GREP_NAME = 'grep'

export const GREP_DESCRIPTION = `Search file contents in the workspace. "query" is literal by default; set "regex": true for a regular expression, "caseSensitive": true for case-sensitive matching (default insensitive); "path" narrows to a subdirectory. Returns "path:line:column: preview", respects .gitignore, skips binary and very large files. Prefer this over shell grep/rg.`
