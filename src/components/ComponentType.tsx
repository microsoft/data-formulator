// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { Type } from '../data/types';
import { channels, type ChartTemplateDef } from 'flint-chart';
import { inferTypeFromValueArray, refineTemporalType } from '../data/utils';
import type { DataOperation, LoadQuery } from '../dataOperations/models';
import { generateUUID } from '../app/identity';
import type { SignInSpec } from '../app/accounts';

export type FieldSource = "custom" | "original";

export interface FieldItem {
    id: string;
    name: string;

    source: FieldSource;
    tableRef: string; // which table it belongs to
}

export const duplicateField = (field: FieldItem) => {
    return {
        id: field.id,
        name: field.name,
        source: field.source,
        tableRef: field.tableRef,
    } as FieldItem;
}

export const createConversationRootId = (id: string = generateUUID()) => `conversation-root:${id}`;
export const isConversationRootId = (id: string | undefined): boolean =>
    !!id?.startsWith('conversation-root:');

export type ComputationInputSource = {
    id: string;
    kind: 'data' | 'file';
    displayName: string;
    contentHash?: string;
};

export interface DataProvenance {
    origin: string;
    role: string;
    editPolicy: string;
    inputSources: ComputationInputSource[];
    stale: boolean;
}

export interface Trigger {
    externalReferenceId?: string;
    // On which table this action is triggered. A run started before any data
    // exists carries its conversation root ID instead.
    tableId: string,

    chart?: Chart, // what's the intented chart from the user when running formulation

    resultTableId: string, // the table produced by this trigger (=== owning table's id)

    // Rich interaction log
    interaction?: InteractionEntry[];
}

// ── New interaction types ────────────────────────────────────

export type Actor = 'user' | 'data-agent' | 'datarec-agent' | 'datatransform-agent';

/** Icons the agent may attach to a data-acquisition option (mirrors OPTION_ICONS in the meta skill). */
export const CLARIFICATION_OPTION_ICONS = ['search_web', 'connect', 'upload'] as const;
export type ClarificationOptionIcon = typeof CLARIFICATION_OPTION_ICONS[number];

export interface ClarificationOption {
    label: string;
    /** Opaque backend-owned identifier submitted separately from the label. */
    value?: string;
    icon?: ClarificationOptionIcon;
}

export interface ClarificationQuestion {
    text: string;
    responseType?: 'single_choice' | 'multi_choice' | 'free_text';
    options?: ClarificationOption[];
}

export interface ClarificationResponse {
    /** Position of the answered question in the agent's `questions[]` (0-based).
     *  For pure freeform replies (user typed without selecting any option),
     *  use a negative value (e.g. -1) or set `source: 'freeform'`. */
    question_index: number;
    answer: string;
    /** Opaque selected option value; never rendered as the user's answer. */
    value?: string;
    /** multi_choice: the selected option labels, in option order. */
    selections?: string[];
    source: 'option' | 'free_text' | 'freeform' | 'skip';
}

/** Legacy persisted value retained only for rendering historical sessions. */
export type DelegateTarget = 'data_loading' | 'report_gen';

export interface ProgressStep {
    id: string;
    kind: 'thought' | 'tool' | 'chart' | 'warning' | 'info';
    label: string;
    status: 'running' | 'completed' | 'failed' | 'interrupted' | 'unknown';
    tool?: string;
    toolCallId?: string;
    executionId?: string;
}

/** One step of the checklist plan the analyst writes in its narration. */
export interface PlanItem {
    text: string;
    /** `skipped`: still open when the run finished (after one reminder). */
    status: 'open' | 'done' | 'dropped' | 'skipped';
    note?: string;
    /** Ids of the charts delivered for this step (or 'write_report' / 'write_app' for other results). */
    results?: string[];
}

export interface InteractionEntry {
    from: Actor;
    to: Actor;
    role: 'prompt' | 'clarify' | 'instruction' | 'error' | 'explain' | 'delegate';
    plan?: string; // agent's reasoning / thought for this action
    progressSteps?: ProgressStep[];
    content: string;
    displayContent?: string;
    executions?: TerminalExecution[];
    codeExecutions?: CodeExecution[];
    /** Names of files / images the user attached with this prompt, surfaced as
     *  chips in the message bubble (the file bytes live in workspace scratch/,
     *  not here). */
    attachments?: string[];
    /** Each attachment's path in scratch/, by name, so its chip can show a preview (absent for older messages). */
    attachmentPaths?: Record<string, string>;
    references?: ThreadReference[];
    inputTableNames?: string[]; // table names actually used for this derivation step
    clarificationQuestions?: ClarificationQuestion[];
    /** Legacy persisted delegate metadata; new AnalystAgent runs do not emit it. */
    delegateTarget?: DelegateTarget;
    delegateOptions?: string[];
    timestamp?: number;
}

