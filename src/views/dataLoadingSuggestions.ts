import { TFunction } from 'i18next';

/** What a blank session offers to ask the agent: summarizing data, then what the deployment allows (a recurring
 *  workflow, a new source, tools to find data online on the user's own computer). */
export function buildSessionStartPrompts(t: TFunction, allows: { workflows: boolean; schedules: boolean; connectors: boolean; local: boolean }): string[] {
    const label = (key: string, defaultValue: string) => t(`upload.sessionStart.${key}`, { defaultValue }) as string;
    return [
        label('summary', 'Help me summarize what data I had connected'),
        allows.workflows && (allows.schedules ? label('scheduledWorkflow', 'I want to create a recurring workflow to create reports')
            : label('workflow', 'I want to create a reusable workflow to create reports')),
        allows.connectors && label('connect', 'Walk me through connecting a new data source'),
        allows.local && label('discover', 'Help me set up tools to discover data online'),
    ].filter((text): text is string => !!text);
}
