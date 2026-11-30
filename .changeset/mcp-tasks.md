---
'throng-mcp': minor
---

MCP tasks: on MCP protocol revision 2026-07-28, a client that supports the Tasks extension (`io.modelcontextprotocol/tasks`) gets `run_thronglet`, `send_message` and `wait_thronglet` back as a task at once and follows the turn through `tasks/get`, instead of holding the call open for the whole turn. A permission question with `permission_answers: elicit` or `auto` arrives as an input request of the task when the client supports form elicitation. Clients on earlier protocol revisions work as before. On 2026-07-28 a permission question reaches the human only through a task: without one, `elicit` fails with `elicitation_unsupported` and `auto` answers `deny`. The bundled MCP SDK is now `@modelcontextprotocol/server` 2.4.0. See [DESIGN §3.9](https://github.com/Adibuer-lab/throng-mcp/blob/main/docs/DESIGN.md#39-mcp-tasks-protocol-revision-2026-07-28).