export type DeriveStatus = 'running' | 'clarifying' | 'completed' | 'error' | 'interrupted';

/** A lightweight thread reference to a table that remains owned by the shelf. */
export interface LoadedTableNode {
    kind: 'loaded-table';
    id: string;
    /** With `external`, the id of an ExternalTableReference instead of a workspace table. */
    tableId: string;
    external?: boolean;
    parentNodeId: string;
    createdAt: number;
}

export interface FileNode {
    kind: 'file';
    id: string;
    path: string;
    displayName: string;
    contentHash: string;
    parentNodeId: string;
    createdAt: number;
    notes?: string;
    /** Set when the agent fixed this file in place: it moved to after the fixing request. */
    replaced?: ReplacedArtifact;
}

/** What a fixed artifact replaced, for the thread's note (the old one is gone). */
export interface ReplacedArtifact {
    id: string;
    name: string;
}

export interface ExternalTableReference {
    kind: 'external-table-reference';
    id: string;
    connectorId: string;
    connectorName?: string;
    sourceLocation?: { address: string; database?: string };
    tableKey: string;
    sourceTable: { id: string; name: string };
    displayName: string;
    capturedAt: string;
    // Semantic models have no raw rows to copy; they are only queried.
    queryModel?: 'semantic';
    summary: {
        description?: string;
        columns: { name: string; type: string; source_type?: string; description?: string;
            // Semantic models only: field role, declared aggregation, and owning model table.
            role?: string; aggregation?: string; entity?: string }[];
        relationships?: unknown[];
        rowCount?: number;
        sizeBytes?: number;
        sampleRows?: Record<string, unknown>[];
        sampleTruncated?: boolean;
        sampleColumns?: string[];
        inspection?: {
            schema_source?: string;
            schema_complete?: boolean;
            row_count_status?: string;
            sample_status?: string;
            sample_method?: string;
            filtered?: boolean;
            row_limit?: number;
            columns_omitted?: number;
            values_truncated?: boolean;
        };
    };
    queryIntent?: Record<string, unknown>;
}

/** An artifact a run is writing: the tool writing it, its title once known, and when the writing began (ms). */
export interface DraftWriting {
    tool: string;
    title?: string;
    startedAt: number;
}

export interface DraftNode {
    kind: 'draft';
    id: string;
    displayId: string;
    parentNodeId: string;
    createdAt?: number;
    derive: {
        source: string[];
        inputSources?: ComputationInputSource[];
        trigger: Trigger;
        status: DeriveStatus;
        runningPlan?: string; // live agent thought text while running
        progressSteps?: ProgressStep[];
        toolCalls?: ToolCall[]; // Calls not yet attached to a message.
        /** The artifact (an app or map) the run is writing right now: the draft shows it until it lands (design-docs/58). */
        writing?: DraftWriting;
        code?: string;
        codeSignature?: string;
        outputVariable?: string;
        dialog?: any[];
    };
    actionId?: string;
}

/** Several items produced together in one step: one node in the thread whose members are those items (design-docs/58, rule 9). */
export interface ArtifactSetNode {
    kind: 'artifact-set';
    id: string;
    parentNodeId: string;
    /** Member item ids in the order they were produced; each member's `parentNodeId` is this set. */
    memberIds: string[];
    /** What the members are together, when they came in as one thing (a space dataset's title). */
    label?: string;
    createdAt: number;
}

export type ThreadNode = DraftNode | DictTable | LoadedTableNode | FileNode | ArtifactSetNode;

/**
 * A first-class interaction in the thread: either a clarify/explain turn or a
 * canvas-owning artifact such as a data operation or form. It is placed by its
 * one authored edge, `parentNodeId` (design-docs/42). Plain text turns overlay
 * the chat without taking over the canvas. Embedded artifacts own the canvas;
 * form artifacts also show their accompanying text above chat as feedback.
 * Deleting either uses the same generic artifact path. Delegate is not a turn;
 * a hand-off is an agent action handled directly.
 */
export interface TerminalFilesystemPolicy {
    allowWrite: string[];
    configured: boolean;
    requested: string[];
    skipped: string[];
}

