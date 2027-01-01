# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Tests for the unified error handler (error_handler.py).

Covers three layers:
1. ``classify_and_wrap_llm_error`` — LLM exception → AppError with correct code
2. ``stream_error_event`` — AppError → valid NDJSON error line
3. ``register_error_handlers`` — Flask global handlers return unified JSON
"""
from __future__ import annotations

import json

import flask
import pytest

from data_formulator.errors import AppError, ErrorCode

pytestmark = [pytest.mark.backend]


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------

@pytest.fixture()
def app():
    """Minimal Flask app with error handlers registered."""
    test_app = flask.Flask(__name__)
    test_app.config["TESTING"] = True

    from data_formulator.error_handler import register_error_handlers
    register_error_handlers(test_app)

    @test_app.route("/raise-app-error")
    def raise_app_error():
        raise AppError(
            ErrorCode.TABLE_NOT_FOUND, "Table not found",
            status_code=404,
        )

    @test_app.route("/raise-app-error-retryable")
    def raise_app_error_retryable():
        raise AppError(
            ErrorCode.LLM_RATE_LIMIT, "Rate limited",
            status_code=429, retry=True, detail="retry-after: 30",
        )

    @test_app.route("/raise-unexpected")
    def raise_unexpected():
        raise RuntimeError("something broke")

    @test_app.route("/api/missing-resource")
    def missing():
        flask.abort(404)

    return test_app


@pytest.fixture()
def client(app):
    return app.test_client()


# ---------------------------------------------------------------------------
# classify_and_wrap_llm_error
# ---------------------------------------------------------------------------

class TestClassifyAndWrapLlmError:

    @pytest.fixture(autouse=True)
    def _import(self):
        from data_formulator.error_handler import classify_and_wrap_llm_error
        self.classify = classify_and_wrap_llm_error

    def test_auth_error(self) -> None:
        exc = Exception("Error code: 401 - Unauthorized, invalid api key")
        result = self.classify(exc)
        assert isinstance(result, AppError)
        assert result.code == ErrorCode.LLM_AUTH_FAILED
        assert result.retry is False

    def test_rate_limit(self) -> None:
        exc = Exception("Error code: 429 - Rate limit exceeded")
        result = self.classify(exc)
        assert result.code == ErrorCode.LLM_RATE_LIMIT
        assert result.retry is True

    def test_context_too_long(self) -> None:
        exc = Exception("This model's maximum context length is 128000 tokens")
        result = self.classify(exc)
        assert result.code == ErrorCode.LLM_CONTEXT_TOO_LONG

    @pytest.mark.parametrize("text", [
        # Gemini
        "Unable to submit request because the input token count is 131335 but model only supports up to 131072.",
        "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).",
        # Qwen (DashScope)
        "<400> InternalError.Algo.InvalidParameter: Range of input length should be [1, 129024]",
        # GLM (Z.ai, BigModel), code 1261
        "Prompt exceeds max length",
        "Prompt too long",
        # GitHub Copilot
        "prompt token count of 131835 exceeds the limit of 128000",
        # llama.cpp
        "request (518 tokens) exceeds the available context size (512 tokens), try increasing it",
        # Bedrock
        "Input is too long for requested model",
        # xAI
        "This model's maximum prompt length is 131072 but the request contains 540312 tokens.",
    ])
    def test_context_too_long_in_each_providers_words(self, text) -> None:
        result = self.classify(Exception(text))
        assert result.code == ErrorCode.LLM_CONTEXT_TOO_LONG
        assert result.message.startswith("Input too long")

    @pytest.mark.parametrize("text", [
        "This model's maximum context length is 128000 tokens. However, your messages resulted in 140123 tokens.",
        "prompt is too long: 214013 tokens > 200000 maximum",
        "This model's maximum context length is 131072 tokens. However, you requested 142957 tokens.",
    ])
    def test_a_token_count_is_not_read_as_a_status_code(self, text) -> None:
        """140123 and 214013 contain 401; 142957 contains 429."""
        result = self.classify(Exception(text))
        assert result.code == ErrorCode.LLM_CONTEXT_TOO_LONG
        assert result.message.startswith("Input too long")

    @pytest.mark.parametrize("text", [
        "The model stopped after 540312 tokens",
        "The model stopped after 140012 tokens",
    ])
    def test_a_token_count_is_not_read_as_access_denied_or_a_bad_request(self, text) -> None:
        """540312 contains 403; 140012 contains 400."""
        result = self.classify(Exception(text))
        assert result.code == ErrorCode.LLM_UNKNOWN_ERROR
        assert result.message == "Model request failed"

    @pytest.mark.parametrize("text", [
        "<400> InternalError.Algo.InvalidParameter: Range of top_p should be (0.0, 1.0]",
        "Range of n should be [1, 4]",
    ])
    def test_other_parameter_errors_are_not_too_long(self, text) -> None:
        assert self.classify(Exception(text)).code == ErrorCode.LLM_UNKNOWN_ERROR

    def test_model_not_found(self) -> None:
        exc = Exception("The model 'gpt-99' does not exist")
        result = self.classify(exc)
        assert result.code == ErrorCode.LLM_MODEL_NOT_FOUND

    def test_timeout(self) -> None:
        exc = Exception("Connection timed out after 30s")
        result = self.classify(exc)
        assert result.code == ErrorCode.LLM_TIMEOUT
        assert result.retry is True

    def test_service_error_502(self) -> None:
        exc = Exception("502 Bad Gateway")
        result = self.classify(exc)
        assert result.code == ErrorCode.LLM_SERVICE_ERROR
        assert result.retry is True

    def test_content_filter(self) -> None:
        exc = Exception("The response was filtered due to content_filter policy")
        result = self.classify(exc)
        assert result.code == ErrorCode.LLM_CONTENT_FILTERED

    def test_access_denied(self) -> None:
        exc = Exception("403 Forbidden: access denied to this resource")
        result = self.classify(exc)
        assert result.code == ErrorCode.ACCESS_DENIED

    def test_bad_request(self) -> None:
        exc = Exception("400 Bad request - malformed JSON body")
        result = self.classify(exc)
        assert result.code == ErrorCode.LLM_UNKNOWN_ERROR  # 400 is ambiguous, falls to unknown

    def test_unknown_error(self) -> None:
        exc = Exception("Some completely unknown error xyz")
        result = self.classify(exc)
        assert result.code == ErrorCode.LLM_UNKNOWN_ERROR
        assert result.retry is False

    def test_message_never_contains_original_exception(self) -> None:
        secret = "api_key=sk-secret-12345-password"
        exc = Exception(f"Auth failure: {secret}")
        result = self.classify(exc)
        assert secret not in result.message
        assert "sk-secret" not in result.message

    def test_detail_contains_original_for_logging(self) -> None:
        exc = Exception("timeout connecting to endpoint")
        result = self.classify(exc)
        assert result.detail is not None
        assert "timeout" in result.detail


# ---------------------------------------------------------------------------
# stream_error_event
# ---------------------------------------------------------------------------

class TestStreamErrorEvent:

    @pytest.fixture(autouse=True)
    def _import(self, app):
        from data_formulator.error_handler import stream_error_event
        self.stream_error_event = stream_error_event
        self.app = app

    def test_output_is_valid_ndjson_line(self) -> None:
        with self.app.app_context():
            err = AppError(ErrorCode.TABLE_NOT_FOUND, "not found", status_code=404)
            line = self.stream_error_event(err)
            assert line.endswith("\n")
            assert "\n" not in line.rstrip("\n")
            parsed = json.loads(line)
            assert parsed["type"] == "error"

    def test_error_structure(self) -> None:
        with self.app.app_context():
            err = AppError(ErrorCode.LLM_RATE_LIMIT, "slow down", retry=True)
            parsed = json.loads(self.stream_error_event(err))
            assert parsed["error"]["code"] == "LLM_RATE_LIMIT"
            assert parsed["error"]["message"] == "slow down"
            assert parsed["error"]["retry"] is True

    def test_token_absent_from_error_event(self) -> None:
        with self.app.app_context():
            err = AppError(ErrorCode.INTERNAL_ERROR, "oops")
            parsed = json.loads(self.stream_error_event(err))
            assert "token" not in parsed

    def test_raw_exception_wrapped(self) -> None:
        with self.app.app_context():
            line = self.stream_error_event(ValueError("db cursor broken"))
            parsed = json.loads(line)
            assert parsed["type"] == "error"
            assert parsed["error"]["code"] == ErrorCode.INTERNAL_ERROR
            assert "db cursor broken" not in parsed["error"]["message"]


# ---------------------------------------------------------------------------
# register_error_handlers — Flask integration
# ---------------------------------------------------------------------------

class TestRegisterErrorHandlers:

    def test_app_error_returns_200_with_error_body(self, client) -> None:
        resp = client.get("/raise-app-error")
        assert resp.status_code == 200
        data = resp.get_json()
        assert data["status"] == "error"
        assert data["error"]["code"] == "TABLE_NOT_FOUND"
        assert data["error"]["message"] == "Table not found"
        assert data["error"]["retry"] is False
        assert data["error"]["request_id"] == resp.headers["X-Request-Id"]

    def test_app_error_retryable(self, client) -> None:
        resp = client.get("/raise-app-error-retryable")
        assert resp.status_code == 200
        data = resp.get_json()
        assert data["error"]["retry"] is True
        assert "detail" not in data["error"]  # not debug mode

    def test_app_error_debug_mode_includes_detail(self, app) -> None:
        app.debug = True
        with app.test_client() as c:
            resp = c.get("/raise-app-error-retryable")
            data = resp.get_json()
            assert data["error"]["detail"] == "retry-after: 30"

    def test_unexpected_error_returns_500(self, client) -> None:
        resp = client.get("/raise-unexpected")
        assert resp.status_code == 500
        data = resp.get_json()
        assert data["status"] == "error"
        assert data["error"]["code"] == ErrorCode.INTERNAL_ERROR
        assert "broke" not in data["error"]["message"]
        assert data["error"]["request_id"] == resp.headers["X-Request-Id"]

    def test_unexpected_error_debug_includes_safe_detail(self, app) -> None:
        app.debug = True
        with app.test_client() as c:
            resp = c.get("/raise-unexpected")
            data = resp.get_json()
            assert "detail" in data["error"]
            assert data["error"]["detail"] == (
                "Unexpected server error. "
                f"Use request_id={data['error']['request_id']} to find full details in server logs."
            )
            assert "RuntimeError" not in data["error"]["detail"]
            assert "something broke" not in data["error"]["detail"]
            assert "Traceback" not in data["error"]["detail"]

    def test_413_returns_unified_format(self, app) -> None:
        @app.route("/api/upload", methods=["POST"])
        def upload():
            _ = flask.request.get_data()
            return "ok"

        app.config["MAX_CONTENT_LENGTH"] = 1
        with app.test_client() as c:
            resp = c.post("/api/upload", data=b"x" * 10,
                          content_type="application/octet-stream")
            assert resp.status_code == 413
            data = resp.get_json()
            assert data["status"] == "error"
            assert data["error"]["code"] == ErrorCode.FILE_TOO_LARGE
            assert data["error"]["request_id"] == resp.headers["X-Request-Id"]

    def test_wrong_method_preserves_405_and_allow_header(self, client) -> None:
        resp = client.post("/raise-unexpected")
        assert resp.status_code == 405
        assert "GET" in resp.allow and "POST" not in resp.allow
        error = resp.get_json()["error"]
        assert error["code"] == "METHOD_NOT_ALLOWED"
        assert error["request_id"] == resp.headers["X-Request-Id"]
        assert error["retry"] is False

    def test_api_404_returns_json(self, client) -> None:
        resp = client.get("/api/nonexistent-route")
        assert resp.status_code == 404
        data = resp.get_json()
        assert data["status"] == "error"
        assert data["error"]["code"] == "NOT_FOUND"
        assert data["error"]["request_id"] == resp.headers["X-Request-Id"]


# ---------------------------------------------------------------------------
# Request ID middleware
# ---------------------------------------------------------------------------

class TestRequestIdMiddleware:

    def test_client_provided_request_id_is_echoed(self, client) -> None:
        resp = client.get("/raise-app-error", headers={"X-Request-Id": "my-trace-123"})
        assert resp.headers["X-Request-Id"] == "my-trace-123"
        assert resp.get_json()["error"]["request_id"] == "my-trace-123"

    def test_request_id_is_uuid_when_not_provided(self, client) -> None:
        resp = client.get("/raise-app-error")
        rid = resp.headers["X-Request-Id"]
        parts = rid.split("-")
        assert len(parts) == 5  # UUID4 format: 8-4-4-4-12


# ---------------------------------------------------------------------------
# stream_warning_event
# ---------------------------------------------------------------------------

class TestStreamWarningEvent:

    @pytest.fixture(autouse=True)
    def _import(self):
        from data_formulator.error_handler import stream_warning_event
        self.stream_warning_event = stream_warning_event

    def test_output_is_valid_ndjson_line(self) -> None:
        line = self.stream_warning_event("table unavailable")
        assert line.endswith("\n")
        assert "\n" not in line.rstrip("\n")
        parsed = json.loads(line)
        assert parsed["type"] == "warning"

    def test_warning_structure(self) -> None:
        parsed = json.loads(self.stream_warning_event("table unavailable"))
        assert parsed["warning"]["message"] == "table unavailable"
        assert "detail" not in parsed["warning"]

    def test_detail_included(self) -> None:
        parsed = json.loads(
            self.stream_warning_event("table unavailable", detail="FileNotFoundError")
        )
        assert parsed["warning"]["detail"] == "FileNotFoundError"

    def test_message_code_included(self) -> None:
        parsed = json.loads(
            self.stream_warning_event("table unavailable", message_code="TABLE_READ_FAILED")
        )
        assert parsed["warning"]["message_code"] == "TABLE_READ_FAILED"


# ---------------------------------------------------------------------------
# collect_stream_warning / flush_stream_warnings
# ---------------------------------------------------------------------------

class TestCollectAndFlushStreamWarnings:

    @pytest.fixture(autouse=True)
    def _import(self, app):
        from data_formulator.error_handler import (
            collect_stream_warning,
            flush_stream_warnings,
        )
        self.collect = collect_stream_warning
        self.flush = flush_stream_warnings
        self.app = app

    def test_no_warnings_returns_empty(self) -> None:
        with self.app.test_request_context("/"):
            assert self.flush() == []

    def test_collect_then_flush(self) -> None:
        with self.app.test_request_context("/"):
            self.collect("warn 1")
            self.collect("warn 2", detail="extra")
            lines = self.flush()
            assert len(lines) == 2
            p1 = json.loads(lines[0])
            assert p1["type"] == "warning"
            assert p1["warning"]["message"] == "warn 1"
            p2 = json.loads(lines[1])
            assert p2["warning"]["detail"] == "extra"

    def test_flush_clears_accumulator(self) -> None:
        with self.app.test_request_context("/"):
            self.collect("x")
            self.flush()
            assert self.flush() == []

    def test_outside_request_context_is_noop(self) -> None:
        self.collect("should not crash")
        assert self.flush() == []


# ---------------------------------------------------------------------------
# json_ok — success response helper
# ---------------------------------------------------------------------------

class TestJsonOk:

    @pytest.fixture(autouse=True)
    def _import(self, app):
        from data_formulator.error_handler import json_ok
        self.json_ok = json_ok
        self.app = app

    def test_basic_success(self) -> None:
        with self.app.test_request_context("/"):
            resp, status = self.json_ok({"tables": ["a", "b"]})
            body = resp.get_json()
            assert status == 200
            assert body["status"] == "success"
            assert body["data"] == {"tables": ["a", "b"]}

    def test_none_data(self) -> None:
        with self.app.test_request_context("/"):
            resp, status = self.json_ok()
            body = resp.get_json()
            assert status == 200
            assert body["data"] is None

    def test_custom_status_code(self) -> None:
        with self.app.test_request_context("/"):
            resp, status = self.json_ok({"id": 1}, status_code=201)
            assert status == 201

    def test_top_level_body_is_strict(self) -> None:
        with self.app.test_request_context("/"):
            resp, status = self.json_ok({"x": 1})
            body = resp.get_json()
            assert set(body.keys()) == {"status", "data"}
            assert body["data"] == {"x": 1}


# ---------------------------------------------------------------------------
# stream_preflight_error — streaming pre-check helper
# ---------------------------------------------------------------------------

class TestStreamPreflightError:

    @pytest.fixture(autouse=True)
    def _import(self, app):
        from data_formulator.error_handler import stream_preflight_error
        self.stream_preflight_error = stream_preflight_error
        self.app = app

    def test_always_returns_http_200(self) -> None:
        with self.app.test_request_context("/"):
            err = AppError(ErrorCode.INVALID_REQUEST, "Bad input")
            resp, status = self.stream_preflight_error(err)
            assert status == 200

    def test_error_envelope_structure(self) -> None:
        with self.app.test_request_context("/"):
            err = AppError(ErrorCode.VALIDATION_ERROR, "Missing field")
            resp, _ = self.stream_preflight_error(err)
            body = resp.get_json()
            assert body["status"] == "error"
            assert body["error"]["code"] == "VALIDATION_ERROR"
            assert body["error"]["message"] == "Missing field"
            assert body["error"]["retry"] is False

    def test_content_type_is_json_not_ndjson(self) -> None:
        with self.app.test_request_context("/"):
            err = AppError(ErrorCode.INVALID_REQUEST, "oops")
            resp, _ = self.stream_preflight_error(err)
            assert "application/json" in resp.content_type

    def test_debug_mode_includes_detail(self) -> None:
        self.app.debug = True
        with self.app.test_request_context("/"):
            err = AppError(ErrorCode.INTERNAL_ERROR, "Oops", detail="stack trace")
            resp, _ = self.stream_preflight_error(err)
            body = resp.get_json()
            assert body["error"]["detail"] == "stack trace"
        self.app.debug = False


# ---------------------------------------------------------------------------
# ERROR_CODE_HTTP_STATUS mapping completeness
# ---------------------------------------------------------------------------

class TestErrorCodeHttpStatusMapping:

    def test_auth_http_statuses_are_valid(self) -> None:
        from data_formulator.errors import ERROR_CODE_HTTP_STATUS
        for code, status in ERROR_CODE_HTTP_STATUS.items():
            assert status in (401, 403), (
                f"{code} has unexpected HTTP status {status}; "
                "only auth codes should be non-200"
            )

    def test_non_auth_app_error_returns_200(self) -> None:
        err = AppError(ErrorCode.TABLE_NOT_FOUND, "not found")
        assert err.get_http_status() == 200

    def test_auth_app_error_returns_non_200(self) -> None:
        err = AppError(ErrorCode.ACCESS_DENIED, "forbidden")
        assert err.get_http_status() == 403

    def test_unknown_code_defaults_to_200(self) -> None:
        err = AppError("CUSTOM_CODE", "custom", status_code=418)
        assert err.get_http_status() == 200
