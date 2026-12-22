import { TFunction } from 'i18next';

export interface DataLoadingQuickAction {
    kind: string;
    label: string;
}

/** What the user already has; quick actions suggest the next step (connect, explore, automate). */
export interface QuickActionContext {
    hasUserSources: boolean;
    hasSessions: boolean;
    hasWorkflows: boolean;
    /** Whether the deployment offers workflows at all. */
    canWorkflow?: boolean;
    canSchedule: boolean;
    hasSchedules: boolean;
}

/**
 * One-tap quick actions above the composer. Listing connected data
 * is always first; the second rotates, by `seed` in [0, 1), among next steps that
 * fit what the user already has.
 */
export function buildDataLoadingQuickActions(
    t: TFunction,
    context?: QuickActionContext,
    seed = 0,
): DataLoadingQuickAction[] {
    const label = (key: string, defaultValue: string) => t(`upload.agentChatQuickAction.${key}`, { defaultValue });
    const action = (kind: string, label: string) => ({ kind, label });
    const nextSteps = [
        action('connect', label('connect', 'Help me connect a database or data source')),
        context?.hasSessions && !context.hasWorkflows && context.canWorkflow !== false
            && action('workflow', label('workflowFromSession', 'Turn my last analysis into a workflow')),
        context?.canSchedule && context.hasWorkflows && !context.hasSchedules
            && action('schedule', label('scheduleWorkflow', 'Schedule a workflow to run daily')),
    ].filter((item): item is DataLoadingQuickAction => !!item);
    // Without a connected source, connecting is the only sensible next step.
    const next = context && !context.hasUserSources ? nextSteps[0]
        : nextSteps[Math.min(nextSteps.length - 1, Math.floor(seed * nextSteps.length))];
    return [action('ask', label('askConnected', 'List tables from my connected sources')), next];
}

/** What a blank session offers to ask the agent: listing data, then what the deployment allows (a recurring
 *  workflow, a new source, tools to find data online on the user's own computer). */
export function buildSessionStartPrompts(t: TFunction, allows: { workflows: boolean; schedules: boolean; connectors: boolean; local: boolean }): string[] {
    const label = (key: string, defaultValue: string) => t(`upload.sessionStart.${key}`, { defaultValue }) as string;
    return [
        label('list', "Show me what's in my connected sources"),
        allows.workflows && (allows.schedules ? label('scheduledWorkflow', 'I want to create a recurring workflow to create reports')
            : label('workflow', 'I want to create a reusable workflow to create reports')),
        allows.connectors && label('connect', 'Walk me through connecting a new data source'),
        allows.local && label('discover', 'Help me set up tools to discover data online'),
    ].filter((text): text is string => !!text);
}