export interface TerminalExecution {
    id: string;
    createdAt?: number;
    argv: string[];
    cwd: string;
    purpose: string;
    writePaths?: string[];
    dangerouslyDisableSandbox?: boolean;
    sandboxDisablingReason?: string;
    sandboxFilesystem?: TerminalFilesystemPolicy;
    status: 'awaiting_approval' | 'running' | 'completed' | 'failed' | 'rejected' | 'interrupted' | 'unknown';
    commandText?: string;
    result?: Record<string, unknown>;
    /** It starts a background task (start_task): the thread shows it with the step's tasks, started or not. */
    background?: boolean;
}

/**
 * One agent tool call as saved on the message that made it: the tool, its arguments and what came
 * back, with long text capped by the server (`truncated` holds the original sizes). Views show a call
 * by its tool (design-docs/67). Terminal commands keep their own record (`TerminalExecution`).
 */
export interface ToolCall {
    id: string;
    tool: string;
    args: Record<string, unknown>;
    // MCP calls can wait for the user's approval and be rejected (see McpServers.tsx).
    status: 'awaiting_approval' | 'running' | 'completed' | 'failed' | 'rejected' | 'interrupted' | 'unknown';
    output?: string;
    error?: string;
    createdAt?: number;
    durationMs?: number;
    truncated?: Record<string, number>;
}

/** A code-running tool call in the shape code views use (see `codeCallsOf`). */
export interface CodeExecution {
    id: string;
    createdAt?: number;
    tool: string;
    purpose: string;
    code: string;
    status: 'running' | 'completed' | 'failed' | 'interrupted' | 'unknown';
    output?: string;
    error?: string;
}

export interface WorkflowDefinition {
    name: string; overview: string; prompt?: string; source?: unknown; deliverables: string[];
    /** When it runs unattended; a proposal may leave out the machine's values (timezone, model). */
    schedule?: Partial<ScheduleConfig>;
    parameters?: { name: string; label: string; type?: 'text' | 'number' | 'boolean' | 'select'; description?: string;
        required?: boolean; default?: string | number | boolean; options?: string[]; allow_custom?: boolean }[];
    steps?: { id: string; instructions: string; description?: string; next?: string;
        checkers?: { id: string; condition: string; when?: 'before' | 'during' | 'after'; on_fail?: string }[] }[];
}

/** An earlier result a request is about: a chart, table, report or file (by its id). */
export interface ThreadReference {
    kind: 'chart' | 'table' | 'report' | 'file';
    id: string;
    label: string;
}

