from __future__ import annotations

from dataclasses import dataclass
import html
import re
from typing import Any

from data_formulator.data_loader.external_data_loader import ConnectorParamError, SourceTableMissing
from data_formulator.errors import AppError, ErrorCode
from data_formulator.security.sanitize import sanitize_error_message

# The source still lists the table but cannot read it (dropped or renamed underneath).
_UNREADABLE_TABLE = re.compile(
    r"no such table|invalid object name|unknown table"
    r"|\b(?:relation|table|view|object)\b[^\n]{0,120}?(?:does not exist|doesn't exist|not found)",
    re.IGNORECASE,
)
_UNKNOWN_COLUMN = re.compile(
    r"""\b(?:unknown column|invalid column name|no such column:)\s+['"`]?([\w.]+)['"`]?"""
    r"""|\bcolumn\s+['"`]?([\w.]+)['"`]?\s+does not exist\b""",
    re.IGNORECASE,
)


def rejected_column(reason: str) -> str | None:
    match = _UNKNOWN_COLUMN.search(reason)
    return (match[1] or match[2]) if match else None


# Codes whose fixed message is too general to act on; the source's own reason is appended.
_REASON_CODES = {
    ErrorCode.ACCESS_DENIED,
    ErrorCode.DB_CONNECTION_FAILED,
    ErrorCode.DB_QUERY_ERROR,
    ErrorCode.DATA_LOAD_ERROR,
    ErrorCode.CONNECTOR_ERROR,
}


@dataclass(frozen=True)
class ConnectorErrorInfo:
    code: str
    message: str
    retry: bool = False
    detail: str = ""
    # The source's own explanation, sanitized; safe to show users and agents.
    reason: str = ""
    # "missing": gone; "unreadable": listed but cannot be read; "schema": check the rejected column.
    table_state: str = ""

    def to_app_error(self) -> AppError:
        return AppError(
            self.code,
            self.message,
            detail=self.detail or None,
            retry=self.retry,
            reason=self.reason or None,
        )

    def to_error_dict(self, *, include_detail: bool = False) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "code": self.code,
            "message": self.message,
            "retry": self.retry,
        }
        if self.reason:
            payload["reason"] = self.reason
        if include_detail and self.detail:
            payload["detail"] = self.detail
        return payload


def classify_connector_error(error: Exception, *, operation: str = "") -> ConnectorErrorInfo:
    """Map loader/connector failures to a small set of stable error codes, keeping the source's reason."""
    info = _classify(error, operation)
    if info.code not in _REASON_CODES:
        return info
    reason = source_reason(error)
    if not reason or reason == info.message:
        return info
    return ConnectorErrorInfo(info.code, f"{info.message}: {reason}", info.retry, info.detail, reason, info.table_state)


def source_reason(error: BaseException) -> str:
    """The first line of the error as the source worded it, sanitized for users and agents."""
    lines = str(error).strip().splitlines()
    if not lines:
        return ""
    # sanitize_error_message escapes HTML; the reason is shown as text, so undo the escaping.
    reason = html.unescape(sanitize_error_message(lines[0].strip()))
    return reason if len(reason) <= 300 else reason[:300] + "…"


