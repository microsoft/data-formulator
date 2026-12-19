// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * A setup file (design-docs/82) on the canvas: the form its kind calls for, over the file's content. Edits in the
 * form save back to the file (`onChange`); whether the setup took effect is the file's computed status.
 */

import React, { FC, useEffect, useMemo, useState } from 'react';
import { Alert, Box, Chip, Typography } from '@mui/material';
import CheckIcon from '@mui/icons-material/Check';
import { useSelector } from 'react-redux';
import { useTranslation } from 'react-i18next';
import { dump as dumpYaml, load as loadYaml } from 'js-yaml';
import type { DataFormulatorState } from '../app/dfSlice';
import { textVar } from '../app/layout';
import { setupFileKind, useSetupStatus, type ConnectionSpec, type ConnectionStatus, type McpSpec, type WorkflowStatus } from '../app/setupFiles';
import { ConnectionFileForm } from '../components/ConnectionFileForm';
import { McpFileForm } from '../components/McpFileForm';
import type { ScheduleConfig, WorkflowDefinition, WorkflowFormArtifact } from '../components/ComponentType';
import { WorkflowFormArtifactView } from './SetupFormArtifacts';
import { workflowApi } from './WorkflowSchedules';
import { readWorkspaceTextFile, saveWorkspaceTextFile } from '../app/workspaceService';

const parse = (fileName: string, content: string): { value?: any; error?: string } => {
    try {
        const value = setupFileKind(fileName) === 'workflow' ? loadYaml(content) : JSON.parse(content);
        return value && typeof value === 'object' && !Array.isArray(value) ? { value } : { error: 'not an object' };
    } catch (reason) {
        return { error: reason instanceof Error ? reason.message : String(reason) };
    }
};

const Frame: FC<{ children: React.ReactNode; fill?: boolean }> = ({ children, fill = false }) =>
    <Box sx={{ width: '100%', height: '100%', overflow: fill ? 'hidden' : 'auto', boxSizing: 'border-box' }}>
        <Box sx={{ width: '100%', maxWidth: fill ? 'none' : 624, height: fill ? '100%' : 'auto', mx: 'auto',
            px: { xs: 2, sm: 3, md: 4 }, pt: fill ? 0 : 1, pb: { xs: 3, md: 4 }, boxSizing: 'border-box' }}>{children}</Box>
    </Box>;

export const SetupFileView: FC<{
    fileName: string;
    content: string;
    contentHash?: string;
    /** Save revised content; absent when the file is read-only. */
    onChange?: (content: string) => void;
    /** A connection file became connected (a paused workflow run resumes). */
    onConnected?: (status: ConnectionStatus) => void;
}> = ({ fileName, content, contentHash, onChange, onConnected }) => {
    const { t } = useTranslation();
    const kind = setupFileKind(fileName);
    const parsed = useMemo(() => parse(fileName, content), [fileName, content]);
    const connectionStatus = useSetupStatus(kind === 'connection' ? fileName : undefined, contentHash) as ConnectionStatus | undefined;
    if (parsed.error) {
        return <Frame><Alert severity="warning" sx={{ mt: 2 }}>{t('setupFile.unreadable', { error: parsed.error })}</Alert></Frame>;
    }
    if (kind === 'connection') {
        return <Frame fill={connectionStatus?.state === 'connected'}>
            <ConnectionFileForm fileName={fileName} spec={parsed.value as ConnectionSpec} contentHash={contentHash} onConnected={onConnected}
                onChange={onChange && (spec => onChange(`${JSON.stringify(spec, null, 2)}\n`))} />
        </Frame>;
    }
    if (kind === 'mcp') {
        return <Frame><McpFileForm fileName={fileName} spec={parsed.value as McpSpec} contentHash={contentHash} readOnly={!onChange} /></Frame>;
    }
    return <WorkflowFileView fileName={fileName} spec={parsed.value} contentHash={contentHash} />;
};