export interface TextTurn {
    progressSteps?: ProgressStep[];
    /** The run's checklist plan as last written on this agent message (design-docs/64). */
    plan?: PlanItem[];
    /** The plan's short title (the agent's `Plan:` line). */
    planTitle?: string;
    externalReferenceId?: string;
    /** A user message sent to a workflow run (steering while running, or a reply that resumes it). */
    workflowMessage?: { runId: string; messageId: string; status: 'queued' | 'received'; kind?: 'steering' | 'reply' };
    kind: 'text';
    id: string;
    displayId: string;
    /** clarify carries `options`; explain has none. */
    textKind: 'clarify' | 'explain';
    presentation?: 'long_response';
    /** Markdown: the question preamble, or the answer. */
    content: string;
    /** The user's message (design-docs/58): a turn with a prompt and no
     *  content is a user message node; the agent's reply follows as its own node. */
    prompt?: string;
    /** The message continues a run that was stopped before it finished; the thread shows that stop before it. */
    afterStop?: true;
    /** The message was sent by the app, not typed: a repair of an app that failed when it opened, or a follow-up
     *  because background tasks ended or reached their check-in with no run following them. */
    auto?: 'app-repair' | 'task-wake';
    /** The background tasks an automatic follow-up (`auto: 'task-wake'`) is about. */
    taskIds?: string[];
    /** Files and images the user attached to `prompt`. */
    attachments?: string[];
    /** Each attachment's path in scratch/, by name, so its chip can show a preview (absent for older messages). */
    attachmentPaths?: Record<string, string>;
    /** Earlier results the user's message is about, shown with it like attachments. */
    references?: ThreadReference[];
    /** A workflow run's outputs, in the order the run produced them. */
    outputIds?: string[];
    workflow?: {
        runId: string;
        status: string;
        stepId: string;
        calls: number;
        toolCalls?: number;
        activity?: string;
        pauseRequested?: boolean;
        interruptedResponse?: string;
        overview?: string;
        prompt?: string;
        deliverables?: string[];
        setup?: { parameters: Record<string, string | number | boolean>; instructions: string };
        activeTool?: { id: string; tool: string; step_id: string; details: Record<string, string>; input?: Record<string, unknown> };
        appliedMessageIds?: string[];
        planRevision?: number;
        planReviewPending?: boolean;
        planHistory?: { revision: number; reason: string; steps: NonNullable<TextTurn['workflow']>['steps'];
            checks: NonNullable<NonNullable<TextTurn['workflow']>['checks']> }[];
        terminalRequest?: { id: string; argv: string[]; cwd: string; purpose: string; timeout_seconds: number;
            dangerouslyDisableSandbox?: boolean; sandboxDisablingReason?: string; sandboxFilesystem?: TerminalFilesystemPolicy };
        dataOperation?: DataOperation;
        interactionId?: string;
        /** A connection setup file the paused run waits for the user to connect (design-docs/82). */
        setupFile?: { path: string; title: string };
        questions?: ClarificationQuestion[];
        steps: { id: string; description?: string; instructions: string; status: 'pending' | 'current' | 'reviewing' | 'passed' | 'failed' | 'visited' | 'completed'; checkIds?: string[];
            elapsedSeconds?: number;
            next?: string; checkers?: { id: string; condition?: string; when?: 'before' | 'during' | 'after'; on_fail?: string }[];
            assessment?: { status: string; explanation: string; evidence_ids: string[] } }[];
        outputVersions: Record<string, string>;
        artifacts?: { nodeId: string; chartId?: string; stepId?: string; planRevision: number }[];
        checks?: { id: string; status: string; explanation: string }[];
        transitions?: { from: string; to: string; reason: string; plan_revision?: number }[];
        log?: { id: string; tool: string; text: string; call?: number; step_id?: string; plan_revision?: number; details?: Record<string, string>; input?: Record<string, unknown> }[];
    };
    executions?: TerminalExecution[];
    /** Every other tool call of the message, in the order they ran. */
    toolCalls?: ToolCall[];
    /** clarify only (empty/undefined ⇒ a plain explanation). */
    options?: ClarificationQuestion[];
    /** Display-only immutable loading alternatives for a data-operation pause. */
    dataOperation?: DataOperation;
    /** A user-confirmed form artifact that owns the canvas while focused. */
    form?: FormArtifact;
    /** True once the user has responded to THIS question or form — it then locks
     *  (read-only). The response itself is the user message that follows it. */
    answered?: boolean;
    /**
     * The thread node this turn FOLLOWS (design-docs/42) — the SINGLE authored
     * edge that places the turn in the thread. Captured once at ask time: the
     * table the user asked from (a fresh turn), or the previous node in the run
     * (a chained follow-up / the turn being answered). Branching = two nodes
     * sharing a parent. This fully replaces the old inferred positioning
     * (sourceTableId / resultTableId / conversationId), which are now deprecated.
     */
    parentNodeId: string;
    /** The chart the user was on when this turn was created — canvas provenance
     *  only (focusing the turn keeps this chart on the canvas). NOT positioning. */
    sourceChartId?: string;
    /**
     * A run's closing answer: the chart, app or map the run last brought into view. Focusing the answer
     * shows it, which matters when the run changed an app or map in place: that adds nothing to the thread,
     * so the nearest item before the answer would be an older table.
     */
    canvasTarget?: { type: 'chart'; chartId: string } | { type: 'file'; fileName: string };
    actionId?: string;
    /**
     * §12 opaque resume token — set iff the backend stamped a trajectory on the
     * emitting event (continuation opt-in). Absent ⇒ followups are fresh turns.
     */
    resume?: {
        trajectory: any[];
        completedStepCount: number;
        operationId?: string;
    };
    startedAt?: number;
    createdAt: number;
}

// Define data cleaning message types
export type DataCleanTableOutput = {
    name: string;
    context: string;
    content: {
        type: 'csv' | 'image_url' | 'web_url';
        value: string;
        incomplete?: boolean;
    };
};

export interface DataCleanBlock {
    id: string; // the id of the item

    items: DataCleanTableOutput[]; // the items that are cleaned in this block

    derive: {
        sourceId: string | undefined; // the source of the block that leads to this block
        prompt: string;
        artifacts: {type: 'image_url' | 'web_url', value: string}[]; // images sent along with the prompt
    }

    // For output messages  
    dialogItem?: any; // Store the dialog item from the model response
}

/**
 * A connection form stored on a thread turn, from before connections were `.connection.json` setup files
 * (design-docs/82). Old threads still show what it connected.
 */
