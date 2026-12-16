from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from data_formulator.data_loader.athena_data_loader import AthenaDataLoader

pytestmark = [pytest.mark.backend]


def _stub_session(monkeypatch, seen):
    session = Mock()
    session.client.return_value = Mock()
    credentials = Mock()
    credentials.get_frozen_credentials.return_value = SimpleNamespace(
        access_key="AKID", secret_key="secret", token=None)
    session.get_credentials.return_value = credentials

    def create_session(**kwargs):
        seen.update(kwargs)
        return session

    monkeypatch.setattr(
        "data_formulator.data_loader.athena_data_loader.boto3.Session",
        create_session)


def test_aws_profile_is_rejected_in_hosted_mode(monkeypatch):
    calls = []
    monkeypatch.setattr(
        "data_formulator.data_loader.athena_data_loader.boto3.Session",
        lambda **kwargs: calls.append(kwargs))
    monkeypatch.setattr("data_formulator.auth.identity.is_local_mode", lambda: False)

    with pytest.raises(ValueError, match="hosted"):
        AthenaDataLoader({"aws_profile": "server-side-profile",
                          "output_location": "s3://bucket/out/"})
    assert calls == []


def test_aws_profile_still_works_in_local_mode(monkeypatch):
    seen = {}
    _stub_session(monkeypatch, seen)
    monkeypatch.setattr("data_formulator.auth.identity.is_local_mode", lambda: True)

    loader = AthenaDataLoader({"aws_profile": "my-profile",
                               "output_location": "s3://bucket/out/"})
    assert seen.get("profile_name") == "my-profile"
    assert loader.aws_access_key_id == "AKID"


def test_hosted_mode_with_explicit_credentials_is_unaffected(monkeypatch):
    seen = {}
    monkeypatch.setattr(
        "data_formulator.data_loader.athena_data_loader.boto3.client",
        lambda service, **kwargs: seen.update(service=service, **kwargs) or Mock())
    monkeypatch.setattr("data_formulator.auth.identity.is_local_mode", lambda: False)

    AthenaDataLoader({"aws_access_key_id": "AKID", "aws_secret_access_key": "secret",
                      "output_location": "s3://bucket/out/"})
    assert seen.get("service") == "athena"
    assert seen.get("aws_access_key_id") == "AKID"
