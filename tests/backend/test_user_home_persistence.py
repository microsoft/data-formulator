"""Persistence tests for the per-user home (Azure Blob workspace backend).

Hosted deployments keep each user's home files (model endpoints, workflow
library, themes, connector state) in the workspace backend's blob container
so they survive redeploys; local deployments keep the local directory
(covered by the stores' own test suites).
"""
from __future__ import annotations

from types import SimpleNamespace

import pytest

pytestmark = [pytest.mark.backend]

_IDENTITY = 'user:alice@example.com'

_REPORT = """
version: 1
name: Daily report
overview: A scheduled report
deliverables: [A report]
steps:
  - id: report
    description: Write a report
    instructions: Report the result
"""


class _FakeBlobClient:
    """In-memory stand-in for one blob, with etag preconditions."""

    def __init__(self, container: "_FakeContainer", name: str):
        self._container = container
        self._name = name

    def download_blob(self):
        from azure.core.exceptions import AzureError, ResourceNotFoundError

        if self._container.fail_reads:
            raise AzureError('storage unreachable')
        entry = self._container.blobs.get(self._name)
        if entry is None:
            raise ResourceNotFoundError('no such blob')
        content, etag = entry
        properties = SimpleNamespace(etag=etag)
        return SimpleNamespace(readall=lambda: content, properties=properties)

    def upload_blob(self, data, overwrite=False, etag=None, match_condition=None):
        from azure.core import MatchConditions
        from azure.core.exceptions import AzureError, ResourceModifiedError

        if self._container.fail_writes:
            raise AzureError('storage unreachable')
        current = self._container.blobs.get(self._name)
        if match_condition == MatchConditions.IfMissing and current is not None:
            raise ResourceModifiedError('the blob already exists')
        if match_condition == MatchConditions.IfNotModified and (current is None or etag != current[1]):
            raise ResourceModifiedError('etag mismatch')
        return {'etag': self._container.put(self._name, data)}

    def delete_blob(self, etag=None, match_condition=None):
        from azure.core import MatchConditions
        from azure.core.exceptions import AzureError, ResourceModifiedError, ResourceNotFoundError

        if self._container.fail_writes:
            raise AzureError('storage unreachable')
        current = self._container.blobs.get(self._name)
        if current is None:
            raise ResourceNotFoundError('no such blob')
        if match_condition == MatchConditions.IfNotModified and etag != current[1]:
            raise ResourceModifiedError('etag mismatch')
        del self._container.blobs[self._name]


class _FakeContainer:
    """In-memory stand-in for the workspace blob container."""

    def __init__(self):
        self.blobs: dict[str, tuple[bytes, str]] = {}
        self.fail_reads = False
        self.fail_writes = False
        self._etag_counter = 0

    def put(self, name: str, data: bytes) -> str:
        self._etag_counter += 1
        etag = f'etag-{self._etag_counter}'
        self.blobs[name] = (data, etag)
        return etag

    def get_blob_client(self, name: str) -> _FakeBlobClient:
        return _FakeBlobClient(self, name)

    def list_blobs(self, name_starts_with: str = ''):
        from azure.core.exceptions import AzureError

        if self.fail_reads:
            raise AzureError('storage unreachable')
        return [SimpleNamespace(name=name, etag=etag)
                for name, (_data, etag) in sorted(self.blobs.items())
                if name.startswith(name_starts_with)]


class _Deployment:
    """One blob container plus a swappable replica data home."""

    def __init__(self, tmp_path, monkeypatch):
        self.container = _FakeContainer()
        self._tmp_path = tmp_path
        self._monkeypatch = monkeypatch
        self._replicas = 0
        self.home = None
        self.redeploy()

    def redeploy(self):
        """A redeploy replaces the replica: fresh local disk, same store."""
        import data_formulator.datalake.user_home_sync as sync_mod

        sync_mod._syncs.clear()
        self._replicas += 1
        self.home = self._tmp_path / f'replica-{self._replicas}'
        self._monkeypatch.setenv('DATA_FORMULATOR_HOME', str(self.home))