export interface ConnectorFormPrompt {
    sourceType: string;                 // loader registry key, e.g. "postgresql"
    status?: 'pending' | 'connected';   // pending = awaiting connect; connected = done
    connectorId?: string;               // set once connected
    connectionName?: string;            // display name of the created connection
    tableCount?: number;                // optional: tables discovered on connect
}

/**
 * Shared shape of agent-proposed setup forms (configure skill). Each form is a
 * prefilled artifact the user reviews and submits through the same API as the
 * matching manual dialog.
 */
interface SetupFormBase {
    title: string;
}

/** An existing item the agent proposed to revise; the user may update it or save a new one. */
export interface SetupFormTarget {
    id: string;
    name: string;
}

export interface ConnectorFormArtifact extends SetupFormBase {
    kind: 'connector';
    connector: ConnectorFormPrompt;
}

/** A workflow's `schedule:` block (design-docs/78): when and how the local scheduler runs it unattended. */
export interface ScheduleConfig {
    model_id: string; timezone: string;
    time?: string; weekdays?: number[]; day_of_month?: number;
    every?: number; unit?: 'hours' | 'minutes'; start_time?: string; end_time?: string;
    enabled?: boolean; auto_approve?: boolean; max_retries?: number;
    /** Each scheduled run continues the previous run's session, until it holds `max_runs_per_session` runs (design-docs/79). */
    continue_session?: boolean; max_runs_per_session?: number;
    /** Language for the run's reports and messages; unattended runs cannot read the app language. */
    language?: string;
    setup?: { parameters: Record<string, string | number | boolean>; instructions: string };
}

/** A schedule form from before schedules were part of workflows; old threads still show it. */
export interface ScheduleFormArtifact extends SetupFormBase {
    kind: 'schedule';
    schedule: { config: Partial<ScheduleConfig> & { name?: string }; status?: 'pending' | 'saved' };
}

export interface SessionsFormArtifact extends SetupFormBase {
    kind: 'sessions';
    sessions: {
        /** Sessions listed in the panel; each is renamed, opened, or deleted on its own. */
        items: {
            sessionId: string; currentName: string; suggestedName?: string; reason?: string;
            current?: boolean; updatedAt?: string; tableCount?: number; chartCount?: number; deleted?: boolean; renamed?: boolean;
        }[];
        open?: { sessionId: string; displayName: string };
    };
}

export interface WorkflowFormArtifact extends SetupFormBase {
    kind: 'workflow';
    workflow: {
        content: string;
        definition: WorkflowDefinition;
        /** Saved user workflow (by path) this proposal revises, with its current schedule. */
        target?: SetupFormTarget & { schedule?: ScheduleConfig };
        /** `scheduled`: the saved file has a schedule. */
        saved?: { path: string; content_hash: string; scheduled?: boolean };
        /** Problems in the definition's schedule the agent could not settle; the user resolves them before saving. */
        scheduleIssues?: string[];
    };
}

/** A server the agent proposed to add; the user reviews it, types any secrets, and adds it. */
export interface McpServerProposal {
    name: string;
    transport: 'http' | 'sse' | 'stdio';
    url?: string;
    auth?: { type: 'none' | 'header' | 'oauth'; header?: string; client_id?: string; scope?: string };
    command?: string;
    args?: string[];
    cwd?: string;
    /** Environment variables the local server needs; the user types their values. */
    envNames?: string[];
    reason?: string;
    /** The server's ID once the user added it. */
    addedId?: string;
}

export interface McpFormArtifact extends SetupFormBase {
    kind: 'mcp';
    mcp: {
        add: McpServerProposal[];
        /** Switches for existing servers and tools; applied together with the mode. */
        changes: { serverId: string; serverName: string; enabled?: boolean; tools?: { name: string; enabled: boolean }[]; reason?: string }[];
        mode?: 'off' | 'ask' | 'auto';
        currentMode?: 'off' | 'ask' | 'auto';
        applied?: boolean;
    };
}

/**
 * The agent's request that the user sign in to a service (design-docs/72): a built-in one, or one the agent wrote a
 * spec for (where the key goes, how). The agent supplies only the explanation and steps; the card's controls are the
 * app's. Never holds a token, key or sign-in code.
 */
