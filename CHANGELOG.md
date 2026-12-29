# Changelog

Notable changes to Data Formulator are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[PEP 440](https://peps.python.org/pep-0440/).

## [Unreleased]

### Added

- Snowflake connector: browse databases, schemas, tables and views, and load
  them with filters, sorting and aggregates run in the warehouse. Sign in with
  a programmatic access token (PAT), since Snowflake blocks single-factor
  passwords. Contributed by @syedataiba12311-coder (#503).
- Spanish, Portuguese and Russian interface languages. Contributed by
  @fazelllyyy (#502).
- Arabic interface language. Contributed by @oj9o (#543).
- Sign-ins the agent can ask for. The agent reaches Hugging Face's APIs without a
  toolkit. For any service that needs a key (a Kaggle competition, an API
  key), it proposes a sign-in: which site the key goes to and how it is sent.
  The run pauses on a card above the chat box. The card shows where your key
  will go, takes it (or reuses a login this computer already has, read with the
  command or file the card shows, e.g. `gh auth token`; or, for Hugging Face, a
  code), checks it, and continues the run. Keys stay in the credential vault.
  They go only to the hosts you confirmed and are never shown to the agent.
  A sign-in is kept for the session it was made in, unless you choose to keep
  it for all sessions. Sign-ins are listed under
  Tools > Accounts, and the Console's Sign-ins tab shows what you signed in
  to, how, and each request made with it. See design-docs/72.

### Changed

- The agent finds and reads session content with three path-based tools:
  `list_files`, `read_file` and `search`. `search` returns whole matching
  table rows, so looking up a code by its label (for example a UIS indicator)
  takes one call instead of two or three. `read_file` reads several items at
  once, with rows for tables, sheets for Excel and pages for PDFs. Large text
  files are read in pages. Earlier agent memory now appears as ordinary files
  under `memory/`. See design-docs/65.
- Saved and built-in workflows are read-only files under `workflows/`, so the
  agent can read a saved workflow's full definition and revise it. Charts are
  read as session files, and requests no longer carry sample rows for every
  chart.
- Connected-source catalogs are read-only files under `sources/`. One search
  now covers both the session and the catalogs: it shows the session's matches
  first, then matching catalog tables. Reading a table shows its columns and
  the identifiers needed to query or load it. The four separate catalog
  discovery tools are gone.
- Report writing is always available to the agent, so a report request no
  longer spends a model turn loading it first.
- The agent's always-on instructions are about a third shorter: guidance that
  was repeated in several places now appears once, and terminal guidance is
  included only when a session has no data yet or when the agent loads it.
- In a session with no data yet, the agent starts with setup and connection
  guidance as well as data loading, so a request to connect a source, schedule
  a workflow or find a session no longer spends a model turn loading it. The
  agent can also make several independent lookups (reads, searches, loading
  guidance) in one step. See design-docs/68.
- While the agent works, its status now says what it is doing: deciding the
  next step, writing a chart or Python code, or the sentence it is writing.
  Before, the label of the last finished step stayed on screen. Long waits
  show the elapsed time, and a model that has not responded for 30 seconds
  is reported as still being waited on. Rate-limit retries appear in the
  status as well.
- The agent's answer appears in the answer panel as it is written, instead of
  all at once when the run ends (models that mark which message is the final
  answer, such as OpenAI's through the Responses API).
- When one of the agent's chart or data steps is rejected and the agent tries
  again, the thread now shows the failed attempt and its reason, instead of
  silently showing the step twice.
- The agent can build a chart or table on a table it derived earlier, in the
  same request or a previous one, instead of recomputing it from the loaded
  data. Before, such a step was rejected and redone from the loaded tables,
  costing an extra model call on follow-ups. Refreshing data now updates every
  table in such a chain, in order.
- The conversation view keeps every tool call the agent made, not only Python
  and terminal calls: reads, searches, listings and edits are saved with what
  they were asked and what came back (long text capped), and open by tool, for
  example the files a read opened, linked to the canvas, or an edit's changes.
  Failed and retried attempts stay visible too. See design-docs/67.

### Fixed

- In development, a browser tab left open while the frontend code changed
  could send the agent's requests to the session that was open earlier, so
  data it loaded landed in the wrong session. Requests now always take the
  session from the page itself.

- A model request that never answered could leave the agent waiting for
  10 minutes before retrying; it now gives up after 90 seconds and retries.

- After the agent edits a report to remove a chart, it can now delete that
  chart in the same request. When a deletion is refused because a report was
  made from the table being removed, the agent is told that only the user can
  remove that report, so it asks instead of retrying.
- The agent no longer tries to edit notes the user wrote (it is not allowed
  to); it adds its own notes file instead.

- Agent requests no longer wait for the Python sandbox to start before calling
  the model: the worker now starts in the background. In a new UIS demo session,
  the first model call starts 5–6 s sooner.
- Demo-site sessions share warm Python workers like other local sessions, so a
  new demo session no longer starts its own worker (5–8 s on the first Python step).
- While the model is rate limited, the agent now tells the user it is retrying
  and when, instead of going silent for up to 70 s. It waits as long as the
  provider asks when the provider says so.

## [0.8.0b1] - 2026-08-15

### Added

- A unified Data Thread for questions, clarifications, explanations, tables,
  charts, and branching exploration.
- Conversational data loading with source discovery, plan review, and previews.
- Persistent file attachments and local-folder access in the desktop app.
- Databricks Unity Catalog support and expanded enterprise authentication.
- Self-contained Windows and macOS preview builds.

### Changed

- Expanded the Flint-powered chart gallery, recommendations, themes, and style
  refinement.
- Improved catalog spacing on large displays and made code and identifier
  typography consistent across operating systems.
- Standardized button sizing, icon spacing, and action styles across display
  densities, starting with model management.
- Made sessions default to recent activity and simplified session sorting,
  creation, and import controls.
- Improved workspace persistence, credential handling, connector diagnostics,
  and analyst context across an exploration.

## [0.7] - 2026-05-28

### Added

- Governed data connectors, agent-assisted loading, a unified Data Thread,
  persistent workspaces, chart refinement, reports, and multilingual UI.

## [0.6] - 2026-01-26

### Added

- Live data from URLs and databases with automatic refresh.

## [0.5.1] - 2025-12-08

### Added

- Community data loaders, US maps, pie charts, and editable reports.

### Changed

- Improved application responsiveness.

For earlier releases, see the
[GitHub release history](https://github.com/microsoft/data-formulator/releases).

[Unreleased]: https://github.com/microsoft/data-formulator/compare/0.8.0b1...HEAD
[0.8.0b1]: https://github.com/microsoft/data-formulator/releases/tag/0.8.0b1
[0.7]: https://github.com/microsoft/data-formulator/releases/tag/0.7
[0.6]: https://github.com/microsoft/data-formulator/releases/tag/0.6
[0.5.1]: https://github.com/microsoft/data-formulator/releases/tag/0.5.1