@pytest.fixture
def blob_home(monkeypatch, tmp_path):
    """Route per-user homes to a fake blob container on a fake replica."""
    deployment = _Deployment(tmp_path, monkeypatch)
    monkeypatch.setenv('WORKSPACE_BACKEND', 'azure_blob')
    monkeypatch.setattr('data_formulator.workspace_factory._build_azure_container_client',
                        lambda cfg: deployment.container)
    yield deployment
    import data_formulator.datalake.user_home_sync as sync_mod

    sync_mod._syncs.clear()


def _user_home():
    from data_formulator.datalake.workspace import get_user_home

    return get_user_home(_IDENTITY)


def _blob_names(deployment) -> list[str]:
    return sorted(deployment.container.blobs)


def test_model_endpoints_survive_redeploy(blob_home):
    from data_formulator.routes import model_endpoints as endpoints

    entry = endpoints._sanitize_entry({'endpoint': 'openai', 'model': 'gpt-x'})
    path = endpoints._history_path(_IDENTITY)
    endpoints._write_history(path, [entry])
    assert any(name.endswith('home/model_endpoints.json') for name in _blob_names(blob_home))

    blob_home.redeploy()
    path = endpoints._history_path(_IDENTITY)
    assert endpoints._read_history(path) == [entry]


def test_workflow_save_and_delete_survive_redeploy(blob_home):
    from data_formulator.workflows.instances import WorkflowStore

    store = WorkflowStore(_user_home())
    store.save('report.yaml', _REPORT)
    assert any(name.endswith('home/workflows/report.yaml') for name in _blob_names(blob_home))

    blob_home.redeploy()
    store = WorkflowStore(_user_home())
    assert store.read('report.yaml') == _REPORT

    store.delete('report.yaml')
    assert not any(name.endswith('workflows/report.yaml') for name in _blob_names(blob_home))

    blob_home.redeploy()
    store = WorkflowStore(_user_home())
    with pytest.raises(FileNotFoundError):
        store.read('report.yaml')


def test_theme_round_trip_survives_redeploy(blob_home):
    from data_formulator.themes import ThemeStore

    store = ThemeStore(_user_home())
    store.save({'id': 'acme-report', 'label': 'Acme', 'extends': 'base'}, ['base'])
    assert any(name.endswith('home/themes/acme-report.json') for name in _blob_names(blob_home))

    blob_home.redeploy()
    store = ThemeStore(_user_home())
    assert store.get('acme-report')['label'] == 'Acme'

    assert store.delete('acme-report') is True
    blob_home.redeploy()
    assert ThemeStore(_user_home()).get('acme-report') is None


def test_connector_preferences_survive_redeploy(blob_home):
    from data_formulator.datalake.connector_preferences import (
        connector_is_enabled,
        set_connector_enabled,
    )

    set_connector_enabled(_user_home(), 'some-source', False)
    assert not connector_is_enabled(_user_home(), 'some-source')

    blob_home.redeploy()
    assert not connector_is_enabled(_user_home(), 'some-source')
    set_connector_enabled(_user_home(), 'some-source', True)

    blob_home.redeploy()
    assert connector_is_enabled(_user_home(), 'some-source')


def test_user_connector_specs_survive_redeploy(blob_home):
    from data_formulator.data_connector import (
        SourceSpec,
        _load_user_specs,
        _persist_user_connector,
        _remove_user_connector,
    )

    spec = SourceSpec(source_id='my-conn', loader_type='csv',
                      display_name='My Conn', source='user')
    _persist_user_connector(_IDENTITY, spec)
    assert any(name.endswith('home/connectors/my-conn.json') for name in _blob_names(blob_home))

    blob_home.redeploy()
    assert [item.source_id for item in _load_user_specs(_IDENTITY)] == ['my-conn']

    _remove_user_connector(_IDENTITY, 'my-conn')
    blob_home.redeploy()
    assert _load_user_specs(_IDENTITY) == []


def test_continuity_index_survives_redeploy(blob_home):
    from data_formulator.workflows.continuity import last_completed_run, record_completed_run

    record_completed_run(_IDENTITY, 'report.yaml', 'ws-1', 'run-1')
    assert any(name.endswith('home/workflow_last_runs.json') for name in _blob_names(blob_home))

    blob_home.redeploy()
    entry = last_completed_run(_IDENTITY, 'report.yaml')
    assert entry['workspace_id'] == 'ws-1'
    assert entry['run_id'] == 'run-1'