export interface SignInFormArtifact extends SetupFormBase {
    kind: 'signin';
    signin: {
        provider: string;
        providerName: string;
        /** The sign-in as proposed and checked by the server (a card read from a saved session checks it again). */
        spec?: SignInSpec;
        verified?: boolean;
        /** A different spec under the name of one the user saved: saving a key replaces it. */
        replaces?: boolean;
        reason: 'gated' | 'private' | 'rate_limit' | 'terms' | 'rejected' | 'unauthorized' | 'other';
        explanation: string;
        unlocks?: string;
        /** Steps on the service's own site (links checked by the server, and again by the card). */
        steps: { text: string; url?: string }[];
        prefer?: 'reuse' | 'device' | 'token';
        /** How the user answered: signed in (or was already, and continued), continued without, or replied in the chat instead. */
        status: 'pending' | 'signed_in' | 'declined' | 'replied';
        login?: string;
    };
}

/** A connected source the agent showed in the conversation (`show_source`): its card opens the source's catalog browser. */
export interface SourceFormArtifact extends SetupFormBase {
    kind: 'source';
    source: {
        connectorId: string;
        name: string;
        /** Loader registry key, for the card's icon. */
        sourceType?: string;
        /** The catalog table to open at, when the agent pointed at one. */
        tablePath?: string[];
        tableName?: string;
        tableCount?: number;
    };
}

/** Canvas-owning form artifacts. Add future setup form kinds to this union. */
export type FormArtifact = ConnectorFormArtifact | ScheduleFormArtifact | SessionsFormArtifact | WorkflowFormArtifact
    | McpFormArtifact | SignInFormArtifact | SourceFormArtifact;

// Data source types for tracking where data originated
export type DataSourceType = 'paste' | 'file' | 'url' | 'stream' | 'database' | 'example' | 'extract';

// Configuration for data source refresh behavior
// Note: For database sources, connection details are stored in DuckDB backend,
// not in the frontend. Frontend only manages refresh timing/toggle.
export interface DataSourceConfig {
    type: DataSourceType;
    
    // For URL/stream sources - the URL to fetch data from
    url?: string;
    
    // Refresh interval in seconds (used for streams and database auto-refresh)
    refreshIntervalSeconds?: number;
    
    // For database sources - the DuckDB table name (backend knows how to refresh it)
    databaseTable?: string;
    
    // Whether auto-refresh is enabled (frontend controls this for all source types)
    autoRefresh?: boolean;
    
    // Last refresh timestamp
    lastRefreshed?: number;
    
    // Original file name (for file uploads)
    fileName?: string;
    
    // Whether this table can be refreshed (backend has connection info)
    canRefresh?: boolean;

    // Set when a refresh found the source table gone; the rows are the copy loaded before
    missing?: { checkedAt: number; message: string };

    // Connector ID (for tables loaded via a DataConnector)
    connectorId?: string;

    // The original table name before backend sanitization (e.g. "Sales Report 2024")
    originalTableName?: string;
    importedFrom?: { connectorId: string; tableKey: string };
    loadQuery?: { sourceTable?: string; query: Record<string, unknown> };
}

export type InputTableSource =
    | {
        kind: 'connector';
        connectorId: string;
        sourceTable: { id: string; name: string };
        path: string[];
        workspaceTableId?: string;
    }
    | {
        kind: 'workspace';
        tableId: string;
    };

export interface InputTableColumn {
    name: string;
    type: Type;
    sourceType?: string;
    description?: string;
    levels?: any[];
    levelCounts?: number[];
    distinctCount?: number;
    nullCount?: number;
}

export interface FieldSemanticsInfo {
    semanticType?: string;
    intrinsicDomain?: [number, number];
    unit?: string;
    sortOrder?: any[];
    /** Value a diverging color scale pivots on (Flint `divergingMidpoint`). */
    divergingMidpoint?: number;
    /** Colours pinned to values of the field wherever it is drawn (Flint `colors`): `{ "Republican": "#d62728" }`. */
    colors?: Record<string, string>;
    displayName?: string;
    /** What the agent authored; layered over every inference result. Not sent to Flint. */
    authored?: Omit<FieldSemanticsInfo, 'authored'>;
}

export interface TableSemanticsInfo {
    tableId: string;
    fields: Record<string, FieldSemanticsInfo>;
    /** Background inference has covered this table (absent on tables it has not, and on sessions saved before this was recorded). */
    inferred?: boolean;
}

export interface InputTableSnapshot {
    columns: InputTableColumn[];
    rowCount: number | null;
    capturedAt: number;
    contentHash?: string;
}

export interface InputTablePreview {
    tableId: string;
    rows: Record<string, unknown>[];
    fetchedAt: number;
    contentHash?: string;
}

