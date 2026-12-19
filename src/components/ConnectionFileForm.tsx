// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * The connection form of a `.connection.json` setup file (design-docs/82). The file holds the connector type and
 * its non-sensitive settings, written by the agent or by the user in this form; secrets stay in the form's
 * transient state and the credential vault. Whether the file is connected is computed by the server from the
 * user's connections (`useSetupStatus`), never stored. Connecting is always the user's click.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Box, Button, CircularProgress, Menu, MenuItem, Typography, useTheme } from '@mui/material';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import { useDispatch, useSelector } from 'react-redux';
import { Trans, useTranslation } from 'react-i18next';
import { apiRequest } from '../app/apiClient';
import { deriveConnectorDisplayName } from '../app/connectorNames';
import { CONNECTOR_URLS } from '../app/utils';
import { DataFormulatorState, dfActions } from '../app/dfSlice';
import { AppDispatch } from '../app/store';
import { iconVar, textVar } from '../app/layout';
import { notifySetupChanged, takeAutoConnect, useSetupStatus, type ConnectionSpec, type ConnectionStatus } from '../app/setupFiles';
import { getConnectorIcon } from '../icons';
import { DataLoaderForm } from '../views/DBTableManager';
import { LocalFolderPanel } from '../views/UnifiedDataUploadDialog';
import { ConnectedSourceOverview } from './ConnectedSourceOverview';
import type { ConnectorAuthPath, ConnectorInstance } from './ComponentType';
import { weight } from '../app/tokens';

interface LoaderMeta {
    type: string;
    name: string;
    params: Array<{ name: string; type: string; required: boolean; default?: string | number | boolean; options?: string[]; advanced?: boolean; description?: string; sensitive?: boolean; tier?: 'connection' | 'auth' | 'filter' }>;
    auth_mode?: string;
    auth_paths?: ConnectorAuthPath[];
    auth_instructions?: string;
    delegated_login?: { login_url: string; label?: string; params?: string[] } | null;
}

const AUTH_PATH = '_auth_path';

const isSecret = (param: LoaderMeta['params'][number]) => !!param.sensitive || param.type === 'password';

/** The file's settings as the form holds them: strings, and the chosen sign-in as `_auth_path`. */
const formValuesOf = (spec: ConnectionSpec): Record<string, string> => ({
    ...Object.fromEntries(Object.entries(spec.params || {})
        .filter(([, value]) => value !== null && value !== undefined).map(([name, value]) => [name, String(value)])),
    ...(spec.auth ? { [AUTH_PATH]: spec.auth } : {}),
});

/** What of the form's values the file keeps: non-sensitive settings, leaving out declared defaults the file did not set. */
const fileValuesOf = (values: Record<string, string>, meta: LoaderMeta, spec: ConnectionSpec): Record<string, string> => {
    const kept: Record<string, string> = {};
    const own = formValuesOf(spec);
    for (const param of meta.params) {
        const value = values[param.name];
        if (isSecret(param) || value === undefined || (value === '' && own[param.name] === undefined)) continue;
        if (param.default !== undefined && value === String(param.default) && own[param.name] === undefined) continue;
        kept[param.name] = value;
    }
    const paths = meta.auth_paths || [];
    const path = values[AUTH_PATH];
    const defaultPath = (paths.find(item => item.default) || paths[0])?.id;
    if (path && (path !== defaultPath || own[AUTH_PATH] !== undefined)) kept[AUTH_PATH] = path;
    return kept;
};

const specWithValues = (spec: ConnectionSpec, values: Record<string, string>): ConnectionSpec => {
    const { [AUTH_PATH]: auth, ...params } = values;
    const next: ConnectionSpec = { type: spec.type || '', ...(spec.name ? { name: spec.name } : {}), params };
    if (auth) next.auth = auth;
    return next;
};

const sameValues = (a: Record<string, string>, b: Record<string, string>) =>
    JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

