# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""``fetch_url`` — one guarded server-side GET of a public web page or data file.

The analyst's sandbox has no network access by design, and the terminal
and browser routes are gated to single-user local mode, so a hosted
agent otherwise has no way to fetch web data at all. This skill's tool
fetches in the server instead, under the SSRF policy the rest of the
app already enforces (see the sibling ``policy`` and ``fetcher``
modules). It is an inspection tool — it reads, it never commits
anything — and every failure comes back as an observation describing
what went wrong, so the agent can pick another route.
"""

from __future__ import annotations

from typing import Any, Generator

from data_formulator.analyst.skills.base import Event, SkillContext, ToolResult
from data_formulator.analyst.skills.web_fetch.fetcher import FetchError, fetch, format_result


class WebFetchSkill:
    def handle_tool(
        self,
        name: str,
        args: dict[str, Any],
        ctx: SkillContext,
    ) -> ToolResult:
        if name != "fetch_url":
            return ToolResult(text=f"web_fetch has no tool '{name}'.")
        url = str(args.get("url") or "").strip()
        if not url:
            return ToolResult(
                text="fetch_url needs a url: an http or https address to fetch."
            )
        from data_formulator.auth.identity import is_local_mode

        try:
            result = fetch(url, local_mode=is_local_mode())
        except FetchError as exc:
            return ToolResult(text=f"fetch_url failed: {exc}")
        return ToolResult(text=format_result(result))

    def handle_action(
        self,
        action: str,
        spec: dict[str, Any],
        ctx: SkillContext,
    ) -> Generator[Event, None, str | None]:
        yield {"type": "error", "message": f"web_fetch has no action '{action}'."}
        return f"web_fetch has no action '{action}'."


def get_skill() -> WebFetchSkill:
    return WebFetchSkill()
