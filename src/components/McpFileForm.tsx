// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * The form of a `.mcp.json` setup file (design-docs/82): MCP servers to add, switches for existing servers and
 * tools, and the approval mode, in the standard `mcpServers` configuration shape. The user types any keys in the
 * add form and confirms each change; the file's status (added, applied) is computed by the server, never stored.
 */

import React, { useEffect } from 'react';
import { Alert, Box, Button, Chip, Typography } from '@mui/material';
import ExtensionOutlinedIcon from '@mui/icons-material/ExtensionOutlined';
import CheckIcon from '@mui/icons-material/Check';
import { useTranslation } from 'react-i18next';
import { textVar } from '../app/layout';
import { weight } from '../app/tokens';
import { notifySetupChanged, useSetupStatus, type McpEntry, type McpSpec, type McpStatus } from '../app/setupFiles';
import { AddServerForm, useMcpSettings } from './McpServers';

const location = (entry: McpEntry) => entry.command ? [entry.command, ...(entry.args || [])].join(' ') : entry.url || '';

export const McpFileForm: React.FC<{ fileName: string; spec: McpSpec; contentHash?: string; readOnly?: boolean }> = ({
    fileName, spec, contentHash, readOnly = false,
}) => {
    const { t } = useTranslation();
    const settings = useMcpSettings(true);
    const status = useSetupStatus(fileName, contentHash) as McpStatus | undefined;
    useEffect(() => { void settings.load(); }, []);
    const entries = Object.entries(spec.mcpServers || {});
    const stateOf = (name: string) => status?.servers?.find(item => item.name === name);
    const caption = { fontSize: textVar.xs, color: 'text.secondary', overflowWrap: 'anywhere' } as const;
    const modeLabel = (mode?: string) => t(`tools.mode.${mode}`, { defaultValue: mode || '' });

    const addServer = async (config: string) => {
        const added = await settings.importConfig(config);
        notifySetupChanged();
        return added.length > 0;
    };
    const pendingChanges = entries.filter(([name, entry]) => !entry.url && !entry.command && stateOf(name)?.state === 'pending');
    const approvalPending = status?.approval?.state === 'pending';
    const apply = async () => {
        for (const [name, entry] of pendingChanges) {
            const server = settings.snapshot?.servers.find(item => item.id === stateOf(name)?.server_id);
            if (!server) {
                settings.setError(t('mcp.form.missing', { defaultValue: '{{name}} is no longer in your MCP servers.', name }));
                return;
            }
            const result = await settings.change(server, {
                ...(entry.enabled !== undefined ? { enabled: entry.enabled } : {}),
                ...(entry.tools ? { tools: Object.entries(entry.tools).map(([tool, enabled]) => ({ name: tool, enabled })) } : {}),
            });
            if (!result) return;
        }
        if (approvalPending && spec.approval) await settings.setMode(spec.approval);
        notifySetupChanged();
    };
    const describe = (name: string, entry: McpEntry) => [
        entry.enabled === true ? t('mcp.form.turnOnServer', { name }) : entry.enabled === false ? t('mcp.form.turnOffServer', { name }) : '',
        ...[true, false].map(enabled => {
            const tools = Object.entries(entry.tools || {}).filter(([, on]) => on === enabled).map(([tool]) => tool).join(', ');
            return tools ? t(enabled ? 'mcp.form.turnOnTools' : 'mcp.form.turnOffTools', { name, tools }) : '';
        }),
    ].filter(Boolean).join('; ');
    const chip = (done: boolean, label: string) => <Chip size="small" label={label} icon={done ? <CheckIcon /> : undefined}
        color={done ? 'success' : 'default'} variant="outlined" sx={{ height: 22, fontSize: textVar.xs, flexShrink: 0 }} />;

    return <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, pb: 1.5, borderBottom: 1, borderColor: 'divider' }}>
            <ExtensionOutlinedIcon sx={{ fontSize: 20, color: 'text.secondary' }} />
            <Typography component="h1" sx={{ fontSize: textVar.lg, fontWeight: weight(600), flex: 1 }}>{t('setupFile.mcpTitle')}</Typography>
            {status?.state === 'applied' && chip(true, t('setupFile.state.applied'))}
        </Box>
        {status?.state === 'invalid' && <Alert severity="warning">{t('setupFile.invalid', { error: status.error || '' })}</Alert>}
        {settings.error && <Alert severity="error" sx={{ whiteSpace: 'pre-line' }}>{settings.error}</Alert>}
        {settings.notice && <Alert severity="info" sx={{ whiteSpace: 'pre-line' }}>{settings.notice}</Alert>}
        {entries.filter(([, entry]) => entry.url || entry.command).map(([name, entry]) => {
            const server = stateOf(name);
            const added = server?.state === 'added';
            return <Box key={name} component="section" sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                    <Typography sx={{ fontSize: textVar.md, fontWeight: weight(600), flex: 1, overflowWrap: 'anywhere' }}>{name}</Typography>
                    {server && chip(added, t(added ? 'setupFile.state.added' : 'setupFile.state.toAdd'))}
                </Box>
                <Typography sx={{ ...caption, fontFamily: 'var(--df-font-mono)' }}>{location(entry)}</Typography>
                {entry.command && !added && <Typography sx={{ ...caption, color: 'warning.main' }}>{t('setupFile.localCommand')}</Typography>}
                {added && server?.error && <Typography sx={{ ...caption, color: 'error.main' }}>{server.error}</Typography>}
                {!added && !readOnly && <AddServerForm busy={settings.busy || !settings.snapshot}
                    initial={JSON.stringify({ mcpServers: { [name]: entry } }, null, 2)} onSubmit={addServer} />}
            </Box>;
        })}
        {(entries.some(([, entry]) => !entry.url && !entry.command) || status?.approval) && <Box component="section">
            <Box component="ul" sx={{ m: 0, pl: 2.5, display: 'flex', flexDirection: 'column', gap: 0.75 }}>
                {entries.filter(([, entry]) => !entry.url && !entry.command).map(([name, entry]) => {
                    const server = stateOf(name);
                    return <Box component="li" key={name} sx={{ fontSize: textVar.sm }}>
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                            <Box component="span" sx={{ flex: 1 }}>{describe(name, entry)}</Box>
                            {server && server.state !== 'unknown' && chip(server.state === 'applied', t(`setupFile.state.${server.state}`))}
                        </Box>
                        {server?.state === 'unknown' && <Typography component="span" sx={{ ...caption, display: 'block', color: 'warning.main' }}>
                            {t('mcp.form.missing', { name })}</Typography>}
                    </Box>;
                })}
                {status?.approval && <Box component="li" sx={{ fontSize: textVar.sm }}>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                        <Box component="span" sx={{ flex: 1 }}>{t('mcp.form.modeChange', { from: modeLabel(status.approval.current), to: modeLabel(status.approval.wanted) })}</Box>
                        {chip(status.approval.state === 'applied', t(`setupFile.state.${status.approval.state}`))}
                    </Box>
                </Box>}
            </Box>
            {(pendingChanges.length > 0 || approvalPending) && !readOnly && <Box sx={{ display: 'flex', justifyContent: 'flex-end', mt: 1.5 }}>
                <Button variant="contained" size="small" disableElevation disabled={settings.busy || !settings.snapshot} onClick={() => void apply()}>
                    {t('mcp.form.apply')}</Button>
            </Box>}
        </Box>}
    </Box>;
};
