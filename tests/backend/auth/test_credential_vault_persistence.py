"""Persistence tests for the credential vault (Azure Blob workspace backend).

Hosted deployments keep the vault database in the workspace backend's blob
container so stored credentials survive redeploys; local deployments keep
the local file (covered by test_credential_vault.py and
test_credential_vault_factory.py).
"""
from __future__ import annotations

from unittest.mock import Mock

import pytest
from cryptography.fernet import Fernet

pytestmark = [pytest.mark.backend, pytest.mark.vault]

_KEY = Fernet.generate_key().decode()


class _FakeBlobClient:
    """In-memory stand-in for the vault blob, with etag preconditions."""

    def __init__(self):
        self.content = None
        self.etag = None
        self.fail_reads = False
        self.fail_writes = False
        self._etag_counter = 0

    def download_blob(self):
        from azure.core.exceptions import AzureError, ResourceNotFoundError

        if self.fail_reads:
            raise AzureError('storage unreachable')
        if self.content is None:
            raise ResourceNotFoundError('no vault blob')
        content = self.content

        class _Properties:
            pass

        properties = _Properties()
        properties.etag = self.etag

        class _Download:
            def readall(self):
                return content

        download = _Download()
        download.properties = properties
        return download

    def upload_blob(self, data, overwrite=False, etag=None, match_condition=None):
        from azure.core import MatchConditions
        from azure.core.exceptions import AzureError, ResourceModifiedError

        if self.fail_writes:
            raise AzureError('storage unreachable')
        if match_condition == MatchConditions.IfMissing and self.content is not None:
            raise ResourceModifiedError('the blob already exists')
        if match_condition == MatchConditions.IfNotModified and etag != self.etag:
            raise ResourceModifiedError('etag mismatch')
        self.content = data
        self._etag_counter += 1
        self.etag = f'etag-{self._etag_counter}'
        return {'etag': self.etag}


class _Deployment:
    """One blob store plus a swappable replica home (the local disk)."""

    def __init__(self, tmp_path):
        self.blob = _FakeBlobClient()
        self.home = tmp_path / 'replica-1'
        self._tmp_path = tmp_path
        self._replicas = 1

    def redeploy(self):
        """A redeploy replaces the replica: fresh local disk, same blob store."""
        import data_formulator.auth.vault as vault_mod

        vault_mod._vault = None
        vault_mod._initialized = False
        self._replicas += 1
        self.home = self._tmp_path / f'replica-{self._replicas}'


@pytest.fixture
def blob_vault(monkeypatch, tmp_path):
    """Route the vault factory to a fake blob container on a fake replica."""
    import data_formulator.auth.vault as vault_mod

    deployment = _Deployment(tmp_path)
    container = Mock()
    container.get_blob_client.return_value = deployment.blob
    monkeypatch.setenv('CREDENTIAL_VAULT_KEY', _KEY)
    monkeypatch.delenv('CREDENTIAL_VAULT', raising=False)
    monkeypatch.delenv('DISABLE_DATABASE', raising=False)
    monkeypatch.setenv('WORKSPACE_BACKEND', 'azure_blob')
    monkeypatch.setattr(vault_mod, 'get_data_formulator_home', lambda: deployment.home)
    monkeypatch.setattr('data_formulator.workspace_factory._build_azure_container_client',
                        lambda cfg: container)
    vault_mod._vault = None
    vault_mod._initialized = False
    yield deployment
    vault_mod._vault = None
    vault_mod._initialized = False


def _get_vault():
    from data_formulator.auth.vault import get_credential_vault

    return get_credential_vault()


def test_blob_vault_round_trip_survives_redeploy(blob_vault):
    vault = _get_vault()
    vault.store('user:alice', 'superset', {'password': 'alice_pw'})
    vault.store('browser:uuid-123', 'openai', {'api_key': 'sk-test'})
    assert blob_vault.blob.content is not None

    blob_vault.redeploy()
    vault = _get_vault()
    assert vault.retrieve('user:alice', 'superset') == {'password': 'alice_pw'}
    assert vault.retrieve('browser:uuid-123', 'openai') == {'api_key': 'sk-test'}
    assert vault.list_sources('user:alice') == ['superset']
    assert vault.retrieve('user:bob', 'superset') is None