def test_local_mode_never_touches_the_store(monkeypatch, tmp_path):
    """Without the Azure Blob backend the home is the plain local directory."""
    from data_formulator.routes import model_endpoints as endpoints
    from data_formulator.themes import ThemeStore
    from data_formulator.workflows.instances import WorkflowStore

    def _forbidden(cfg):
        raise AssertionError('the container client must not be built in local mode')

    monkeypatch.delenv('WORKSPACE_BACKEND', raising=False)
    monkeypatch.setenv('DATA_FORMULATOR_HOME', str(tmp_path))
    monkeypatch.setattr('data_formulator.workspace_factory._build_azure_container_client',
                        _forbidden)

    home = _user_home()
    entry = endpoints._sanitize_entry({'endpoint': 'openai', 'model': 'gpt-x'})
    path = endpoints._history_path(_IDENTITY)
    endpoints._write_history(path, [entry])
    assert endpoints._read_history(path) == [entry]

    store = WorkflowStore(home)
    store.save('report.yaml', _REPORT)
    assert store.read('report.yaml') == _REPORT

    themes = ThemeStore(home)
    themes.save({'id': 'acme-report', 'label': 'Acme', 'extends': 'base'}, ['base'])
    assert themes.get('acme-report')['label'] == 'Acme'


def test_adoption_of_preexisting_local_state(blob_home, monkeypatch):
    """State stored on local disk before the store existed is adopted."""
    from data_formulator.routes import model_endpoints as endpoints

    monkeypatch.delenv('WORKSPACE_BACKEND')
    entry = endpoints._sanitize_entry({'endpoint': 'openai', 'model': 'gpt-x'})
    path = endpoints._history_path(_IDENTITY)
    endpoints._write_history(path, [entry])
    assert blob_home.container.blobs == {}

    monkeypatch.setenv('WORKSPACE_BACKEND', 'azure_blob')
    assert endpoints._read_history(endpoints._history_path(_IDENTITY)) == [entry]
    assert any(name.endswith('home/model_endpoints.json') for name in _blob_names(blob_home))

    blob_home.redeploy()
    assert endpoints._read_history(endpoints._history_path(_IDENTITY)) == [entry]


def test_upload_failure_surfaces_and_the_next_mutation_heals(blob_home):
    """A failed upload is raised, never silently swallowed.

    The file is written locally (and usable on this replica), the caller
    is told it will not survive a restart, and the next successful
    mutation uploads the current file, healing the stored copy.
    """
    from data_formulator.workflows.instances import WorkflowStore

    store = WorkflowStore(_user_home())
    blob_home.container.fail_writes = True
    with pytest.raises(OSError, match='will not survive a restart'):
        store.save('report.yaml', _REPORT)
    assert store.read('report.yaml') == _REPORT

    blob_home.container.fail_writes = False
    store.save('report.yaml', _REPORT)
    blob_home.redeploy()
    assert WorkflowStore(_user_home()).read('report.yaml') == _REPORT


def test_endpoint_upload_failure_surfaces(blob_home):
    from data_formulator.routes import model_endpoints as endpoints

    entry = endpoints._sanitize_entry({'endpoint': 'openai', 'model': 'gpt-x'})
    path = endpoints._history_path(_IDENTITY)
    blob_home.container.fail_writes = True
    with pytest.raises(OSError, match='will not survive a restart'):
        endpoints._write_history(path, [entry])
    assert endpoints._read_history(path) == [entry]


def test_replica_overlap_write_fails_visibly(blob_home, monkeypatch):
    """Replica B hydrated from the store; replica A then saves a newer
    file; B's next write loses the etag race and fails visibly instead
    of overwriting A's file."""
    from data_formulator.routes import model_endpoints as endpoints

    first = endpoints._sanitize_entry({'endpoint': 'openai', 'model': 'gpt-a'})
    second = endpoints._sanitize_entry({'endpoint': 'openai', 'model': 'gpt-b'})
    third = endpoints._sanitize_entry({'endpoint': 'openai', 'model': 'gpt-c'})

    home_a = blob_home.home
    path_a = endpoints._history_path(_IDENTITY)
    endpoints._write_history(path_a, [first])

    # Replica B: its own fresh disk, hydrated from A's stored copy.
    replica_b = blob_home._tmp_path / 'replica-b'
    monkeypatch.setenv('DATA_FORMULATOR_HOME', str(replica_b))
    path_b = endpoints._history_path(_IDENTITY)
    assert endpoints._read_history(path_b) == [first]

    monkeypatch.setenv('DATA_FORMULATOR_HOME', str(home_a))
    endpoints._write_history(path_a, [second])

    monkeypatch.setenv('DATA_FORMULATOR_HOME', str(replica_b))
    with pytest.raises(OSError, match='another replica'):
        endpoints._write_history(path_b, [third])

    # A's file is intact in the store.
    monkeypatch.setenv('DATA_FORMULATOR_HOME', str(home_a))
    blob_home.redeploy()
    assert endpoints._read_history(endpoints._history_path(_IDENTITY)) == [second]