export interface InputTable {
    kind: 'input-table';
    id: string;
    displayId: string;
    source: InputTableSource;
    snapshot: InputTableSnapshot;
    description: string;
    sourceConfig?: DataSourceConfig;
    addedAt: number;
    dataProvenance?: DataProvenance;
}

export interface DictTable {
    kind: 'table'; // discriminant for ThreadNode union
    id: string; // name/id of the table
    displayId: string; // display id of the table 
    dataProvenance?: DataProvenance;
    
    names: string[]; // column names
    metadata: {[key: string]: {
        type: Type,
        levels: any[],
        // Parallel to `levels` (same order); only populated when `levels`
        // was filled by the backend column-stats pass (design-doc 31).
        // When `levels` is curated (chart-gallery / LLM) this stays undefined
        // and the column filter checklist hides the count column.
        levelCounts?: number[],
        // Total distinct non-null values; drives the filter popover variant
        // (≤ 100 → checklist, > 100 → keyword search).
        distinctCount?: number,
        nullCount?: number,
        description?: string,
    }}; // metadata of the table

    rows: any[]; // table content, each entry is a row
    derive?: { // how is this table derived
        source: string[], // which tables are this table computed from
        inputSources?: ComputationInputSource[], // durable data/file inputs used by the computation
        code: string,
        codeSignature?: string, // HMAC-SHA256 signature proving code was generated by the server
        outputVariable: string, // the Python variable name containing the result DataFrame (required)
        explanation?: {
            code: string, // explanation of the code
            concepts: {
                field: string,
                explanation: string
            }[]
        },
        dialog: any[], // the log of how the data is derived with LLM (the LLM conversation log)
        trigger: Trigger,
        status?: DeriveStatus, // lifecycle state (new — completed tables may omit for backward compat)
    };
    virtual: {
        tableId: string; // the canonical server-side table name (sanitized)
        rowCount: number; // total number of rows (rows.length may be a sample)
    };
    description: string; // table-level description sourced from the loader (read-only). Empty string when none.

    /** Authored thread edge. Data provenance remains in `derive`. */
    parentNodeId?: string;
    /** When the table was produced; orders it among the other followers of its parent. */
    createdAt?: number;
    /** The artifact this one replaced when the agent fixed it (it was deleted). */
    replaced?: ReplacedArtifact;

    source?: DataSourceConfig;
    
    // Content hash for detecting data changes during refresh
    // Used to avoid unnecessary derived table recalculations when data hasn't changed
    contentHash?: string;
}

export type TableNode = InputTable | DictTable;

export function createDictTable(
    id: string, rows: any[], 
    derive: {
        code: string, codeSignature?: string, outputVariable: string, 
        explanation?: {
            code: string, 
            concepts: {field: string, explanation: string}[]}, 
            source: string[], 
            dialog: any[], 
            trigger: Trigger
        } | undefined = undefined,
    virtual: {tableId: string, rowCount: number} = { tableId: id, rowCount: rows.length },
    description: string = '',
    source: DataSourceConfig | undefined = undefined,
) : DictTable {
    
    let names = Object.keys(rows[0])

    return {
        kind: 'table' as const,
        id,
        displayId: `${id}`,
        names, 
        rows,
        metadata: names.reduce((acc, name) => {
            const colValues = rows.map(r => r[name]);
            const inferred = inferTypeFromValueArray(colValues);
            return {
                ...acc,
                [name]: {
                    type: refineTemporalType(colValues, inferred),
                    levels: []
                }
            };
        }, {}),
        derive,
        virtual,
        description,
        source,
    }
}

export type Chart = { 
    id: string, 
    chartType: string, 
    encodingMap: EncodingMap, 
    tableRef: string, 
    source: "user" | "trigger",
    config?: Record<string, any>,  // additional chart properties defined by the chart template
    title?: string,  // AI-generated chart title (from the analyst's visualize action)
    subtitle?: string,  // factual scope, period, aggregation, and units for the title
    titleKey?: string,  // analytical encoding fingerprint captured when title/subtitle were set
    themeId?: string,  // Flint theme preset id; undefined = Flint default
    scaleFactor?: number,  // zoom level applied by the resizer; undefined = 1 (no zoom)
    unread?: boolean,  // true for agent-generated charts the user hasn't focused yet; cleared on focus
}

/** Compute a key for title/subtitle staleness using the chart's analytical encoding. */
export function computeInsightKey(chart: Chart): string {
    return computeEncodingFingerprint(chart);
}

/**
 * Whether the chart's title and subtitle still describe it: written for this encoding, or for the same
 * chart turned on its side (x and y swapped, e.g. vertical bars made horizontal), which shows the same thing.
 */