def test_blob_vault_delete_survives_redeploy(blob_vault):
    vault = _get_vault()
    vault.store('user:alice', 'superset', {'password': 'pw'})
    vault.delete('user:alice', 'superset')

    blob_vault.redeploy()
    vault = _get_vault()
    assert vault.retrieve('user:alice', 'superset') is None
    assert vault.list_sources('user:alice') == []


def test_local_mode_never_touches_the_store(monkeypatch, tmp_path):
    """Without the Azure Blob backend the vault is the plain local file."""
    import data_formulator.auth.vault as vault_mod

    def _forbidden(cfg):
        raise AssertionError('the container client must not be built in local mode')

    monkeypatch.setenv('CREDENTIAL_VAULT_KEY', _KEY)
    monkeypatch.delenv('WORKSPACE_BACKEND', raising=False)
    monkeypatch.setattr(vault_mod, 'get_data_formulator_home', lambda: tmp_path)
    monkeypatch.setattr('data_formulator.workspace_factory._build_azure_container_client', _forbidden)
    vault_mod._vault = None
    vault_mod._initialized = False

    vault = _get_vault()
    vault.store('user:alice', 'superset', {'password': 'pw'})
    assert vault.retrieve('user:alice', 'superset') == {'password': 'pw'}
    assert (tmp_path / 'credentials.db').exists()


def test_adoption_of_an_existing_local_database(blob_vault, tmp_path):
    """Credentials stored on local disk before the store existed are adopted."""
    from data_formulator.auth.vault.local_vault import LocalCredentialVault

    home = blob_vault.home
    home.mkdir(parents=True)
    legacy = LocalCredentialVault(home / 'credentials.db', _KEY)
    legacy.store('user:alice', 'superset', {'password': 'legacy_pw'})
    assert blob_vault.blob.content is None

    vault = _get_vault()
    assert vault.retrieve('user:alice', 'superset') == {'password': 'legacy_pw'}
    # The local database was seeded into the store, so it survives the disk.
    assert blob_vault.blob.content == (home / 'credentials.db').read_bytes()

    blob_vault.redeploy()
    assert _get_vault().retrieve('user:alice', 'superset') == {'password': 'legacy_pw'}


def test_local_file_wins_when_the_stored_copy_is_the_one_this_disk_synced(tmp_path):
    """A restart on the same replica keeps a local database that advanced
    past the stored copy: a mutation committed locally, its upload failed,
    and the process restarted. The stored etag is still the one this disk
    last synced (sidecar), so the local database is re-uploaded, guarded
    by that etag, and the stored copy is healed."""
    from data_formulator.auth.vault.local_vault import BlobVaultFileStore, LocalCredentialVault

    blob = _FakeBlobClient()
    container = Mock()
    container.get_blob_client.return_value = blob

    db_path = tmp_path / 'credentials.db'
    vault = LocalCredentialVault(db_path, _KEY, sync_store=BlobVaultFileStore(container))
    vault.store('user:alice', 'superset', {'password': 'synced'})

    blob.fail_writes = True
    with pytest.raises(OSError, match='will not survive a restart'):
        vault.store('user:alice', 'superset', {'password': 'current'})
    blob.fail_writes = False
    assert blob.content != db_path.read_bytes()  # the stored copy is behind

    restarted = LocalCredentialVault(db_path, _KEY, sync_store=BlobVaultFileStore(container))
    assert restarted.retrieve('user:alice', 'superset') == {'password': 'current'}
    # The stored copy is healed to the local database.
    assert blob.content == db_path.read_bytes()


def test_replica_overlap_never_silently_erases_another_replicas_credential(tmp_path):
    """Replica-replacement overlap: replica B starts from the stored
    database, replica A (still running) stores a credential, and B's next
    write - and B's restart - must fail visibly instead of overwriting
    A's newer database with B's older one."""
    from data_formulator.auth.vault.local_vault import BlobVaultFileStore, LocalCredentialVault

    blob = _FakeBlobClient()
    container = Mock()
    container.get_blob_client.return_value = blob

    home_b = tmp_path / 'replica-b'
    home_b.mkdir()
    vault_b = LocalCredentialVault(home_b / 'credentials.db', _KEY,
                                   sync_store=BlobVaultFileStore(container))

    home_a = tmp_path / 'replica-a'
    home_a.mkdir()
    vault_a = LocalCredentialVault(home_a / 'credentials.db', _KEY,
                                   sync_store=BlobVaultFileStore(container))
    vault_a.store('user:alice', 'superset', {'password': 'from_a'})

    # B's next write loses the etag race and fails visibly...
    with pytest.raises(OSError, match='another replica'):
        vault_b.store('user:bob', 'metabase', {'password': 'from_b'})
    # ...and B's restart refuses to adopt its older local database over
    # A's stored one.
    with pytest.raises(OSError, match='another replica'):
        LocalCredentialVault(home_b / 'credentials.db', _KEY,
                             sync_store=BlobVaultFileStore(container))

    # A's credential is intact in the store.
    home_c = tmp_path / 'replica-c'
    home_c.mkdir()
    vault_c = LocalCredentialVault(home_c / 'credentials.db', _KEY,
                                   sync_store=BlobVaultFileStore(container))
    assert vault_c.retrieve('user:alice', 'superset') == {'password': 'from_a'}