def test_hydration_divergence_fails_visibly(blob_home, monkeypatch):
    """A local file whose bytes differ from the stored copy, with no
    provenance tying them together, refuses to start from either side."""
    import json

    from data_formulator.routes import model_endpoints as endpoints

    entry = endpoints._sanitize_entry({'endpoint': 'openai', 'model': 'gpt-a'})
    endpoints._write_history(endpoints._history_path(_IDENTITY), [entry])

    # Another disk holding a different local copy of the same home.
    replica_b = blob_home._tmp_path / 'replica-b'
    monkeypatch.setenv('DATA_FORMULATOR_HOME', str(replica_b))
    home_b = _user_home()
    home_b.mkdir(parents=True)
    other = endpoints._sanitize_entry({'endpoint': 'openai', 'model': 'gpt-other'})
    (home_b / 'model_endpoints.json').write_text(json.dumps([other]), encoding='utf-8')

    with pytest.raises(OSError, match='did not sync'):
        endpoints._history_path(_IDENTITY)


def test_unreachable_store_with_no_local_state_fails_visibly(blob_home):
    """No silent start from an empty home when the store cannot be read,
    and the failure does not latch: once the store is back, reads work."""
    from data_formulator.routes import model_endpoints as endpoints

    blob_home.container.fail_reads = True
    with pytest.raises(OSError, match='user home store is unavailable'):
        endpoints._history_path(_IDENTITY)

    blob_home.container.fail_reads = False
    entry = endpoints._sanitize_entry({'endpoint': 'openai', 'model': 'gpt-x'})
    path = endpoints._history_path(_IDENTITY)
    endpoints._write_history(path, [entry])
    assert endpoints._read_history(path) == [entry]


def test_local_state_present_store_unreachable_starts_from_local(blob_home):
    """With local state on disk, an unreachable store at hydration is
    logged, not fatal: the local files stay authoritative for this
    process (the first guarded upload would surface any divergence).

    The sequence is pinned end to end: a file created locally during
    the outage is adopted once the store returns, and when the store
    comes back holding a NEWER endpoints copy (written by another
    replica), this replica's next mutation fails visibly on the etag
    guard and the newer stored copy is left untouched."""
    import json

    import data_formulator.datalake.user_home_sync as sync_mod
    from data_formulator.routes import model_endpoints as endpoints
    from data_formulator.workflows.instances import WorkflowStore

    entry = endpoints._sanitize_entry({'endpoint': 'openai', 'model': 'gpt-x'})
    path = endpoints._history_path(_IDENTITY)
    endpoints._write_history(path, [entry])

    # Same replica, new process: the registry resets, the disk stays.
    sync_mod._syncs.clear()
    blob_home.container.fail_reads = True
    blob_home.container.fail_writes = True
    assert endpoints._read_history(endpoints._history_path(_IDENTITY)) == [entry]

    # A brand-new file appears locally during the outage (written by a
    # path that never syncs): nothing is uploaded while the store is down.
    home = _user_home()
    (home / 'workflows').mkdir(parents=True, exist_ok=True)
    (home / 'workflows' / 'outage.yaml').write_text(_REPORT, encoding='utf-8')
    assert not any(name.endswith('workflows/outage.yaml') for name in _blob_names(blob_home))

    # The store returns; a fresh process hydrates and adopts the outage
    # file create-only, leaving the identical endpoints file untouched.
    blob_home.container.fail_reads = False
    blob_home.container.fail_writes = False
    sync_mod._syncs.clear()
    assert WorkflowStore(home).read('outage.yaml') == _REPORT
    assert any(name.endswith('home/workflows/outage.yaml') for name in _blob_names(blob_home))

    # Another replica then stores a NEWER endpoints copy.
    endpoints_blob = next(name for name in _blob_names(blob_home)
                          if name.endswith('home/model_endpoints.json'))
    newer = endpoints._sanitize_entry({'endpoint': 'openai', 'model': 'gpt-newer'})
    blob_home.container.put(endpoints_blob, json.dumps([newer]).encode('utf-8'))

    # This replica's next mutation loses the etag race and fails
    # visibly; the change stands locally, the stored copy is untouched.
    local = endpoints._sanitize_entry({'endpoint': 'openai', 'model': 'gpt-local'})
    with pytest.raises(OSError, match='another replica'):
        endpoints._write_history(path, [local])
    assert endpoints._read_history(path) == [local]
    stored = json.loads(blob_home.container.blobs[endpoints_blob][0].decode('utf-8'))
    assert stored == [newer]


