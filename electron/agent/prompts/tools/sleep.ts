export const SLEEP_NAME = 'Sleep'

export const SLEEP_DESCRIPTION = `Wait for "duration_ms" milliseconds (max 5 minutes); the user can interrupt it. Optional "reason" explains why the wait is useful. Use this instead of a shell sleep command. Don't sleep between commands that can run immediately, don't retry failing commands in a sleep loop, and for long-running commands prefer background tasks.`
