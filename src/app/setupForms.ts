// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Form artifacts the agent opens: the session panel and sign-in cards, through one `interact` event shape. This
 * module converts the event into the persisted `FormArtifact` and summarizes a form for thread labels, including
 * the connector, MCP and workflow forms of threads from before those became setup files (design-docs/82).
 */

import type { FormArtifact } from '../components/ComponentType';
import type { SignInSpec } from './accounts';

type FormEvent = Record<string, any>;


// Direct-apply requests are honored only for forms created by a live agent
// stream in this page. They are never persisted, so a reloaded or imported
// session cannot submit a setup change without the user.
const liveAutoSubmit = new Set<string>();

/** Mark a form turn just created from a live `auto_submit` event. */
export function requestAutoSubmit(turnId: string): void {
    liveAutoSubmit.add(turnId);
}

/** Consume a pending direct-apply request; true at most once per request. */
export function takeAutoSubmit(turnId: string): boolean {
    return liveAutoSubmit.delete(turnId);
}

/** Convert an `interact` form event into the artifact stored on its text turn. Its `auto_submit` request is
 *  registered separately with `requestAutoSubmit`. */
export function formArtifactFromEvent(form: FormEvent): FormArtifact {
    const title = String(form.title || '');
    switch (form.kind) {
        case 'sessions': {
            const sessions = form.sessions || {};
            return {
                kind: 'sessions', title: title || 'Sessions',
                sessions: {
                    items: (sessions.items || []).map((item: FormEvent) => ({
                        sessionId: String(item.session_id), currentName: String(item.current_name ?? ''),
                        ...(item.suggested_name ? { suggestedName: String(item.suggested_name) } : {}),
                        ...(item.current === true ? { current: true } : {}),
                        ...(item.reason ? { reason: String(item.reason) } : {}),
                        ...(item.updated_at ? { updatedAt: String(item.updated_at) } : {}),
                        ...(typeof item.table_count === 'number' ? { tableCount: item.table_count } : {}),
                        ...(typeof item.chart_count === 'number' ? { chartCount: item.chart_count } : {}),
                    })),
                    ...(sessions.open ? { open: {
                        sessionId: String(sessions.open.session_id), displayName: String(sessions.open.display_name ?? ''),
                    } } : {}),
                },
            };
        }
        case 'signin': {
            const signin = form.signin || {};
            const reasons = ['gated', 'private', 'rate_limit', 'terms', 'rejected', 'unauthorized', 'other'];
            const methods = ['reuse', 'device', 'token'];
            const authTypes = ['bearer', 'header', 'query', 'basic'];
            const providerName = String(signin.provider_name || signin.provider || '');
            const raw = signin.spec || {};
            const strings = (value: unknown) => Array.isArray(value) ? value.map(String) : [];
            // Only the spec's known fields are kept, as plain strings.
            const spec = raw.id && authTypes.includes(raw.auth?.type) ? {
                id: String(raw.id), name: String(raw.name ?? providerName), send_to: strings(raw.send_to),
                auth: { type: raw.auth.type,
                    ...(raw.auth.name ? { name: String(raw.auth.name) } : {}),
                    ...(raw.auth.username_label ? { username_label: String(raw.auth.username_label) } : {}),
                    ...(raw.auth.secret_label ? { secret_label: String(raw.auth.secret_label) } : {}) },
                get_token: String(raw.get_token ?? ''), instructions: String(raw.instructions ?? ''),
                ...(raw.check ? { check: String(raw.check) } : {}),
                ...(raw.local && typeof raw.local === 'object' ? { local: {
                    ...(Array.isArray(raw.local.command) ? { command: strings(raw.local.command) } : {}),
                    ...(raw.local.file ? { file: String(raw.local.file) } : {}),
                    ...(raw.local.env ? { env: String(raw.local.env) } : {}),
                    ...(raw.local.fields && typeof raw.local.fields === 'object' ? { fields: Object.fromEntries(
                        Object.entries(raw.local.fields).map(([part, key]) => [part, String(key)])) } : {}),
                } } : {}),
                verified: raw.verified === true, methods: strings(raw.methods).filter(method => methods.includes(method)) as SignInSpec['methods'],
                domains: strings(raw.domains),
            } : undefined;
            return {
                kind: 'signin', title: title || `Sign in to ${providerName}`,
                signin: {
                    provider: String(signin.provider ?? ''),
                    providerName,
                    ...(spec ? { spec } : {}),
                    ...(typeof signin.verified === 'boolean' ? { verified: signin.verified } : {}),
                    ...(signin.replaces === true ? { replaces: true } : {}),
                    reason: reasons.includes(signin.reason) ? signin.reason : 'other',
                    explanation: String(signin.explanation ?? ''),
                    ...(signin.unlocks ? { unlocks: String(signin.unlocks) } : {}),
                    steps: (Array.isArray(signin.steps) ? signin.steps : []).map((step: FormEvent) => ({
                        text: String(step.text ?? ''), ...(step.url ? { url: String(step.url) } : {}),
                    })),
                    ...(methods.includes(signin.prefer) ? { prefer: signin.prefer } : {}),
                    status: 'pending',
                    ...(signin.signed_in && signin.login ? { login: String(signin.login) } : {}),
                },
            };
        }
        default:
            throw new Error(`Unsupported form artifact kind: ${String(form.kind)}`);
    }
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

/** One-line status of a form artifact for the data thread. */
export function formArtifactStatus(form: FormArtifact): string {
    switch (form.kind) {
        case 'connector':
            return form.connector.status === 'connected'
                ? `Connected to ${form.connector.connectionName || form.connector.sourceType}`
                : form.title;
        case 'schedule':
            return form.schedule.status === 'saved' ? `Saved schedule: ${form.schedule.config.name || form.title}` : form.title;
        case 'sessions': {
            const { items } = form.sessions;
            const deleted = items.filter(item => item.deleted).length;
            const renamed = items.filter(item => item.renamed && !item.deleted).length;
            const changes = [renamed && `renamed ${renamed}`, deleted && `deleted ${deleted}`].filter(Boolean);
            return changes.length ? `${form.title}: ${changes.join(', ')} of ${plural(items.length, 'session')}` : form.title;
        }
        case 'mcp': {
            const { mcp } = form;
            const added = mcp.add.filter(item => item.addedId).length;
            const parts = [added && `added ${plural(added, 'server')}`, mcp.applied && 'applied changes'].filter(Boolean);
            return parts.length ? `${form.title}: ${parts.join(', ')}` : form.title;
        }
        case 'workflow': {
            const { workflow } = form;
            if (!workflow.saved) return form.title;
            const verb = workflow.target && workflow.saved.path === workflow.target.id ? 'Updated' : 'Saved';
            return `${verb}${workflow.saved.scheduled ? ' and scheduled' : ''} workflow: ${workflow.definition.name}`;
        }
        case 'signin': {
            const { signin } = form;
            if (signin.status === 'signed_in') {
                return signin.login ? `Signed in to ${signin.providerName} as @${signin.login}` : `Signed in to ${signin.providerName}`;
            }
            if (signin.status === 'declined') return `Continued without signing in to ${signin.providerName}`;
            return signin.status === 'replied' ? `Not signed in to ${signin.providerName} (replied in chat)` : form.title;
        }
        case 'source':
            return form.source.tableName ? `${form.source.name} · ${form.source.tableName}` : form.source.name;
    }
}

/** The artifact for a `source_shown` event: a connected source the agent put in the conversation. */
export function sourceArtifactFromEvent(source: FormEvent): FormArtifact | undefined {
    if (!source?.source_id) return undefined;
    const name = String(source.name || source.source_id);
    const tablePath = Array.isArray(source.table_path) && source.table_path.length ? source.table_path.map(String) : undefined;
    return {
        kind: 'source', title: name,
        source: {
            connectorId: String(source.source_id), name,
            ...(source.source_type ? { sourceType: String(source.source_type) } : {}),
            ...(tablePath ? { tablePath, tableName: String(source.table_name || tablePath[tablePath.length - 1]) } : {}),
            ...(typeof source.table_count === 'number' ? { tableCount: source.table_count } : {}),
        },
    };
}