def test_unconfigured_blob_store_raises_oserror_and_retries(monkeypatch, tmp_path):
    """The container builder raises ValueError when azure_blob is
    configured without a connection string or account URL; the sync
    factory translates it to OSError (its documented contract) and
    does not latch: a later call retries the construction."""
    import data_formulator.datalake.user_home_sync as sync_mod
    from data_formulator.datalake.user_home_sync import user_home_sync_for

    monkeypatch.setenv('WORKSPACE_BACKEND', 'azure_blob')
    monkeypatch.setenv('DATA_FORMULATOR_HOME', str(tmp_path))
    home = tmp_path / 'users' / 'userabc'
    home.mkdir(parents=True)

    attempts = []

    def flaky_builder(cfg):
        attempts.append(1)
        if len(attempts) == 1:
            raise ValueError('A connection string or account URL is required')
        return _FakeContainer()

    monkeypatch.setattr(
        'data_formulator.workspace_factory._build_azure_container_client',
        flaky_builder)

    with pytest.raises(OSError, match='persistent user home store'):
        user_home_sync_for(home)
    assert user_home_sync_for(home) is not None
    sync_mod._syncs.clear()


def test_orphaned_writer_temp_files_are_not_synced(blob_home):
    """A writer's orphaned mkstemp file (.model_endpoints.json.<random>,
    which carries no .tmp suffix) is not durable state: hydration
    neither adopts it into the store nor uploads it, and the local
    file is left alone."""
    from data_formulator.routes import model_endpoints as endpoints

    home = _user_home()
    home.mkdir(parents=True, exist_ok=True)
    orphan = home / '.model_endpoints.json.orphan123'
    orphan.write_bytes(b'[]')

    entry = endpoints._sanitize_entry({'endpoint': 'openai', 'model': 'gpt-x'})
    endpoints._write_history(endpoints._history_path(_IDENTITY), [entry])

    assert not any('orphan123' in name for name in _blob_names(blob_home))
    assert orphan.exists()


def test_connector_preference_sync_failure_propagates(blob_home):
    """set_connector_enabled raises the sync OSError (its route callers
    convert it to the structured AppError); the preference itself
    still lands locally."""
    from data_formulator.datalake.connector_preferences import (
        connector_is_enabled,
        set_connector_enabled,
    )

    blob_home.container.fail_writes = True
    with pytest.raises(OSError, match='will not survive a restart'):
        set_connector_enabled(_user_home(), 'some-source', False)
    assert not connector_is_enabled(_user_home(), 'some-source')


def test_connector_enabled_helper_converts_sync_failure(monkeypatch):
    """The connect/disconnect paths convert a preference sync failure
    into the structured AppError instead of an unhandled OSError."""
    import data_formulator.data_connector as data_connector
    from data_formulator.errors import AppError, ErrorCode

    def failing(user_home, source_id, enabled):
        raise OSError('sync failed')

    monkeypatch.setattr(
        'data_formulator.datalake.connector_preferences.set_connector_enabled',
        failing)
    with pytest.raises(AppError) as excinfo:
        data_connector._set_connector_enabled_or_raise('home', 'some-source', True)
    assert excinfo.value.code == ErrorCode.INVALID_REQUEST
    assert 'sync failed' in excinfo.value.message
