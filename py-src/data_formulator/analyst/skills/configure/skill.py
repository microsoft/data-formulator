"""Configure skill — set up and manage Data Formulator on the user's behalf.

Read-only inspection tools gather the current setup. Connections, MCP servers and
workflows are setup files the agent writes with the file tools (``setup_files.py``,
design-docs/82); the session panel is the one form action (``forms.py``).
"""

from __future__ import annotations

import json
from typing import Any, Callable, Generator

from data_formulator.analyst.skills.base import Event, SkillContext, ToolResult

from . import connections, mcp, sessions

_TOOLS: dict[str, Callable[[dict[str, Any], SkillContext], dict[str, Any]]] = {
    "list_connectors": lambda args, ctx: connections.list_connectors(args),
    "list_sessions": sessions.list_sessions,
    "list_mcp_servers": mcp.list_mcp_servers,
}

_ACTIONS: dict[str, Callable[[dict[str, Any], SkillContext], Generator[Event, None, str | None]]] = {
    "propose_session_changes": sessions.propose_session_changes,
}


class ConfigureSkill:
    def handle_tool(self, name: str, args: dict[str, Any], ctx: SkillContext) -> ToolResult:
        handler = _TOOLS.get(name)
        if handler is None:
            result: dict[str, Any] = {"error": f"configure has no tool '{name}'."}
        else:
            try:
                result = handler(args or {}, ctx)
            except ValueError as exc:
                result = {"error": str(exc)}
        return ToolResult(text=json.dumps(result, ensure_ascii=False, default=str))

    def handle_action(self, action: str, spec: dict[str, Any], ctx: SkillContext) -> Generator[Event, None, str | None]:
        handler = _ACTIONS.get(action)
        if handler is None:
            message = f"configure has no action '{action}'."
            yield {"type": "error", "message": message, "message_code": "agent.unknownAction"}
            return message
        try:
            return (yield from handler(spec or {}, ctx))
        except ValueError as exc:
            return f"{action} failed: {exc}"


def get_skill() -> ConfigureSkill:
    return ConfigureSkill()