export const ConnectionFileForm: React.FC<{
    fileName: string;
    spec: ConnectionSpec;
    contentHash?: string;
    /** Save a revised file; absent when the file is read-only. */
    onChange?: (spec: ConnectionSpec) => void;
    /** Called when the file becomes connected (a workflow run waiting for this connection resumes). */
    onConnected?: (status: ConnectionStatus) => void;
}> = ({ fileName, spec, contentHash, onChange, onConnected }) => {
    const theme = useTheme();
    const { t } = useTranslation();
    const dispatch = useDispatch<AppDispatch>();
    const sourceType = spec.type || '';
    const status = useSetupStatus(fileName, contentHash) as ConnectionStatus | undefined;
    const connected = status?.state === 'connected';
    const formKey = `setup-file:${fileName}`;
    const formParams = useSelector((state: DataFormulatorState) => state.dataLoaderConnectParams[formKey]);

    const [loaders, setLoaders] = useState<LoaderMeta[]>([]);
    const meta = loaders.find(loader => loader.type === sourceType) || null;
    const [loadingMeta, setLoadingMeta] = useState(true);
    const [metaError, setMetaError] = useState('');
    const [connecting, setConnecting] = useState(false);
    const [sourceMenuAnchor, setSourceMenuAnchor] = useState<HTMLElement | null>(null);
    const [details, setDetails] = useState<Array<{ label: string; value: string }>>([]);
    const createdIdRef = useRef<string | null>(null);
    const provisionalIdRef = useRef<string | null>(null);

    useEffect(() => {
        let cancelled = false;
        setLoadingMeta(true);
        apiRequest<any>(CONNECTOR_URLS.DATA_LOADERS, { method: 'GET' })
            .then(({ data }) => { if (!cancelled) setLoaders(data.loaders || []); })
            .catch(() => { if (!cancelled) setMetaError(t('chatConnector.metaFailed', { defaultValue: 'Could not load connector details.' })); })
            .finally(() => { if (!cancelled) setLoadingMeta(false); });
        return () => { cancelled = true; };
    }, [t]);

    // The file and the form hold the same settings: the file's go into the form when the file changes (the agent
    // revised it), and the form's go into the file when the user types. `synced` is what both last agreed on.
    const fileValues = useMemo(() => formValuesOf(spec), [spec]);
    const synced = useRef<Record<string, string> | null>(null);
    useEffect(() => {
        createdIdRef.current = null;
        provisionalIdRef.current = null;
    }, [sourceType, fileName]);
    useEffect(() => {
        if (synced.current && sameValues(synced.current, fileValues)) return;
        synced.current = fileValues;
        dispatch(dfActions.updateDataLoaderConnectParams({ dataLoaderType: formKey, params: { ...fileValues } }));
    }, [fileValues, formKey, dispatch]);
    useEffect(() => {
        if (!meta || !formParams || !onChange || !synced.current) return;
        const values = fileValuesOf(formParams, meta, spec);
        if (sameValues(values, synced.current) || sameValues(values, fileValuesOf(fileValues, meta, spec))) return;
        synced.current = values;
        onChange(specWithValues(spec, values));
    }, [formParams, meta, spec, fileValues, onChange]);

    const reportedConnection = useRef<string | undefined>(undefined);
    useEffect(() => {
        if (status?.state === 'connected' && status.connector_id !== reportedConnection.current) {
            reportedConnection.current = status.connector_id;
            onConnected?.(status);
        }
    }, [status, onConnected]);

    // A connected file shows the connection's non-sensitive settings (the vault never returns secrets).
    useEffect(() => {
        if (!connected || !status?.connector_id) return;
        let cancelled = false;
        apiRequest<any>(CONNECTOR_URLS.LIST, { method: 'GET' }).then(({ data }) => {
            if (cancelled) return;
            const instance = (data.connectors || []).find((item: ConnectorInstance) => item.id === status.connector_id);
            if (!instance) return;
            const rows = [{ label: t('chatConnector.detailType', { defaultValue: 'type' }), value: instance.type_name || instance.source_type }];
            const pinned = instance.pinned_params || {};
            for (const def of instance.params_form || []) {
                if (def.sensitive || def.type === 'password') continue;
                const value = pinned[def.name] ?? def.default;
                if (value !== undefined && value !== null && String(value) !== '') rows.push({ label: def.name, value: String(value) });
            }
            setDetails(rows);
        }).catch(() => { /* details are best-effort */ });
        return () => { cancelled = true; };
    }, [connected, status?.connector_id, t]);

    const selectableLoaders = loaders.filter(loader => !['sample_datasets'].includes(loader.type));
    const selectSource = (loader: LoaderMeta) => {
        setSourceMenuAnchor(null);
        if (connecting || !onChange || loader.type === sourceType) return;
        synced.current = {};
        dispatch(dfActions.updateDataLoaderConnectParams({ dataLoaderType: formKey, params: {} }));
        onChange({ type: loader.type, ...(spec.name ? { name: spec.name } : {}), params: {} });
    };

    // Create on connect: the connection exists only once the user connects; a failed attempt removes it again.
    const handleBeforeConnect = useCallback(async (params: Record<string, any>): Promise<string> => {
        if (createdIdRef.current) return createdIdRef.current;
        const displayName = spec.name || deriveConnectorDisplayName(meta?.name || sourceType, params);
        const { data } = await apiRequest<any>(CONNECTOR_URLS.CREATE, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ loader_type: sourceType, display_name: displayName, icon: sourceType, params, connect_params: {}, persist: true }),
        });
        createdIdRef.current = data.id;
        provisionalIdRef.current = data.id;
        return data.id;
    }, [sourceType, meta, spec.name]);

    const handleConnectionFailed = useCallback(async () => {
        const connectorId = provisionalIdRef.current;
        provisionalIdRef.current = null;
        createdIdRef.current = null;
        if (connectorId) {
            try {
                await apiRequest(CONNECTOR_URLS.DELETE(connectorId), { method: 'DELETE' });
            } catch (error) {
                console.warn('Failed to remove unverified connector', connectorId, error);
            }
        }
        notifySetupChanged();
    }, []);

    // The agent's proposal connects on its own once its settings are in the form (only if this page's live run wrote it).
    const takeConnectNow = useCallback(() => !connected && takeAutoConnect(fileName), [connected, fileName]);

    const handleConnected = useCallback(() => {
        provisionalIdRef.current = null;
        dispatch(dfActions.requestConnectorRefresh());
        notifySetupChanged();
    }, [dispatch]);

    const statusNote = !connected && status && (status.state === 'failed'
        ? <Alert severity="error" sx={{ mb: 1.5, fontSize: textVar.sm }}>
            {t('setupFile.connectionFailed', { error: status.error || '' })}</Alert>
        : status.state === 'invalid'
        ? <Alert severity="warning" sx={{ mb: 1.5, fontSize: textVar.sm }}>{t('setupFile.invalid', { error: status.error || '' })}</Alert>
        : null);

    const heading = <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, flex: 1 }}>
        {getConnectorIcon(sourceType, { sx: { fontSize: iconVar.lg, color: 'text.secondary', flexShrink: 0 } })}
        <Typography component="div" sx={{ minWidth: 0, fontSize: textVar.lg, fontWeight: weight(600), lineHeight: 1.35 }}>
            <Trans i18nKey="chatConnector.connectionHeading"
                defaults="Connect to <connector>{{name}}</connector>"
                values={{ name: meta?.name || sourceType || t('chatConnector.chooseSource', { defaultValue: 'a data source' }) }}
                components={{ connector: <Button variant="text" disableRipple disabled={loadingMeta || connecting || !onChange || connected}
                    aria-label={t('chatConnector.connectorType', { defaultValue: 'Connector' })} aria-haspopup="menu"
                    onClick={event => setSourceMenuAnchor(event.currentTarget)} endIcon={connected ? undefined : <ExpandMoreIcon />}
                    sx={{ minWidth: 0, maxWidth: '100%', p: 0, fontFamily: 'inherit', fontSize: 'inherit', fontWeight: 'inherit',
                        lineHeight: 'inherit', letterSpacing: 'inherit', verticalAlign: 'baseline', textTransform: 'none',
                        color: 'primary.main', textAlign: 'left', overflowWrap: 'anywhere', borderRadius: 0,
                        '&.Mui-disabled': { color: connected ? 'text.primary' : undefined },
                        '& .MuiButton-endIcon': { color: 'inherit', flexShrink: 0, ml: 0.5, mr: 0 },
                        '&:hover, &.Mui-focusVisible': { bgcolor: 'transparent', textDecoration: 'underline', textUnderlineOffset: '3px' } }} /> }} />
        </Typography>
        <Menu anchorEl={sourceMenuAnchor} open={Boolean(sourceMenuAnchor)} onClose={() => setSourceMenuAnchor(null)}
            slotProps={{ paper: { sx: { maxHeight: 360, maxWidth: 'calc(100vw - 32px)', minWidth: 220 } } }}>
            {selectableLoaders.map(loader => <MenuItem key={loader.type} selected={loader.type === sourceType}
                onClick={() => selectSource(loader)} sx={{ gap: 1, whiteSpace: 'normal', overflowWrap: 'anywhere', fontSize: textVar.sm }}>
                {getConnectorIcon(loader.type, { sx: { fontSize: iconVar.md, color: 'text.secondary', flexShrink: 0 } })}
                {loader.name}
            </MenuItem>)}
        </Menu>
    </Box>;

    // Connected, the canvas header already names the file and the catalog shows the connection works: no heading of
    // its own. What it connects to sits in the table pane until a table is picked.
    if (connected && status?.connector_id) {
        const about = details.length > 0 && <Box component="dl" aria-label={t('chatConnector.connectionDetails', { defaultValue: 'Connection details' })}
            sx={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', columnGap: 2, rowGap: 0.5, m: 0, maxWidth: 360 }}>
            {details.map(row => <React.Fragment key={row.label}>
                <Typography component="dt" sx={{ fontSize: textVar.sm, color: 'text.disabled', textTransform: 'capitalize' }}>{row.label.replace(/_/g, ' ')}</Typography>
                <Typography component="dd" sx={{ m: 0, fontSize: textVar.sm, color: 'text.secondary', overflowWrap: 'anywhere' }}>{row.value}</Typography>
            </React.Fragment>)}
        </Box>;
        return <Box sx={{ height: '100%', minHeight: 0, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
            <ConnectedSourceOverview key={status.connector_id} connectorId={status.connector_id} emptyDetail={about || undefined} />
        </Box>;
    }

    const body = loadingMeta ? <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, py: 1 }}>
        <CircularProgress size={16} />
        <Typography sx={{ fontSize: textVar.sm, color: 'text.secondary' }}>{t('chatConnector.loading', { defaultValue: 'Loading connector…' })}</Typography>
    </Box> : metaError ? <Typography sx={{ fontSize: textVar.sm, color: 'error.main' }}>{metaError}</Typography>
    : sourceType === 'local_folder' ? <LocalFolderPanel onConnectorCreated={() => handleConnected()} />
    : meta ? <DataLoaderForm key={`${fileName}:${sourceType}`} dataLoaderType={formKey} loaderType={sourceType} paramDefs={meta.params}
        authInstructions={meta.auth_instructions || ''} delegatedLogin={meta.delegated_login} authMode={meta.auth_mode} authPaths={meta.auth_paths}
        compact comfortableSpacing onImport={() => {}}
        onFinish={(result, message) => dispatch(dfActions.addMessages({ timestamp: Date.now(), component: 'connector',
            type: result === 'success' ? 'success' : 'error', value: message }))}
        onConnected={handleConnected} onBusyChange={setConnecting} onBeforeConnect={handleBeforeConnect} onConnectionFailed={handleConnectionFailed}
        takeConnectNow={takeConnectNow} />
    : sourceType ? <Typography color="error" sx={{ fontSize: textVar.sm }}>
        {t('chatConnector.unavailable', { type: sourceType, defaultValue: 'Connector "{{type}}" is not available in this deployment.' })}</Typography>
    : <Box>
        <Typography sx={{ mb: 1.5, fontSize: textVar.sm, color: 'text.secondary' }}>{t('chatConnector.chooseConnector', { defaultValue: 'Choose a connector' })}</Typography>
        <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, minmax(0, 1fr))' }, borderTop: `1px solid ${theme.palette.divider}` }}>
            {selectableLoaders.map((loader, index) => <Button key={loader.type} variant="text" disabled={!onChange} onClick={() => selectSource(loader)}
                startIcon={getConnectorIcon(loader.type, { sx: { fontSize: iconVar.lg, color: 'text.secondary' } })}
                sx={{ minWidth: 0, justifyContent: 'flex-start', px: 1.25, py: 1.25, borderRadius: 0, borderBottom: `1px solid ${theme.palette.divider}`,
                    borderRight: { sm: index % 2 === 0 ? `1px solid ${theme.palette.divider}` : 0 }, color: 'text.primary', fontSize: textVar.sm,
                    fontWeight: weight(500), textTransform: 'none', overflowWrap: 'anywhere', '&:hover': { bgcolor: 'action.hover' } }}>
                {loader.name}
            </Button>)}
        </Box>
    </Box>;

    return <Box sx={{ width: '100%', minWidth: 0, position: 'relative' }}>
        <Box sx={{ mb: 2 }}>{heading}</Box>
        {statusNote}
        {body}
    </Box>;
};
