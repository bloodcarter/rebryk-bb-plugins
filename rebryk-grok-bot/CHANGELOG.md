# Changelog

Newest version first. [Releases](../README.md#releases) explains when a change
gets a new version. Each version is tagged `rebryk-grok-bot/v<version>`.

## 0.1.0 (2026-12-12)

- First release. Choose a Grok Bot in the model picker and return to its
  thread across devices. Move a draft within the same project or archive
  the thread to start fresh.
- Sync chat history and new text in both directions with a dedicated
  Cursor login. Use webhook routines for individual tasks.
- Show replies as formatted chat messages. Skip duplicate updates to
  recent messages and keep remote embeds inactive.
- Select threads with `@` or paste thread and message links across projects.
  Approve excerpts, memory summaries and questions to other agents per task.
  The plugin skips hidden BB reminders.
- Optionally let Grok search and read project threads and memory over MCP.
  Review requests to start an agent or send a finished result to a selected
  thread, even after the bot's initial reply.