/** A workflow draft: the workflow view with Save and Run, and whether the user's workflows hold it. */
const WorkflowFileView: FC<{ fileName: string; spec: Record<string, unknown>; contentHash?: string }> = ({ fileName, spec, contentHash }) => {
    const { t } = useTranslation();
    const status = useSetupStatus(fileName, contentHash) as WorkflowStatus | undefined;
    const parentNodeId = useSelector((state: DataFormulatorState) => state.fileNodes.find(node => node.path === fileName)?.id);
    const { revises, ...definition } = spec;
    const revisesPath = typeof revises === 'string' ? revises.replace(/^workflows:\/\//, '') : undefined;
    // The saved workflow a revision updates: its name, and its schedule's machine values (timezone, model) to keep.
    const [target, setTarget] = useState<WorkflowFormArtifact['workflow']['target']>();
    useEffect(() => {
        setTarget(undefined);
        if (!revisesPath) return;
        let cancelled = false;
        void workflowApi<{ content?: string }>('read', { path: revisesPath }).then(saved => {
            if (cancelled) return;
            const savedDefinition = (saved.content ? loadYaml(saved.content) : {}) as { name?: string; schedule?: ScheduleConfig };
            setTarget({ id: revisesPath, name: savedDefinition.name || revisesPath,
                ...(savedDefinition.schedule ? { schedule: savedDefinition.schedule } : {}) });
        }).catch(() => { /* not one of the user's workflows: the status says so */ });
        return () => { cancelled = true; };
    }, [revisesPath]);
    const form: WorkflowFormArtifact = {
        kind: 'workflow', title: String(definition.name || fileName),
        workflow: { content: dumpYaml(definition, { lineWidth: -1 }), definition: definition as unknown as WorkflowDefinition,
            ...(target ? { target } : {}) },
    };
    const saved = status?.state === 'saved';
    const label = status && t(`setupFile.state.${status.state === 'unknown_target' ? 'unknownTarget' : status.state === 'not_saved' ? 'notSaved' : status.state}`,
        { path: status.path || '', revises: status.revises || '' });
    return <Box sx={{ height: '100%', overflow: 'auto', boxSizing: 'border-box' }}>
        <Box sx={{ width: '100%', maxWidth: 900, mx: 'auto', px: { xs: 2, sm: 3 }, pb: 2, boxSizing: 'border-box' }}>
            {status && <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1 }}>
                <Chip size="small" variant="outlined" color={saved ? 'success' : 'default'} icon={saved ? <CheckIcon /> : undefined}
                    label={label} sx={{ height: 22, fontSize: textVar.xs, maxWidth: '100%' }} />
                {status.state === 'invalid' && <Typography sx={{ fontSize: textVar.xs, color: 'warning.main' }}>{status.error}</Typography>}
            </Box>}
            <WorkflowFormArtifactView key={`${fileName}:${contentHash}`} id={fileName} form={form} parentNodeId={parentNodeId} />
        </Box>
    </Box>;
};

/**
 * A setup file read from the workspace, outside the file canvas (a paused workflow run waiting for its connection):
 * its form, saving the user's edits back to the file.
 */
export const SetupFileOnDisk: FC<{ fileName: string; onConnected?: (status: ConnectionStatus) => void }> = ({ fileName, onConnected }) => {
    const { t } = useTranslation();
    const [file, setFile] = useState<{ content: string; hash: string }>();
    const [error, setError] = useState('');
    const latest = React.useRef(file);
    latest.current = file;
    useEffect(() => {
        let cancelled = false;
        readWorkspaceTextFile(fileName).then(read => { if (!cancelled) setFile({ content: read.content, hash: read.content_hash || '' }); })
            .catch(reason => { if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason)); });
        return () => { cancelled = true; };
    }, [fileName]);
    const save = async (content: string) => {
        const current = latest.current;
        if (!current) return;
        setFile({ ...current, content });
        try {
            const saved = await saveWorkspaceTextFile(fileName, content, current.hash);
            setFile({ content: saved.content, hash: saved.content_hash || '' });
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : String(reason));
        }
    };
    if (error) return <Alert severity="error">{t('setupFile.unreadable', { error })}</Alert>;
    if (!file) return null;
    return <SetupFileView fileName={fileName} content={file.content} contentHash={file.hash} onChange={content => void save(content)}
        onConnected={onConnected} />;
};