def test_unconfigured_blob_backend_failure_does_not_latch_the_factory(blob_vault, monkeypatch):
    """Regression: building the blob client raises ValueError when no
    connection string or account URL is configured. That failure must
    leave the factory un-latched - the first call raises, a later call
    retries instead of returning a permanently disabled vault."""
    import data_formulator.auth.vault as vault_mod

    container = Mock()
    container.get_blob_client.return_value = blob_vault.blob
    state = {'configured': False}

    def _flaky_builder(cfg):
        if not state['configured']:
            raise ValueError(
                'Azure Blob workspace requires either a connection string or an account URL.')
        return container

    monkeypatch.setattr(
        'data_formulator.workspace_factory._build_azure_container_client', _flaky_builder)

    with pytest.raises(ValueError, match='connection string or an account URL'):
        _get_vault()
    assert vault_mod._initialized is False

    state['configured'] = True
    vault = _get_vault()
    vault.store('user:alice', 'superset', {'password': 'pw'})
    assert vault.retrieve('user:alice', 'superset') == {'password': 'pw'}


def test_delete_upload_failure_surfaces(blob_vault):
    """A delete whose upload fails raises like a store does: the delete is
    committed locally, and the caller is told it will not survive a restart."""
    vault = _get_vault()
    vault.store('user:alice', 'superset', {'password': 'pw'})

    blob_vault.blob.fail_writes = True
    with pytest.raises(OSError, match='will not survive a restart'):
        vault.delete('user:alice', 'superset')
    assert vault.retrieve('user:alice', 'superset') is None


def test_local_database_present_store_unreachable_starts_from_local(blob_vault):
    """With a local database on disk, an unreachable store at startup is
    logged, not fatal: the local database stays authoritative for this
    process (the first guarded upload would surface any divergence)."""
    import data_formulator.auth.vault as vault_mod

    vault = _get_vault()
    vault.store('user:alice', 'superset', {'password': 'pw'})

    # Same replica, new process: the factory singleton resets, disk stays.
    vault_mod._vault = None
    vault_mod._initialized = False
    blob_vault.blob.fail_reads = True
    vault = _get_vault()
    assert vault.retrieve('user:alice', 'superset') == {'password': 'pw'}


def test_upload_failure_surfaces_and_the_next_mutation_heals(blob_vault):
    """A failed upload is raised, never silently swallowed.

    The credential is committed locally (and usable on this replica), the
    caller is told it will not survive a restart, and the next successful
    mutation uploads the whole database, healing the stored copy.
    """
    vault = _get_vault()
    blob_vault.blob.fail_writes = True
    with pytest.raises(OSError, match='will not survive a restart'):
        vault.store('user:alice', 'superset', {'password': 'pw'})
    assert vault.retrieve('user:alice', 'superset') == {'password': 'pw'}

    blob_vault.blob.fail_writes = False
    vault.store('user:alice', 'metabase', {'password': 'pw2'})
    blob_vault.redeploy()
    vault = _get_vault()
    assert vault.retrieve('user:alice', 'superset') == {'password': 'pw'}
    assert vault.retrieve('user:alice', 'metabase') == {'password': 'pw2'}


def test_unreachable_store_at_startup_fails_visibly(blob_vault):
    """No silent start from an empty vault when the store cannot be read."""
    blob_vault.blob.fail_reads = True
    with pytest.raises(OSError, match='persistent credential vault store is unavailable'):
        _get_vault()

    # The failure does not latch: once the store is back, the vault works.
    blob_vault.blob.fail_reads = False
    vault = _get_vault()
    vault.store('user:alice', 'superset', {'password': 'pw'})
    assert vault.retrieve('user:alice', 'superset') == {'password': 'pw'}