def _classify(error: Exception, operation: str) -> ConnectorErrorInfo:
    chain = _exception_chain(error)
    raw_detail = "\n".join(str(exc) for exc in chain if str(exc))
    safe_detail = sanitize_error_message(raw_detail)
    text = raw_detail.lower()
    http_status = _http_status(chain)

    missing = next((exc for exc in chain if isinstance(exc, SourceTableMissing)), None)
    if missing is not None:
        reason = source_reason(missing) or "The table no longer exists in the data source."
        return ConnectorErrorInfo(
            ErrorCode.TABLE_NOT_FOUND,
            reason,
            detail=safe_detail,
            reason=reason,
            table_state="missing",
        )

    firewall_match = re.search(
        r"client with ip address ['\"]?([0-9a-f:.]+)['\"]? is not allowed to access the server",
        raw_detail,
        flags=re.IGNORECASE,
    )
    if firewall_match:
        client_ip = firewall_match.group(1)
        return ConnectorErrorInfo(
            ErrorCode.DB_FIREWALL_BLOCKED,
            f"Azure SQL blocked this network address ({client_ip}). Ask the "
            "database administrator to add this IP to the SQL server firewall, "
            "then try again.",
            detail=safe_detail,
        )

    if any(isinstance(exc, ConnectorParamError) for exc in chain):
        return ConnectorErrorInfo(
            ErrorCode.INVALID_REQUEST,
            safe_detail or "Invalid connector parameters",
            detail=safe_detail,
        )

    if http_status == 401 or _has_any(
        text,
        "unauthorized",
        "authentication failed",
        "login failed",
        "invalid api key",
        "invalid token",
        "missing access_token",
    ):
        return ConnectorErrorInfo(
            ErrorCode.CONNECTOR_AUTH_FAILED,
            "Data source authentication failed",
            detail=safe_detail,
        )

    if _has_any(text, "expired token", "token expired", "session expired", "expired credential"):
        return ConnectorErrorInfo(
            ErrorCode.AUTH_EXPIRED,
            "Data source authentication expired",
            detail=safe_detail,
        )

    if http_status == 403 or _has_any(text, "forbidden", "access denied", "permission denied", "not authorized"):
        return ConnectorErrorInfo(
            ErrorCode.ACCESS_DENIED,
            "Access denied",
            detail=safe_detail,
        )

    if (
        http_status in {408, 502, 503, 504}
        or any(isinstance(exc, TimeoutError) for exc in chain)
        or _has_any(text, "timeout", "timed out")
    ):
        return ConnectorErrorInfo(
            ErrorCode.DB_CONNECTION_FAILED,
            "Data source connection timed out",
            retry=True,
            detail=safe_detail,
        )

    if _has_any(
        text,
        "lost connection",
        "server has gone away",
        "connection reset",
        "connection refused",
        "failed to connect",
        "could not connect",
        "unreachable",
        "network",
        "socket",
        "dns",
        "name resolution",
        "resolve",
    ):
        return ConnectorErrorInfo(
            ErrorCode.DB_CONNECTION_FAILED,
            "Data source connection failed",
            retry=True,
            detail=safe_detail,
        )

    if rejected_column(source_reason(error)):
        return ConnectorErrorInfo(
            ErrorCode.DB_QUERY_ERROR, "Data source query failed", detail=safe_detail, table_state="schema",
        )

    if _UNREADABLE_TABLE.search(raw_detail):
        return ConnectorErrorInfo(
            ErrorCode.DB_QUERY_ERROR,
            "The data source could not read this table",
            detail=safe_detail,
            table_state="unreadable",
        )

    if _has_any(text, "required", "must be provided", "missing", "invalid identifier", "invalid request"):
        return ConnectorErrorInfo(
            ErrorCode.INVALID_REQUEST,
            safe_detail or "Invalid connector request",
            detail=safe_detail,
        )

    if _has_any(
        text,
        "syntax error",
        "sql error",
        "query failed",
        "database error",
        "invalid column",
        "unknown column",
        "relation does not exist",
        "table does not exist",
        "generic_db_engine_error",
    ):
        return ConnectorErrorInfo(
            ErrorCode.DB_QUERY_ERROR,
            "Data source query failed",
            detail=safe_detail,
        )

    if _has_any(
        text,
        "unsupported file type",
        "file not found",
        "no such file",
        "resource not found",
        "not found",
        "parse",
        "decode",
        "format",
        "bucket",
        "blob",
        "container",
    ):
        return ConnectorErrorInfo(
            ErrorCode.DATA_LOAD_ERROR,
            "Failed to load data from the data source",
            detail=safe_detail,
        )

    if operation in {"preview", "import", "refresh", "column_values"}:
        return ConnectorErrorInfo(
            ErrorCode.DATA_LOAD_ERROR,
            "Failed to load data from the data source",
            detail=safe_detail,
        )

    return ConnectorErrorInfo(
        ErrorCode.CONNECTOR_ERROR,
        "Data connector error",
        detail=safe_detail,
    )


def raise_connector_error(error: Exception, *, operation: str = "") -> None:
    raise classify_connector_error(error, operation=operation).to_app_error() from error


def _exception_chain(error: Exception) -> list[BaseException]:
    chain: list[BaseException] = []
    seen: set[int] = set()
    current: BaseException | None = error
    while current is not None and id(current) not in seen:
        chain.append(current)
        seen.add(id(current))
        current = current.__cause__ or current.__context__
    return chain


def _http_status(chain: list[BaseException]) -> int | None:
    for exc in chain:
        response = getattr(exc, "response", None)
        status = getattr(response, "status_code", None)
        if isinstance(status, int):
            return status
    return None


def _has_any(text: str, *needles: str) -> bool:
    return any(needle in text for needle in needles)
