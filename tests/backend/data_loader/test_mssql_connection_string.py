from unittest.mock import MagicMock, patch

import pytest

from data_formulator.data_loader.mssql_data_loader import MSSQLDataLoader

pytestmark = [pytest.mark.backend]

_BASE = {"server": "localhost", "port": "1433", "user": "sa", "password": "pass"}


def _connect_string(params):
    with patch(
        "data_formulator.data_loader.mssql_data_loader.mssql_python.connect"
    ) as mock_connect:
        mock_connect.return_value = MagicMock()
        MSSQLDataLoader(params)
        return mock_connect.call_args.args[0]


def _rejected(params):
    with patch(
        "data_formulator.data_loader.mssql_data_loader.mssql_python.connect"
    ) as mock_connect:
        with pytest.raises(ValueError):
            MSSQLDataLoader(params)
        mock_connect.assert_not_called()


def test_plain_parameters_build_the_usual_connection_string():
    conn_str = _connect_string({**_BASE, "database": "appdb"})
    assert conn_str == (
        "SERVER=localhost,1433;DATABASE=appdb;Encrypt=yes;"
        "TrustServerCertificate=no;Authentication=SqlPassword;UID=sa;PWD=pass;")


def test_database_cannot_override_encrypt():
    _rejected({**_BASE, "database": "master;Encrypt=no;TrustServerCertificate=yes"})


def test_server_cannot_inject_keys():
    _rejected({**_BASE, "server": "host;Encrypt=no"})


def test_user_cannot_inject_keys():
    _rejected({**_BASE, "user": "sa;TrustServerCertificate=yes"})


def test_encrypt_cannot_inject_keys():
    _rejected({**_BASE, "encrypt": "yes;TrustServerCertificate=yes"})


def test_port_must_be_a_plain_number():
    _rejected({**_BASE, "port": "1433;Encrypt=no"})
    _rejected({**_BASE, "port": "not-a-port"})
    _rejected({**_BASE, "port": "70000"})


def test_password_with_delimiters_is_brace_quoted():
    conn_str = _connect_string({**_BASE, "password": "p@;ss}word"})
    assert "PWD={p@;ss}}word};" in conn_str


def test_empty_database_still_connects_to_master():
    conn_str = _connect_string(_BASE)
    assert "DATABASE=master;" in conn_str


def test_trust_server_certificate_cannot_inject_keys():
    _rejected({**_BASE, "trust_server_certificate": "no;Encrypt=no"})


def test_non_string_parameter_is_a_value_error():
    _rejected({**_BASE, "server": None})
