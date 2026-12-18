export const TODO_WRITE_NAME = 'TodoWrite'

export const TODO_WRITE_DESCRIPTION = `Create or replace the session todo list ("todos": [{id, content, status}]). Use for multi-step tasks, careful planning, or user-requested tracking; skip for trivial or purely conversational requests. Status is pending, in_progress, or completed, with at most one in_progress. Each call replaces the whole list, so include all current items, and only mark an item completed when it is truly done.`
