"""How much a model takes in (design-docs/63).

A model's input window comes from, in order: what a "too long" error said for it in this process (a
deployment can take less than the model's listed window), LiteLLM's model list, or DEFAULT_WINDOW. Requests are measured by the provider's reported input tokens where there are
any (see AnalystAgent._request_tokens), so the system prompt and tool definitions count too.
"""

from __future__ import annotations

import logging
import re

logger = logging.getLogger(__name__)

DEFAULT_WINDOW = 200_000
# Room kept for the reply (on models whose window holds both) and for estimates being off.
OUTPUT_RESERVE = 20_000
# Past this share of the budget a request is made smaller before it is sent.
FIT_SHARE = 0.9
_MIN_WINDOW = 16_000
_learned: dict[str, int] = {}
_STATED = re.compile(
    r"(?:context (?:window|length)|limit|maximum)[^0-9]{0,40}?(\d{1,3}(?:,\d{3})+|\d{4,})\s*tokens", re.IGNORECASE)


def window(model: str | None) -> int:
    model = model or ""
    if model in _learned:
        return _learned[model]
    listed = _listed_window(model)
    return listed if listed else DEFAULT_WINDOW


def _listed_window(model: str) -> int | None:
    try:
        import litellm
    except Exception:
        return None
    for name in dict.fromkeys([model, model.split("/", 1)[-1]]):
        try:
            tokens = litellm.get_model_info(name).get("max_input_tokens")
        except Exception:
            continue
        if isinstance(tokens, int) and tokens >= _MIN_WINDOW:
            return tokens
    return None


def budget(model: str | None) -> int:
    """The input tokens a request to ``model`` should stay under."""
    size = window(model)
    return size - min(OUTPUT_RESERVE, size // 10)


def learn(model: str | None, error: Exception, attempted: int | None = None) -> None:
    """Remember a smaller window for ``model`` from a "too long" error: the limit it states, or else a bit
    under the size of the request it refused."""
    text = str(error)
    stated = [int(match.replace(",", "")) for match in _STATED.findall(text)]
    limit = min(stated) if stated else (int(attempted * 0.9) if attempted else None)
    if limit is None or limit < _MIN_WINDOW or limit >= window(model):
        return
    _learned[model or ""] = limit
    logger.warning("Model %s takes at most about %d input tokens; requests are kept under that", model, limit)