export function chartTitleFits(chart: Pick<Chart, 'chartType' | 'encodingMap' | 'title' | 'titleKey'>): boolean {
    if (!chart.title || !chart.titleKey) return false;
    if (chart.titleKey === computeEncodingFingerprint(chart)) return true;
    const { x, y, ...rest } = chart.encodingMap;
    const turned = { ...rest, ...(y ? { x: y } : {}), ...(x ? { y: x } : {}) } as EncodingMap;
    return chart.titleKey === computeEncodingFingerprint({ chartType: chart.chartType, encodingMap: turned });
}

/**
 * Fingerprint of the chart's structural identity (what the chart depicts).
 * Includes chartType + sorted (channel, fieldID, aggregate) tuples — anything that
 * meaningfully changes what the chart depicts. Excludes config (purely cosmetic).
 */
export function computeEncodingFingerprint(chart: Pick<Chart, 'chartType' | 'encodingMap'>): string {
    const tuples = Object.entries(chart.encodingMap)
        .map(([ch, enc]) => `${ch}:${enc?.fieldID ?? ''}:${enc?.aggregate ?? ''}`)
        .sort();
    return `${chart.chartType}|${tuples.join('|')}`;
}

export let duplicateChart = (chart: Chart) : Chart => {
    return {
        id: `chart-${Date.now()- Math.floor(Math.random() * 10000)}`,
        chartType: chart.chartType,
        encodingMap: JSON.parse(JSON.stringify(chart.encodingMap)) as EncodingMap,
        tableRef: chart.tableRef,
        source: chart.source,
        config: chart.config ? JSON.parse(JSON.stringify(chart.config)) : undefined,
        scaleFactor: chart.scaleFactor,
    }
}

// visualization related definitions
export type EncodingMap = { [key in Channel]: EncodingItem; }

export interface EncodingItem {
    //channel: Channel, // the channel ID
    fieldID?: string, // the fieldID
    dtype?: "quantitative" | "nominal" | "ordinal" | "temporal",
    aggregate?: AggrOp,
    //sort?: "ascending" | "descending" | string,
    sortOrder?: "ascending" | "descending", // 
    sortBy?: undefined | string, // what values are used to sort the encoding
    scheme?: string
}



/**
 * ChartTemplate extends the library's ChartTemplateDef with a UI icon.
 * The library definition is icon-free for reusability; this type adds
 * the React element used in the Data Formulator UI.
 */
export type ChartTemplate = ChartTemplateDef & {
    icon: any;
}

export const AGGR_OP_LIST = ["count", "sum", "average"] as const

export type AggrOp = typeof AGGR_OP_LIST[number];
export type Channel = typeof channels[number];

export interface EncodingDropResult {
    channel: Channel
}

export interface ConnectorAuthPath {
    id: string;
    label: string;
    description?: string;
    fields: string[];
    required_fields?: string[];
    kind: 'credentials' | 'ambient' | 'delegated_login' | 'token_exchange';
    default?: boolean;
    /** Optional in-app CLI sign-in (local mode only), e.g. `az login`. */
    cli_login?: {
        provider: string;
        label: string;
        status_url: string;
        login_url: string;
    };
}

/** A registered connector instance from GET /api/connectors */
export interface ConnectorInstance {
    id: string;
    source_type: string;
    type_name?: string;
    display_name: string;
    icon: string;
    connected: boolean;
    /** Backend signals that the vault has stored credentials for this
     *  connector + identity. Used by the connect form to render a placeholder
     *  hint (••••••••) on sensitive fields whose values aren't returned. */
    has_stored_credentials?: boolean;
    /** Backend signals that SSO token exchange can auto-connect this source. */
    sso_auto_connect?: boolean;
    deletable?: boolean;
    params_form: Array<{name: string; type: string; required: boolean; default?: string | number | boolean; options?: string[]; advanced?: boolean; description?: string; sensitive?: boolean; tier?: 'connection' | 'auth' | 'filter'}>;
    pinned_params: Record<string, string>;
    configured_params?: Record<string, string | number | boolean> | null;
    /** Which instance this connector points at (cluster, host, bucket…), resolved by the loader. */
    connection_identity?: string;
    hierarchy: Array<{key: string; label: string}>;
    effective_hierarchy: Array<{key: string; label: string}>;
    auth_mode?: string;
    auth_paths?: ConnectorAuthPath[];
    auth_instructions?: string;
    delegated_login?: { login_url: string; label?: string; params?: string[] } | null;
}
