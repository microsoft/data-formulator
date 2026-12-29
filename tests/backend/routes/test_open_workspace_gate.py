from unittest.mock import MagicMock, patch

import pytest
from flask import Flask

from data_formulator.routes.tables import tables_bp

pytestmark = [pytest.mark.backend]


@pytest.fixture()
def app():
    from data_formulator.error_handler import register_error_handlers

    flask_app = Flask(__name__)
    flask_app.config["TESTING"] = True
    flask_app.config["CLI_ARGS"] = {}
    flask_app.register_blueprint(tables_bp)
    register_error_handlers(flask_app)
    return flask_app


def test_open_workspace_is_denied_outside_local_mode(app):
    with patch("data_formulator.routes.tables.is_local_mode", return_value=False), \
            patch("subprocess.Popen") as popen:
        response = app.test_client().post("/api/tables/open-workspace")
    assert response.status_code == 403
    popen.assert_not_called()


def test_open_workspace_opens_the_folder_in_local_mode(app, tmp_path):
    with patch("data_formulator.routes.tables.is_local_mode", return_value=True), \
            patch("data_formulator.datalake.workspace.get_data_formulator_home",
                  return_value=tmp_path), \
            patch("subprocess.Popen", return_value=MagicMock()) as popen:
        response = app.test_client().post("/api/tables/open-workspace")
    assert response.status_code == 200
    assert response.get_json()["data"]["path"] == str(tmp_path)
    popen.assert_called_once()
    assert popen.call_args.args[0][-1] == str(tmp_path)


def test_open_workspace_still_requires_the_local_backend(app, tmp_path):
    app.config["CLI_ARGS"] = {"workspace_backend": "azure_blob"}
    with patch("data_formulator.routes.tables.is_local_mode", return_value=True), \
            patch("subprocess.Popen") as popen:
        response = app.test_client().post("/api/tables/open-workspace")
    # Only auth errors use a non-200 status in this app's error
    # contract; other AppErrors arrive as a 200 error envelope.
    assert response.get_json()["error"]["code"] == "INVALID_REQUEST"
    popen.assert_not_called()
