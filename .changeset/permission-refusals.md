---
'throng-mcp': minor
---

Refused permission requests are reported: every request the agent was refused (by `permission_answers: deny`, by `auto` with nobody to ask, or by a declined or unanswered question) appears in the result's `warnings` as `permission refused: <title> (<kind>)`, so the calling session sees what the agent wanted and can change course. See [DESIGN §5](https://github.com/Adibuer-lab/throng-mcp/blob/main/docs/DESIGN.md#5-permissions).
