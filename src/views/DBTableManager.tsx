// TableManager.tsx
import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import Portal from '@mui/material/Portal';
import {
  Typography,
  Button,
  Box,
  Divider,
  TextField,
  CircularProgress,
  Checkbox,
  FormControlLabel,
    Switch,
  IconButton,
  Tooltip,
    Accordion,
    AccordionDetails,
    AccordionSummary,
    Autocomplete,
    ToggleButton,
    ToggleButtonGroup,
    alpha,
} from '@mui/material';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import InfoOutlinedIcon from '@mui/icons-material/InfoOutlined';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import CheckCircleOutlineIcon from '@mui/icons-material/CheckCircleOutline';
import RefreshIcon from '@mui/icons-material/Refresh';
import { getConnectorIcon } from '../icons';
import { AgentToyIcon } from './AgentToyIcon';

import { CONNECTOR_ACTION_URLS } from '../app/utils';
import { apiRequest, type ApiError } from '../app/apiClient';
import { getErrorMessage } from '../app/errorCodes';
import { SetupGuide } from '../components/SetupGuide';

import { useDispatch, useSelector } from 'react-redux';
import { dfActions } from '../app/dfSlice';
import { DataFormulatorState } from '../app/dfSlice';
import { AppDispatch } from '../app/store';
import { iconVar, textVar } from '../app/layout';
import { ConnectorAuthPath } from '../components/ComponentType';
import { paper, weight } from '../app/tokens';

const KUSTO_HELP_CLUSTER = 'https://help.kusto.windows.net';

interface KustoClusterOption {
    id: string;
    name: string;
    uri: string;
    region: string;
    resource_group: string;
    state: string;
}

/** Extract a user-visible error message from a connector data payload. */
function extractConnectError(body: any, fallback: string): string {
    if (body.connection_error && typeof body.connection_error === 'object' && body.connection_error.code) {
        return getErrorMessage(body.connection_error as ApiError);
    }
    if (body.error && typeof body.error === 'object' && body.error.message) {
        return getErrorMessage(body.error as ApiError);
    }
    return body.message ?? fallback;
}


/** Renders `backtick` spans in short connector hints as code. */
const withInlineCode = (text: string): React.ReactNode =>
    text.split(/(`[^`]+`)/).map((part, index) => index % 2 ? <code key={index}>{part.slice(1, -1)}</code> : part);

type DraftTextFieldProps = Omit<React.ComponentProps<typeof TextField>, 'value' | 'onChange'> & {
    value: string;
    onDraftChange: (value: string) => void;
    onCommit: (value: string) => void;
};

// Keep keystroke state inside the active field. Connector-wide state is
// committed on blur, avoiding a Redux update and full form render per key.
const DraftTextField = React.memo(function DraftTextField({
    value,
    onDraftChange,
    onCommit,
    ...props
}: DraftTextFieldProps) {
    const [draft, setDraft] = useState(value);

    useEffect(() => setDraft(value), [value]);

    return (
        <TextField
            {...props}
            value={draft}
            onChange={(event) => {
                const nextValue = event.target.value;
                setDraft(nextValue);
                onDraftChange(nextValue);
            }}
            onBlur={() => onCommit(draft)}
        />
    );
});

// ---------------------------------------------------------------------------

export const DataLoaderForm: React.FC<{
    dataLoaderType: string,
    /** Loader registry key (e.g. "mysql") for i18n lookups. Falls back to dataLoaderType. */
    loaderType?: string,
    paramDefs: {name: string, default?: string | number | boolean, options?: string[], type: string, required: boolean, advanced?: boolean, description?: string, sensitive?: boolean, tier?: 'connection' | 'auth' | 'filter'}[],
    authInstructions: string,
    connectorId?: string,
    autoConnect?: boolean,
    /** Connect once, as soon as every required setting is filled and no secret is needed; returns whether to (it may
     *  consume a one-time request). For a connection the agent proposed (design-docs/82). */
    takeConnectNow?: () => boolean,
    /** When true, attempt SSO token passthrough on mount (no popup). */
    ssoAutoConnect?: boolean,
    delegatedLogin?: { login_url: string; label?: string; params?: string[] } | null,
    authMode?: string,
    authPaths?: ConnectorAuthPath[],
    formTitle?: React.ReactNode,
    formFieldsBefore?: React.ReactNode,
    onImport: () => void,
    onFinish: (status: "success" | "error" | "warning", message: string, importedTables?: string[]) => void,
    onConnected?: () => void,
    onStageConnection?: (params: Record<string, any>) => Promise<void>,
    actionContainer?: HTMLElement | null,
    initialConnectionParams?: Record<string, string>,
    configuredParams?: Record<string, string | number | boolean> | null,
    onBusyChange?: (busy: boolean) => void,
    /** Called before the connect step. Returns the effective connectorId to use.
     *  Used by AddConnectionPanel to create the connector before connecting. */
    onBeforeConnect?: (params: Record<string, any>) => Promise<string>,
    /** Called when a connection attempt fails. Create-on-connect hosts use this
     *  to remove a connector that has never connected successfully. */
    onConnectionFailed?: () => Promise<void> | void,
    /** When true, sensitive fields render with a ••••• placeholder so the
     *  user knows credentials are stored on the server (and sees the field
     *  is intentionally empty for security, not a missing config). */
    hasStoredCredentials?: boolean,
    /** When true, lay parameters out in a single column and tighten spacing
     *  so the form fits inside a chat card (design 38). */
    compact?: boolean,
    /** Retain compact control sizing while adding canvas-appropriate spacing. */
    comfortableSpacing?: boolean,
    /** When true, keep setup instructions collapsed initially in compact forms. */
    hideInstructions?: boolean,
    /** One-time seed for sensitive fields (passwords/tokens) the user handed to
     *  the agent in chat. Populates the transient sensitive state so the user
     *  needn't retype; never persisted (see the redux-persist transform). */
    initialSensitiveParams?: Record<string, string>,
    /** Hands the user to the data agent chat with a seeded question when they
     *  get stuck on setup. Omitted inside the chat card itself. */
    onAskAgent?: (prompt: string) => void,
}> = ({dataLoaderType, loaderType, paramDefs, authInstructions, connectorId, autoConnect, takeConnectNow, ssoAutoConnect, delegatedLogin, authMode, authPaths = [], formTitle, formFieldsBefore, onImport, onFinish, onConnected, onStageConnection, actionContainer, initialConnectionParams, configuredParams, onBusyChange, onBeforeConnect, onConnectionFailed, hasStoredCredentials, compact = false, comfortableSpacing = false, hideInstructions = false, initialSensitiveParams, onAskAgent}) => {
    const { t } = useTranslation();
    const reduxDispatch = useDispatch<AppDispatch>();
    const [installationParams, setInstallationParams] = useState<Record<string, string>>(initialConnectionParams || {});
    const dispatch = useCallback((action: ReturnType<typeof dfActions.updateDataLoaderConnectParam> | ReturnType<typeof dfActions.updateDataLoaderConnectParams>) => {
        if (!onStageConnection) return reduxDispatch(action);
        if (dfActions.updateDataLoaderConnectParam.match(action)) {
            setInstallationParams(previous => ({ ...previous, [action.payload.paramName]: action.payload.paramValue }));
        } else if (dfActions.updateDataLoaderConnectParams.match(action)) {
            setInstallationParams(action.payload.params);
        }
        return action;
    }, [!!onStageConnection, reduxDispatch]);
    const loaderTypeKey = loaderType || dataLoaderType;
    const getParamPlaceholder = (paramDef: {name: string; default?: string | number | boolean; description?: string}) => {
        // Sensitive fields whose stored credentials we have on the server
        // get a masked dot placeholder — signals "a value is set, leave
        // blank to keep, type to replace."
        if (
            hasStoredCredentials
            && (onStageConnection || paramDefs.find(p => p.name === paramDef.name)?.tier === 'auth')
            && (paramDefs.find(p => p.name === paramDef.name)?.sensitive
                || paramDefs.find(p => p.name === paramDef.name)?.type === 'password')
        ) {
            return '••••••••';
        }
        const fallback = paramDef.description || (paramDef.default ? `${paramDef.default}` : '');
        return t(`loader.${loaderTypeKey}.${paramDef.name}`, {
            defaultValue: t(`loader._common.${paramDef.name}`, { defaultValue: fallback }),
        });
    };
    // A short note under a field ("Leave empty to browse all databases."), kept out of the placeholder.
    const getParamHint = (name: string) => compact && !comfortableSpacing ? '' : t(`loader.${loaderTypeKey}.${name}_hint`, {
        defaultValue: t(`loader._common.${name}_hint`, { defaultValue: '' }),
    });
    const paramHint = (name: string) => {
        const hint = getParamHint(name);
        return hint ? <Typography variant="body2" sx={{ fontSize: '0.75rem', color: 'text.secondary', mt: 0.5 }}>{hint}</Typography> : null;
    };
    const localizedAuthInstructions = t(`loader.${loaderTypeKey}.authInstructions`, {
        defaultValue: authInstructions.trim(),
    });
    // Field-level help text, without the ••••• masking that getParamPlaceholder
    // applies to stored secrets — used to explain each field in Setup details.
    const getParamHelp = (paramDef: {name: string; default?: string | number | boolean; description?: string}) => {
        const fallback = paramDef.description || '';
        return t(`loader.${loaderTypeKey}.${paramDef.name}`, {
            defaultValue: t(`loader._common.${paramDef.name}`, { defaultValue: fallback }),
        });
    };
    // Setup details always shows something actionable: prefer the connector's
    // authored guidance (concrete steps), otherwise auto-explain the fields the
    // user has to fill in so they know what each one expects.
    const fieldGuide = paramDefs
        .filter((p) => p.tier !== 'auth')
        .map((p) => {
            const help = getParamHelp(p);
            const optional = p.required
                ? ''
                : ` _(${t('db.optional', { defaultValue: 'optional' })})_`;
            return `- **${p.name}**${optional}${help ? ` — ${help}` : ''}`;
        })
        .join('\n');
    const setupDetailsContent = localizedAuthInstructions
        || (fieldGuide
            ? `${t('db.setupFieldsIntro', { defaultValue: 'Provide the following to connect:' })}\n\n${fieldGuide}`
            : '');
    // Effective connectorId — may be updated by onBeforeConnect (e.g. AddConnectionPanel)
    const connectorIdRef = useRef(connectorId);
    useEffect(() => { connectorIdRef.current = connectorId; }, [connectorId]);
    const savedParams = useSelector((state: DataFormulatorState) => state.dataLoaderConnectParams[dataLoaderType] ?? {});
    const params = onStageConnection ? installationParams : savedParams;
    const localMode = useSelector((state: DataFormulatorState) => !!state.serverConfig?.IS_LOCAL_MODE);
    const isLocalMode = !onStageConnection && localMode;

    // Materialize declared defaults and the default authentication path as
    // actual form values rather than placeholders. Existing user-entered or
    // pinned values always win.
    useEffect(() => {
        for (const paramDef of paramDefs) {
            if (params[paramDef.name] === undefined && paramDef.default !== undefined) {
                dispatch(dfActions.updateDataLoaderConnectParam({
                    dataLoaderType,
                    paramName: paramDef.name,
                    paramValue: String(paramDef.default),
                }));
            }
        }
        if (authPaths.length > 0 && !authPaths.some(path => path.id === params._auth_path)) {
            const defaultPath = authPaths.find(path => path.default) || authPaths[0];
            dispatch(dfActions.updateDataLoaderConnectParam({
                dataLoaderType,
                paramName: '_auth_path',
                paramValue: defaultPath.id,
            }));
        }
    }, [authPaths, dataLoaderType, dispatch, paramDefs, params]);

    let [isConnecting, setIsConnecting] = useState(false);
    const [connectionError, setConnectionError] = useState('');
    useEffect(() => { onBusyChange?.(isConnecting); }, [isConnecting, onBusyChange]);
    const [persistCredentials, setPersistCredentials] = useState(true);
    // High-level progress shown while connecting (e.g. Kusto reporting which
    // database it's currently listing). Polled from the backend during the
    // connect request; cleared when it resolves.
    const [connectProgress, setConnectProgress] = useState('');
    const [databaseOptions, setDatabaseOptions] = useState<string[]>([]);
    const databaseRequestRef = useRef<AbortController | null>(null);
    const invalidateDatabaseDiscovery = () => {
        databaseRequestRef.current?.abort();
        setIsLoadingDatabases(false);
        setDatabaseOptions([]);
        setDatabaseDiscoveryError('');
    };
    useEffect(() => () => { databaseRequestRef.current?.abort(); }, []);
    const [isLoadingDatabases, setIsLoadingDatabases] = useState(false);
    const [databaseDiscoveryError, setDatabaseDiscoveryError] = useState('');
    const [databaseMenuOpen, setDatabaseMenuOpen] = useState(false);
    const [showAdvancedConnection, setShowAdvancedConnection] = useState(false);
    const [instructionsExpanded, setInstructionsExpanded] = useState(!hideInstructions);

    // CLI sign-in status (local mode only), e.g. `az login` for Entra ID.
    const [cliLoginStatus, setCliLoginStatus] = useState<{ installed: boolean; signed_in: boolean; account: { user?: string } | null } | null>(null);
    const [cliStatusLoading, setCliStatusLoading] = useState(false);
    const [cliLoginPending, setCliLoginPending] = useState(false);
    const [cliLoginError, setCliLoginError] = useState('');
    const cliRequestRef = useRef(0);

    // The auth path the user has currently selected (also computed in the
    // render body; duplicated here so effects/handlers can react to it).
    const activeAuthPath = authPaths.find(path => path.id === params._auth_path)
        || authPaths.find(path => path.default)
        || authPaths[0];
    const cliLogin = (isLocalMode && activeAuthPath?.cli_login) ? activeAuthPath.cli_login : undefined;
    const cliStatusUrl = cliLogin?.status_url;
    const canBrowseKusto = loaderTypeKey === 'kusto' && !!cliLogin && !!cliLoginStatus?.signed_in;
    const [kustoManualEntry, setKustoManualEntry] = useState(Boolean(params.kusto_cluster));
    const [azureSubscriptions, setAzureSubscriptions] = useState<{ id: string; name: string }[]>([]);
    const [azureSubscription, setAzureSubscription] = useState('');
    const [kustoClusters, setKustoClusters] = useState<KustoClusterOption[]>([]);
    const [subscriptionsLoading, setSubscriptionsLoading] = useState(false);
    const [clustersLoading, setClustersLoading] = useState(false);
    const [subscriptionError, setSubscriptionError] = useState('');
    const [subscriptionRefresh, setSubscriptionRefresh] = useState(0);
    const [clusterDiscoveryError, setClusterDiscoveryError] = useState('');
    const [clusterRefresh, setClusterRefresh] = useState(0);
    const browseKusto = canBrowseKusto && !kustoManualEntry;

    useEffect(() => {
        const controller = new AbortController();
        setAzureSubscriptions([]);
        setAzureSubscription('');
        setSubscriptionError('');
        setSubscriptionsLoading(browseKusto);
        if (!browseKusto) return;
        apiRequest<{ subscriptions: { id: string; name: string }[]; default_subscription: string }>(
            '/api/model-endpoints/azure/subscriptions', {
                method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Model-Connection': '1' },
                body: '{}', signal: controller.signal,
            },
        ).then(({ data }) => {
            if (controller.signal.aborted) return;
            setAzureSubscriptions([...data.subscriptions].sort((first, second) =>
                Number(second.id === data.default_subscription) - Number(first.id === data.default_subscription)
                    || first.name.localeCompare(second.name)));
        }).catch(error => {
            if (!controller.signal.aborted) setSubscriptionError(error instanceof Error ? error.message : String(error));
        }).finally(() => { if (!controller.signal.aborted) setSubscriptionsLoading(false); });
        return () => controller.abort();
    }, [browseKusto, subscriptionRefresh, cliLoginStatus?.account?.user]);

    useEffect(() => {
        const controller = new AbortController();
        setKustoClusters([]);
        setClusterDiscoveryError('');
        setClustersLoading(browseKusto && Boolean(azureSubscription));
        if (!browseKusto || !azureSubscription) return;
        apiRequest<{ clusters: KustoClusterOption[] }>('/api/model-endpoints/azure/kusto-clusters', {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Model-Connection': '1' },
            body: JSON.stringify({ subscription_id: azureSubscription }), signal: controller.signal,
        }).then(({ data }) => {
            if (!controller.signal.aborted) setKustoClusters(data.clusters);
        }).catch(error => {
            if (!controller.signal.aborted) setClusterDiscoveryError(error instanceof Error ? error.message : String(error));
        }).finally(() => { if (!controller.signal.aborted) setClustersLoading(false); });
        return () => controller.abort();
    }, [browseKusto, azureSubscription, clusterRefresh]);

    // Fetch current CLI sign-in status when a CLI-login auth path is selected.
    useEffect(() => {
        const requestId = ++cliRequestRef.current;
        setCliLoginStatus(null);
        setCliLoginError('');
        setCliLoginPending(false);
        setCliStatusLoading(Boolean(cliStatusUrl));
        if (!cliStatusUrl) return;
        (async () => {
            try {
                const { data } = await apiRequest<any>(cliStatusUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({}),
                });
                if (cliRequestRef.current === requestId) setCliLoginStatus(data);
            } catch {
                if (cliRequestRef.current === requestId) setCliLoginError(t('db.cliStatusFailed', { defaultValue: 'Could not check Azure CLI sign-in. Try signing in below.' }));
            } finally {
                if (cliRequestRef.current === requestId) setCliStatusLoading(false);
            }
        })();
        return () => { cliRequestRef.current += 1; };
    }, [cliStatusUrl]);

    const handleCliLogin = async () => {
        if (!cliLogin?.login_url || cliLoginPending) return;
        const requestId = ++cliRequestRef.current;
        setCliLoginPending(true);
        setCliStatusLoading(false);
        setCliLoginError('');
        try {
            const { data } = await apiRequest<{ signed_in: boolean; account: { user?: string } | null }>(cliLogin.login_url, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
            });
            if (cliRequestRef.current !== requestId) return;
            setCliLoginStatus({ installed: true, ...data });
            if (!data.signed_in) setCliLoginError(t('db.cliSignInIncomplete', { defaultValue: 'Azure CLI sign-in did not complete. Please try again.' }));
        } catch (error) {
            if (cliRequestRef.current === requestId) setCliLoginError(error instanceof Error ? error.message : t('db.cliSignInFailed', { defaultValue: 'Azure CLI sign-in failed. Please try again.' }));
        } finally {
            if (cliRequestRef.current === requestId) setCliLoginPending(false);
        }
    };

    // Sensitive params (passwords, tokens, secrets) live in component state only —
    // never persisted to Redux / localStorage.
    // Sensitivity is declared by the loader via `sensitive: true` or `type: "password"`.
    const sensitiveParamNames = useMemo(
        () => new Set(paramDefs.filter(p => p.sensitive || p.type === 'password').map(p => p.name)),
        [paramDefs]
    );
    const [sensitiveParams, setSensitiveParams] = useState<Record<string, string>>({});

    // One-time seed of sensitive fields the user explicitly gave the agent
    // (e.g. a password shared in chat). Lives in component state only — never
    // Redux/localStorage — and only for params the loader actually marks
    // sensitive, so a stray key can't smuggle a value into a non-secret field.
    const seededSensitiveRef = useRef(false);
    useEffect(() => {
        if (seededSensitiveRef.current || !initialSensitiveParams) return;
        const seed: Record<string, string> = {};
        for (const [name, value] of Object.entries(initialSensitiveParams)) {
            if (value === undefined || value === null || value === '') continue;
            if (!sensitiveParamNames.has(name)) continue;
            seed[name] = String(value);
        }
        if (Object.keys(seed).length > 0) {
            seededSensitiveRef.current = true;
            setSensitiveParams(previous => ({ ...seed, ...previous }));
        }
    }, [initialSensitiveParams, sensitiveParamNames]);



    // Merged params: Redux (non-sensitive) + component state (sensitive)
    const mergedParams = useMemo(
        () => ({ ...params, ...sensitiveParams }),
        [params, sensitiveParams]
    );
    const draftParamsRef = useRef<Record<string, string>>({});
    useEffect(() => { draftParamsRef.current = {}; }, [dataLoaderType]);
    const getCurrentParams = useCallback(
        () => ({ ...mergedParams, ...draftParamsRef.current }),
        [mergedParams],
    );
    const updateParamDraft = useCallback((name: string, value: string) => {
        draftParamsRef.current[name] = value;
        if (dataLoaderType.startsWith('connector-form:') && !sensitiveParamNames.has(name)) {
            dispatch(dfActions.updateDataLoaderConnectParam({ dataLoaderType, paramName: name, paramValue: value }));
        }
    }, [dataLoaderType, dispatch, sensitiveParamNames]);
    const commitParamDraft = useCallback((name: string, value: string) => {
        if (dataLoaderType.startsWith('connector-form:')) delete draftParamsRef.current[name];
        if (sensitiveParamNames.has(name)) {
            setSensitiveParams(previous => ({ ...previous, [name]: value }));
        } else {
            dispatch(dfActions.updateDataLoaderConnectParam({
                dataLoaderType,
                paramName: name,
                paramValue: value,
            }));
        }
    }, [dataLoaderType, dispatch, sensitiveParamNames]);
    const renderBooleanParam = useCallback((paramDef: typeof paramDefs[number]) => {
        const rawValue = params[paramDef.name] ?? paramDef.default ?? false;
        const checked = String(rawValue).toLowerCase() === 'true';
        return (
            <FormControlLabel
                control={(
                    <Switch
                        size="small"
                        checked={checked}
                        onChange={(_event, nextChecked) => {
                            dispatch(dfActions.updateDataLoaderConnectParam({
                                dataLoaderType,
                                paramName: paramDef.name,
                                paramValue: String(nextChecked),
                            }));
                        }}
                        inputProps={{ 'aria-label': paramDef.name }}
                    />
                )}
                label={checked
                    ? t('common.on', { defaultValue: 'On' })
                    : t('common.off', { defaultValue: 'Off' })}
                sx={{
                    m: 0,
                    minHeight: 40,
                    '& .MuiFormControlLabel-label': {
                        fontSize: compact ? '0.75rem' : '0.8125rem',
                        lineHeight: 1.4,
                    },
                }}
            />
        );
    }, [compact, dataLoaderType, dispatch, paramDefs, params, t]);
    const selectAuthPath = useCallback((pathId: string) => {
        const selectedPath = authPaths.find(path => path.id === pathId);
        if (!selectedPath) return;
        databaseRequestRef.current?.abort();
        setIsLoadingDatabases(false);
        setDatabaseOptions([]);
        setDatabaseDiscoveryError('');
        const selectedFields = new Set(selectedPath.fields);
        const authFieldNames = paramDefs
            .filter(paramDef => paramDef.tier === 'auth')
            .map(paramDef => paramDef.name);
        const nextParams: Record<string, string> = { ...params, _auth_path: pathId };
        for (const fieldName of authFieldNames) {
            if (!selectedFields.has(fieldName)) delete nextParams[fieldName];
            delete draftParamsRef.current[fieldName];
        }
        setSensitiveParams(previous => Object.fromEntries(
            Object.entries(previous).filter(([fieldName]) => selectedFields.has(fieldName)),
        ));
        dispatch(dfActions.updateDataLoaderConnectParams({ dataLoaderType, params: nextParams }));
    }, [authPaths, dataLoaderType, dispatch, paramDefs, params]);

    const loadKustoDatabases = useCallback(async (paramOverrides?: Record<string, any>) => {
        const discoveryParams = { ...getCurrentParams(), ...paramOverrides };
        if (!String(discoveryParams.kusto_cluster || '').trim()) return;
        databaseRequestRef.current?.abort();
        const controller = new AbortController();
        databaseRequestRef.current = controller;
        setDatabaseMenuOpen(true);
        setIsLoadingDatabases(true);
        setDatabaseDiscoveryError('');
        setDatabaseOptions([]);
        try {
            const { data } = await apiRequest<any>(CONNECTOR_ACTION_URLS.DISCOVER_OPTIONS, {
                method: 'POST',
                signal: controller.signal,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    loader_type: loaderTypeKey,
                    connector_id: connectorIdRef.current,
                    param_name: 'kusto_database',
                    params: discoveryParams,
                }),
            });
            if (!controller.signal.aborted) setDatabaseOptions(data.options || []);
        } catch (error: any) {
            if (!controller.signal.aborted) setDatabaseDiscoveryError(
                error?.apiError?.message
                || error?.message
                || t('db.loadDatabasesFailed', { defaultValue: 'Could not load databases; enter the name manually.' }),
            );
        } finally {
            if (!controller.signal.aborted) setIsLoadingDatabases(false);
        }
    }, [getCurrentParams, loaderTypeKey, t]);

    // Connection timeout in milliseconds (30 seconds)
    const CONNECTION_TIMEOUT_MS = 30_000;

    const reportConnectionFailure = useCallback(async (message: string) => {
        setConnectionError(message);
        try {
            await onConnectionFailed?.();
        } finally {
            onFinish('error', message);
        }
    }, [onConnectionFailed, onFinish]);

    const connectionUncertain = useRef(false);
    const checkConnectionStatus = useCallback(async () => {
        if (!connectorIdRef.current) return false;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 10_000);
        try {
            const { data } = await apiRequest<any>(CONNECTOR_ACTION_URLS.GET_STATUS, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ connector_id: connectorIdRef.current }),
                signal: controller.signal,
            });
            return data.connected === true;
        } finally {
            clearTimeout(timeout);
        }
    }, []);

    const handleConnectionError = useCallback(async (error: any) => {
        const uncertain = error?.name === 'AbortError' || error instanceof TypeError
            || error?.apiError?.retry === true || [408, 429, 502, 503, 504].includes(error?.httpStatus);
        if (!uncertain) {
            await reportConnectionFailure(error.message || 'Failed to connect');
            return;
        }
        connectionUncertain.current = true;
        setConnectProgress(t('db.checkingConnection', { defaultValue: 'Checking connection status...' }));
        try {
            if (await checkConnectionStatus()) {
                connectionUncertain.current = false;
                onConnected?.();
                return;
            }
        } catch {}
        setConnectionError(t('db.connectionUnconfirmed', {
            defaultValue: 'Connection status could not be confirmed. Your connector has been kept. Retry to check again.',
        }));
    }, [checkConnectionStatus, onConnected, reportConnectionFailure, t]);

    // Helper: connect via data connector. Catalog browsing happens in the
    // data-source sidebar after the dialog closes; this form only validates
    // the connection and hands off via onConnected.
    const connectAndListTables = useCallback(async () => {
        setIsConnecting(true);
        setConnectionError('');
        setConnectProgress('');
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), CONNECTION_TIMEOUT_MS);
        try {
            if (connectionUncertain.current && await checkConnectionStatus()) {
                connectionUncertain.current = false;
                onConnected?.();
                return;
            }
            // Strip table_filter from params sent to connect (it's a catalog-side filter)
            const { table_filter: _tf, ...connectParams } = getCurrentParams() as Record<string, any>;
            // If onBeforeConnect is provided (e.g. AddConnectionPanel), create the connector first
            if (onStageConnection) {
                const { _auth_path, ...definition } = connectParams;
                await onStageConnection(definition);
                return;
            }
            if (onBeforeConnect) {
                connectorIdRef.current = await onBeforeConnect(connectParams);
            }
            const { data: connectData } = await apiRequest<any>(CONNECTOR_ACTION_URLS.CONNECT, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ connector_id: connectorIdRef.current, params: configuredParams ? {} : connectParams, persist: configuredParams ? false : persistCredentials }),
                signal: controller.signal,
            });
            clearTimeout(timeoutId);
            if (connectData.status !== 'connected') {
                throw new Error(extractConnectError(connectData, 'Connection failed'));
            }
            connectionUncertain.current = false;
            onConnected?.();
        } catch (error: any) {
            clearTimeout(timeoutId);
            await handleConnectionError(error);
        } finally {
            clearTimeout(timeoutId);
            setConnectProgress('');
            setIsConnecting(false);
        }
    }, [getCurrentParams, persistCredentials, configuredParams, onConnected, onBeforeConnect, onStageConnection, checkConnectionStatus, handleConnectionError]);

    // Delegated (popup-based) login flow for token-based connectors
    const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

    const handleDelegatedLogin = useCallback(async () => {
        if (!delegatedLogin?.login_url) return;
        setIsConnecting(true);
        const currentParams = getCurrentParams();
        try {
            // If onBeforeConnect is provided (e.g. AddConnectionPanel), create the connector first
            if (onBeforeConnect) {
                const { table_filter: _tf, ...connectParams } = currentParams as Record<string, any>;
                connectorIdRef.current = await onBeforeConnect(connectParams);
            }
            if (!connectorIdRef.current) return;
        } catch (err: any) {
            await handleConnectionError(err);
            setIsConnecting(false);
            return;
        }

        const url = new URL(delegatedLogin.login_url, window.location.origin);
        url.searchParams.set('df_origin', window.location.origin);
        // Pass only fields explicitly requested by the login config. Legacy
        // delegated connectors default to their non-sensitive auth fields.
        const loginParamNames = new Set(
            delegatedLogin.params
            || paramDefs.filter(p => p.tier === 'auth' && !p.sensitive && p.type !== 'password').map(p => p.name),
        );
        for (const p of paramDefs) {
            if (loginParamNames.has(p.name) && !p.sensitive && p.type !== 'password' && currentParams[p.name]) {
                url.searchParams.set(p.name, currentParams[p.name]);
            }
        }

        const width = 600;
        const height = 700;
        const left = window.screenX + (window.outerWidth - width) / 2;
        const top = window.screenY + (window.outerHeight - height) / 2;
        const popup = window.open(
            url.toString(),
            'df-sso-login',
            `width=${width},height=${height},left=${left},top=${top},toolbar=no,menubar=no`,
        );

        if (!popup) {
            await reportConnectionFailure(t('db.popupBlocked') || 'Popup was blocked. Please allow popups and try again.');
            setIsConnecting(false);
            return;
        }

        const handler = async (event: MessageEvent) => {
            if (event.source !== popup || event.data?.type !== 'df-sso-auth') return;
            window.removeEventListener('message', handler);
            if (pollTimerRef.current) { clearInterval(pollTimerRef.current); pollTimerRef.current = null; }
            popup.close();

            const { access_token, refresh_token, expires_in, user, error } = event.data;
            if (error) {
                await reportConnectionFailure(error);
                setIsConnecting(false);
                return;
            }
            if (access_token) {
                try {
                    // Persist token in TokenStore for Agent and future requests
                    await apiRequest('/api/auth/tokens/save', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            system_id: connectorIdRef.current,
                            access_token,
                            refresh_token,
                            expires_in,
                            user,
                        }),
                    }).catch(() => {});

                    // Send tokens to backend token-connect endpoint
                    const { data: connectData } = await apiRequest<any>(CONNECTOR_ACTION_URLS.CONNECT, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            connector_id: connectorIdRef.current,
                            mode: 'token',
                            access_token,
                            refresh_token,
                            expires_in,
                            user,
                            params: getCurrentParams(),  // include any filled-in params (e.g. url)
                            persist: persistCredentials,
                        }),
                    });
                    if (connectData.status !== 'connected') {
                        throw new Error(extractConnectError(connectData, 'Token connection failed'));
                    }
                    onConnected?.();
                } catch (err: any) {
                    await handleConnectionError(err);
                }
            } else {
                await reportConnectionFailure('Login failed');
            }
            setIsConnecting(false);
        };

        window.addEventListener('message', handler);

        pollTimerRef.current = setInterval(() => {
            if (popup.closed) {
                if (pollTimerRef.current) { clearInterval(pollTimerRef.current); pollTimerRef.current = null; }
                window.removeEventListener('message', handler);
                setIsConnecting(false);
                void reportConnectionFailure('Login was cancelled');
            }
        }, 1000);
    }, [delegatedLogin, getCurrentParams, persistCredentials, onConnected, onBeforeConnect, reportConnectionFailure, handleConnectionError, t]);


    // Auto-connect on mount from vault credentials or SSO token passthrough.
    // Catalog browsing happens in the sidebar after onConnected fires.
    const autoConnectTriggered = useRef(false);
    useEffect(() => {
        const shouldAutoConnect = (autoConnect || ssoAutoConnect) && connectorIdRef.current && !autoConnectTriggered.current;
        if (!shouldAutoConnect) return;
        autoConnectTriggered.current = true;
        (async () => {
            setIsConnecting(true);
            try {
                const { data: statusData } = await apiRequest<any>(CONNECTOR_ACTION_URLS.GET_STATUS, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ connector_id: connectorIdRef.current }),
                });
                if (statusData.connected) {
                    onConnected?.();
                } else if (statusData.has_stored_credentials || statusData.sso_available) {
                    // Vault creds or SSO token available — attempt auto-connect.
                    // Backend _inject_sso_token handles SSO token passthrough transparently.
                    const { data: connectData } = await apiRequest<any>(CONNECTOR_ACTION_URLS.CONNECT, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ connector_id: connectorIdRef.current, params: {}, persist: !statusData.sso_available }),
                    });
                    if (connectData.status === 'connected') {
                        onConnected?.();
                    }
                }
            } catch (err) {
                console.warn('Auto-connect failed for', connectorIdRef.current, err);
            } finally {
                setIsConnecting(false);
            }
        })();
    }, [autoConnect, ssoAutoConnect, connectorId]);

    // A proposed connection that needs nothing from the user connects on its own, once.
    const connectNowTried = useRef(false);
    useEffect(() => {
        if (!takeConnectNow || connectNowTried.current || isConnecting) return;
        const missing = paramDefs.some(param => param.required && param.tier !== 'auth' && !(param.sensitive || param.type === 'password')
            && !String(params[param.name] ?? '').trim());
        const needsSecret = paramDefs.some(param => param.required && (param.sensitive || param.type === 'password'));
        if (missing || needsSecret) return;
        connectNowTried.current = true;
        if (takeConnectNow()) void connectAndListTables();
    }, [takeConnectNow, params, paramDefs, isConnecting, connectAndListTables]);

    // Wide surfaces read the guide beside the form; the chat card keeps it collapsed below.
    const showSideGuide = !compact && !!setupDetailsContent;

    // Type scale — the panel uses exactly two sizes: `titleFontSize` for the
    // two section headings, `bodyFontSize` for everything else (labels, inputs,
    // help text, buttons). Compact hosts step the whole scale down one notch.
    const titleFontSize = compact ? '0.8125rem' : '0.9375rem';
    const bodyFontSize = compact ? '0.75rem' : '0.8125rem';
    const labelSx = {
        fontSize: bodyFontSize,
        fontWeight: weight(500),
        lineHeight: 1.4,
        mb: compact && !comfortableSpacing ? 0.25 : 0.5,
    };
    const fieldGap = comfortableSpacing ? 2 : compact ? 1 : 1.5;
    const sectionGap = comfortableSpacing ? 2 : compact ? 1.25 : 2;
    const fieldLabelProps = (paramDef: typeof paramDefs[number]) => comfortableSpacing ? {
        label: paramDef.name.replace(/_/g, ' ').replace(/^./, first => first.toUpperCase()),
        required: paramDef.required,
    } : {};
    // Inputs otherwise keep MUI's 14px, which is the one size that breaks the scale.
    const fieldSx = {
        '& .MuiInputBase-root': { fontSize: comfortableSpacing ? '0.875rem' : bodyFontSize },
        ...(comfortableSpacing ? { '& .MuiInputLabel-root': { fontSize: '0.875rem' } } : {}),
        ...(compact && !comfortableSpacing ? {
            '& .MuiOutlinedInput-root': { height: 32 },
            '& .MuiOutlinedInput-input': { paddingTop: '5.5px', paddingBottom: '5.5px' },
            '& .MuiAutocomplete-inputRoot': {
                paddingTop: '0 !important',
                paddingBottom: '0 !important',
            },
            '& .MuiAutocomplete-inputRoot .MuiAutocomplete-input': {
                paddingTop: '5.5px !important',
                paddingBottom: '5.5px !important',
            },
            '& .MuiFormHelperText-root': { fontSize: '0.6875rem', marginTop: '2px' },
        } : {}),
    };
    const actionButtonSx = {
        textTransform: 'none' as const,
        fontSize: bodyFontSize,
        ...(comfortableSpacing ? { py: 0.5, px: 1.5, minHeight: 32 } : compact ? { py: 0.25, minHeight: 0 } : {}),
    };
    // Section toggles (advanced settings, setup notes) read as text with a chevron, not as fields.
    const disclosureSx = comfortableSpacing || !compact ? {
        backgroundColor: 'transparent', borderRadius: 0, overflow: 'visible',
        '& .MuiAccordionSummary-root': {
            minHeight: 32, px: 0, width: 'fit-content', maxWidth: '100%',
            flexDirection: 'row-reverse', gap: 0.5, color: compact || comfortableSpacing ? 'text.secondary' : 'text.primary',
        },
        '& .MuiAccordionSummary-content': { my: 0 },
        '& .MuiAccordionDetails-root': { px: 0, pt: 1.5, pb: 0 },
    } : {};

    const setupGuideBody = setupDetailsContent ? (
        <Box sx={(theme) => ({
            minWidth: 0,
            maxWidth: '100%',
            fontFamily: theme.typography.fontFamily,
            // The reference column stays a step smaller than the form it explains.
            fontSize: compact ? bodyFontSize : '0.8125rem',
            lineHeight: 1.6,
            color: 'text.primary',
            '& *': { fontSize: 'inherit', lineHeight: 'inherit' },
            '& p, & li': { overflowWrap: 'anywhere' },
            '& p': { margin: '0 0 10px 0', '&:last-child': { marginBottom: 0 } },
            '& code': {
                fontFamily: 'var(--df-font-mono)',
                backgroundColor: 'action.hover',
                padding: '1px 4px',
                borderRadius: 0.5,
                overflowWrap: 'anywhere',
                boxDecorationBreak: 'clone',
                WebkitBoxDecorationBreak: 'clone',
            },
            '& pre': {
                maxWidth: '100%',
                fontFamily: 'var(--df-font-mono)',
                backgroundColor: 'action.hover',
                padding: 1,
                overflowX: 'auto',
                margin: '10px 0',
                '& code': { backgroundColor: 'transparent', padding: 0, overflowWrap: 'normal' },
            },
            '& a': { color: 'primary.main', overflowWrap: 'anywhere' },
            '& ul, & ol': { paddingLeft: 2.5, margin: '10px 0' },
            '& li': { marginBottom: 0.5 },
            '& strong': { fontWeight: weight(500), color: 'text.primary' },
            '& h1, & h2, & h3, & h4': { fontWeight: weight(600), margin: '14px 0 6px' },
            '& blockquote': { m: 0, mt: 0.75, pl: 1.25, borderLeft: '2px solid', borderColor: 'divider' },
        })}>
            <SetupGuide content={setupDetailsContent} />
        </Box>
    ) : null;

    // The other way to set up: hand the user to the data agent's chat, which can
    // inspect local config, run checks and fill in the connection there.
    const askAgentButton = onAskAgent ? (
        <Button
            variant="contained"
            color="primary"
            startIcon={<AgentToyIcon sx={{ fontSize: `${iconVar.md} !important` }} />}
            onClick={() => {
                onAskAgent(t('db.askAgentPrompt', {
                    connector: loaderTypeKey,
                    defaultValue: 'I need help setting up a {{connector}} connection. Walk me through the available options, explain what each parameter expects, and help me troubleshoot if it fails.',
                }));
            }}
            sx={{ ...actionButtonSx, maxWidth: '100%', px: 2, fontWeight: weight(600) }}
        >
            {t('db.startSetupChat', { defaultValue: 'Start chat' })}
        </Button>
    ) : null;

    if (configuredParams) return <Box aria-busy={isConnecting} sx={{ maxWidth: 560, width: '100%', minWidth: 0, display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 2 }}>
        <Typography variant="subtitle1" sx={{ fontSize: titleFontSize, fontWeight: weight(600), lineHeight: 1.5 }}>
            {t('db.connectionDetails', { defaultValue: 'Connection details' })}
        </Typography>
        <Box component="dl" sx={{ m: 0, width: '100%', display: 'grid', gridTemplateColumns: 'minmax(90px, 1fr) minmax(0, 3fr)', '& > dt, & > dd': { py: 0.75, borderBottom: 1, borderColor: 'divider' } }}>
            {Object.entries(configuredParams).map(([name, value]) => <React.Fragment key={name}>
                <Typography component="dt" variant="body2" color="text.secondary" sx={{ pr: 2, overflowWrap: 'anywhere' }}>{name.replaceAll('_', ' ')}</Typography>
                <Typography component="dd" variant="body2" sx={{ m: 0, overflowWrap: 'anywhere' }}>{String(value) || '-'}</Typography>
            </React.Fragment>)}
        </Box>
        {connectionError && <Typography role="alert" color="error" variant="body2" sx={{ overflowWrap: 'anywhere', width: '100%' }}>{connectionError}</Typography>}
        <Button variant="contained" size="small" sx={{ ...actionButtonSx, borderRadius: 1 }} disabled={isConnecting} onClick={() => connectAndListTables()}
            startIcon={isConnecting ? <CircularProgress size={18} color="inherit" /> : getConnectorIcon(loaderTypeKey)}>
            {connectionError ? t('model.retryConnection', { defaultValue: 'Retry connection' }) : t('db.connect', { suffix: '' })}
        </Button>
        {isConnecting && <Typography role="status" variant="body2" color="text.secondary">{connectProgress || t('db.connecting', { defaultValue: 'Connecting...' })}</Typography>}
    </Box>;

    return (
        <Box aria-busy={isConnecting} sx={{position: 'relative', p: 0, pb: compact ? 0.5 : 2, display: 'flex', flexDirection: 'column' }}>
            {connectionError && <Typography role="alert" color="error" variant="body2" sx={{ overflowWrap: 'anywhere', mb: 1 }}>{connectionError}</Typography>}
            {isConnecting && <Box role="status" sx={{
                position: "absolute", top: 0, left: 0, width: "100%", height: "100%", 
                display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 1, zIndex: 1000,
                backgroundColor: paper(0.25)
            }}>
                <CircularProgress size={20} />
                {connectProgress && (
                    <Typography sx={{
                        fontSize: textVar.sm, fontWeight: weight(500), color: 'text.primary',
                        textAlign: 'center', px: 1.5, py: 0.5, maxWidth: 380, wordBreak: 'break-word',
                        backgroundColor: paper(0.95), borderRadius: 1,
                    }}>
                        {connectProgress}
                    </Typography>
                )}
            </Box>}
            {/* Connection form. Catalog browsing + table loading live in
                the data-source sidebar — this dialog is for create / edit /
                re-auth only. */}
            <Box sx={{
                display: 'grid',
                gridTemplateColumns: showSideGuide
                    ? { xs: 'minmax(0, 1fr)', md: 'minmax(440px, 1.55fr) minmax(280px, 1fr)' }
                    : 'minmax(0, 1fr)',
                columnGap: { xs: 0, md: 4 },
                rowGap: askAgentButton ? 2 : compact ? (comfortableSpacing ? 2.5 : 2) : 3,
                alignItems: 'start',
                width: '100%',
                maxWidth: compact ? '100%' : (showSideGuide ? 940 : 520),
                mx: 'auto',
                px: compact ? 0 : { xs: 0, sm: 1 },
                boxSizing: 'border-box',
            }}>
                {askAgentButton && formTitle && (
                    <Typography component="h2" sx={{ gridColumn: '1 / -1', fontSize: textVar.lg, fontWeight: weight(600) }}>
                        {formTitle}
                    </Typography>
                )}
                {askAgentButton && (
                    <Box sx={{ gridColumn: '1 / -1' }}>
                        <Typography component="h3" variant="subtitle1" sx={{ fontSize: titleFontSize, fontWeight: weight(600), lineHeight: 1.5, mb: 1.5 }}>
                            {t('db.askAgent', { defaultValue: 'Option 1: Set up with agent' })}
                        </Typography>
                        <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1.5 }}>
                            <Typography color="text.secondary" sx={{ fontSize: bodyFontSize }}>
                                {t('db.agentSetupHint', { defaultValue: 'The agent can guide you through the settings and help troubleshoot connection issues.' })}
                            </Typography>
                            {askAgentButton}
                        </Box>
                        <Divider sx={{ my: 1.5, color: 'text.secondary', fontSize: bodyFontSize }}>
                            {t('upload.or')}
                        </Divider>
                        <Typography component="h3" variant="subtitle1" sx={{ fontSize: titleFontSize, fontWeight: weight(600), lineHeight: 1.5 }}>
                            {t('db.setupDirectly', { defaultValue: 'Option 2: Set up directly' })}
                        </Typography>
                    </Box>
                )}
                <Box sx={{ minWidth: 0 }}>
                    {formFieldsBefore && <Box sx={{ mb: fieldGap }}>{formFieldsBefore}</Box>}
                    {!askAgentButton && formTitle && (
                        <Typography variant="subtitle1" sx={{ fontSize: titleFontSize, fontWeight: weight(600), lineHeight: 1.5, mb: 1.5 }}>
                            {formTitle}
                        </Typography>
                    )}
                    {(() => {
                        const hasTiers = paramDefs.some(p => p.tier);
                        const fieldStackSx = {
                            display: 'grid',
                            gap: fieldGap,
                            width: '100%',
                            minWidth: 0,
                        };
                        if (!hasTiers) {
                            // Legacy connectors expose no tier metadata, so all fields share one stack.
                            return (
                                <Box sx={fieldStackSx}>
                                    {paramDefs.map((paramDef) => (
                                        <Box key={paramDef.name} sx={{ minWidth: 0 }}>
                                            {(!comfortableSpacing || paramDef.type === 'boolean' || paramDef.type === 'bool') && <Typography variant="body2" sx={labelSx}>
                                                {paramDef.name}{paramDef.required ? ' *' : ''}
                                            </Typography>}
                                            {paramDef.type === 'boolean' || paramDef.type === 'bool' ? renderBooleanParam(paramDef) : <DraftTextField
                                                size="small" fullWidth
                                                {...fieldLabelProps(paramDef)}
                                                sx={fieldSx}
                                                type={paramDef.type === 'password' ? 'password' : 'text'}
                                                value={sensitiveParamNames.has(paramDef.name) ? (sensitiveParams[paramDef.name] ?? '') : (params[paramDef.name] ?? '')}
                                                placeholder={getParamPlaceholder(paramDef)}
                                                onDraftChange={(value) => updateParamDraft(paramDef.name, value)}
                                                onCommit={(value) => commitParamDraft(paramDef.name, value)}
                                            />}
                                            {paramHint(paramDef.name)}
                                        </Box>
                                    ))}
                                    <Portal container={actionContainer} disablePortal={!actionContainer}><Button variant="contained" size="small" disabled={isConnecting}
                                        sx={actionContainer ? { minHeight: 28, fontSize: textVar.md } : { ...actionButtonSx, justifySelf: 'start' }} onClick={() => connectAndListTables()}>
                                        {onStageConnection ? 'Test and save' : t('db.connect', { suffix: '' })}
                                    </Button></Portal>
                                </Box>
                            );
                        }

                        const renderParamGrid = (tierParams: typeof paramDefs) => {
                            // Kusto cluster field: manual URL input plus a
                            // public sample-cluster hint. The hint is never
                            // prefilled; selecting it explicitly starts database
                            // discovery and moves the user to the next field.
                            const isKustoCluster = (name: string) =>
                                loaderTypeKey === 'kusto' && name === 'kusto_cluster';
                            const isKustoDatabase = (name: string) =>
                                loaderTypeKey === 'kusto' && name === 'kusto_database';
                            const renderFieldRow = (paramDef: typeof tierParams[number], input: React.ReactNode, action?: React.ReactNode) => (
                                <Box key={paramDef.name} sx={{ minWidth: 0 }}>
                                    {(!comfortableSpacing || paramDef.type === 'boolean' || paramDef.type === 'bool') && <Typography variant="body2" sx={labelSx}>
                                        {paramDef.name}{paramDef.required ? ' *' : ''}
                                    </Typography>}
                                    <Box sx={{
                                        display: 'grid',
                                        gridTemplateColumns: action ? 'minmax(0, 1fr) 32px' : 'minmax(0, 1fr)',
                                        columnGap: action ? 0.5 : 0,
                                        alignItems: 'center',
                                        minWidth: 0,
                                    }}>
                                        {input}
                                        {action && (
                                            <Box sx={{ width: 32, height: 32, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                                                {action}
                                            </Box>
                                        )}
                                    </Box>
                                    {paramHint(paramDef.name)}
                                </Box>
                            );
                            return (
                            <Box sx={fieldStackSx}>
                                {tierParams.map((paramDef) => (
                                    isKustoCluster(paramDef.name) ? (
                                        renderFieldRow(paramDef,
                                        <Autocomplete
                                            sx={{ width: '100%', minWidth: 0 }}
                                            freeSolo
                                            forcePopupIcon={browseKusto}
                                            openOnFocus={browseKusto}
                                            options={browseKusto ? [...new Set(kustoClusters.map(cluster => cluster.uri))] : [KUSTO_HELP_CLUSTER]}
                                            loading={browseKusto && clustersLoading}
                                            renderOption={(props, uri) => {
                                                const cluster = kustoClusters.find(item => item.uri === uri);
                                                return <Box component="li" {...props} key={uri}
                                                    sx={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start !important', overflowWrap: 'anywhere' }}>
                                                    <Typography variant="body2">{cluster?.name || uri}</Typography>
                                                    {cluster && <Typography variant="caption" color="text.secondary">
                                                        {[cluster.resource_group, cluster.region, cluster.state].filter(Boolean).join(' / ')}
                                                    </Typography>}
                                                </Box>;
                                            }}
                                            slotProps={{ listbox: { sx: { fontSize: bodyFontSize } } }}
                                            value={params[paramDef.name] ?? ''}
                                            onChange={(_event, value) => {
                                                invalidateDatabaseDiscovery();
                                                dispatch(dfActions.updateDataLoaderConnectParam({ dataLoaderType, paramName: 'kusto_database', paramValue: '' }));
                                                dispatch(dfActions.updateDataLoaderConnectParam({
                                                    dataLoaderType,
                                                    paramName: paramDef.name,
                                                    paramValue: value ?? '',
                                                }));
                                                if (value && (value === KUSTO_HELP_CLUSTER || kustoClusters.some(cluster => cluster.uri === value))) {
                                                    void loadKustoDatabases({ kusto_cluster: value });
                                                }
                                            }}
                                            onInputChange={(_event, value, reason) => {
                                                if (reason === 'input') {
                                                    invalidateDatabaseDiscovery();
                                                    dispatch(dfActions.updateDataLoaderConnectParam({ dataLoaderType, paramName: 'kusto_database', paramValue: '' }));
                                                    dispatch(dfActions.updateDataLoaderConnectParam({
                                                        dataLoaderType,
                                                        paramName: paramDef.name,
                                                        paramValue: value,
                                                    }));
                                                }
                                            }}
                                            renderInput={(inputParams) => (
                                                <TextField
                                                    {...inputParams}
                                                    size="small" fullWidth
                                                    {...fieldLabelProps(paramDef)}
                                                    sx={fieldSx}
                                                    placeholder={getParamHelp(paramDef) || getParamPlaceholder(paramDef)}
                                                />
                                            )}
                                        />,
                                        <Tooltip title={t('db.findClusterPortal', { defaultValue: 'Find your cluster in the Azure portal' })}>
                                            <IconButton size="small" component="a" href="https://portal.azure.com/#browse/Microsoft.Kusto%2Fclusters" target="_blank" rel="noopener noreferrer">
                                                <OpenInNewIcon sx={{ fontSize: iconVar.md }} />
                                            </IconButton>
                                        </Tooltip>
                                        )
                                    ) : isKustoDatabase(paramDef.name) ? (
                                        renderFieldRow(paramDef,
                                        <Autocomplete
                                            freeSolo
                                            slotProps={{ listbox: { sx: { fontSize: bodyFontSize } } }}
                                            open={databaseMenuOpen}
                                            onOpen={() => {
                                                setDatabaseMenuOpen(true);
                                                if (databaseOptions.length === 0 && !isLoadingDatabases) {
                                                    void loadKustoDatabases();
                                                }
                                            }}
                                            onClose={(_event, reason) => {
                                                if (!isLoadingDatabases && reason !== 'blur') {
                                                    setDatabaseMenuOpen(false);
                                                }
                                            }}
                                            options={databaseOptions}
                                            loading={isLoadingDatabases}
                                            loadingText={(
                                                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, py: 0.5 }}>
                                                    <CircularProgress size={14} />
                                                    {t('db.loadingDatabases', { defaultValue: 'Loading databases…' })}
                                                </Box>
                                            )}
                                            noOptionsText={databaseDiscoveryError || t('db.noDatabasesFound', { defaultValue: 'No databases found; enter a name manually.' })}
                                            value={params[paramDef.name] ?? ''}
                                            onChange={(_event, value) => {
                                                dispatch(dfActions.updateDataLoaderConnectParam({
                                                    dataLoaderType,
                                                    paramName: paramDef.name,
                                                    paramValue: value ?? '',
                                                }));
                                            }}
                                            onInputChange={(_event, value, reason) => {
                                                if (reason === 'input') {
                                                    dispatch(dfActions.updateDataLoaderConnectParam({
                                                        dataLoaderType,
                                                        paramName: paramDef.name,
                                                        paramValue: value,
                                                    }));
                                                }
                                            }}
                                            renderInput={(inputParams) => (
                                                <TextField
                                                    {...inputParams}
                                                    size="small" fullWidth
                                                    {...fieldLabelProps(paramDef)}
                                                    sx={fieldSx}
                                                    placeholder={getParamHelp(paramDef) || getParamPlaceholder(paramDef)}
                                                    error={!!databaseDiscoveryError}
                                                    helperText={databaseDiscoveryError || undefined}
                                                />
                                            )}
                                        />
                                        )
                                    ) : paramDef.type === 'boolean' || paramDef.type === 'bool' ? (
                                        renderFieldRow(paramDef, renderBooleanParam(paramDef))
                                    ) : paramDef.options ? (
                                        renderFieldRow(paramDef,
                                        <Autocomplete
                                            freeSolo
                                            options={paramDef.options}
                                            slotProps={{ listbox: { sx: { fontSize: bodyFontSize } } }}
                                            value={params[paramDef.name] ?? ''}
                                            onChange={(_event, value) => {
                                                dispatch(dfActions.updateDataLoaderConnectParam({
                                                    dataLoaderType,
                                                    paramName: paramDef.name,
                                                    paramValue: value ?? '',
                                                }));
                                            }}
                                            onInputChange={(_event, value, reason) => {
                                                if (reason === 'input') {
                                                    dispatch(dfActions.updateDataLoaderConnectParam({
                                                        dataLoaderType,
                                                        paramName: paramDef.name,
                                                        paramValue: value,
                                                    }));
                                                }
                                            }}
                                            renderInput={(inputParams) => (
                                                <TextField
                                                    {...inputParams}
                                                    size="small" fullWidth
                                                    {...fieldLabelProps(paramDef)}
                                                    sx={fieldSx}
                                                    placeholder={getParamHelp(paramDef) || getParamPlaceholder(paramDef)}
                                                />
                                            )}
                                        />
                                        )
                                    ) : (
                                    renderFieldRow(paramDef,
                                    <DraftTextField
                                        size="small" fullWidth
                                        {...fieldLabelProps(paramDef)}
                                        sx={fieldSx}
                                        type={paramDef.type === 'password' ? 'password' : 'text'}
                                        value={sensitiveParamNames.has(paramDef.name) ? (sensitiveParams[paramDef.name] ?? '') : (params[paramDef.name] ?? '')}
                                        placeholder={getParamHelp(paramDef) || getParamPlaceholder(paramDef)}
                                        onDraftChange={(value) => updateParamDraft(paramDef.name, value)}
                                        onCommit={(value) => commitParamDraft(paramDef.name, value)}
                                    />
                                    )
                                    )
                                ))}
                            </Box>
                            );
                        };

                        const connectionParams = paramDefs.filter(p => p.tier === 'connection' && !p.advanced);
                        const advancedConnectionParams = paramDefs.filter(p => p.tier === 'connection' && p.advanced);
                        const filterParams = paramDefs.filter(p => p.tier === 'filter');
                        const authParams = paramDefs.filter(p => p.tier === 'auth');
                        const selectedAuthPath = authPaths.find(path => path.id === params._auth_path)
                            || authPaths.find(path => path.default)
                            || authPaths[0];
                        const selectedAuthFieldNames = new Set(selectedAuthPath?.fields || authParams.map(p => p.name));
                        const selectedAuthParams = authParams.filter(p => selectedAuthFieldNames.has(p.name));
                        const hasDelegated = !!delegatedLogin?.login_url
                            && (!selectedAuthPath || selectedAuthPath.kind === 'delegated_login');
                        const connectLabel = onStageConnection ? 'Test and save' : onBeforeConnect && !comfortableSpacing
                            ? t('db.createConnector', { defaultValue: 'Create Connector' })
                            : t('db.connect', { suffix: (params.table_filter || '').trim() ? t('db.withFilter') : '' });
                        const hasGuidedSubscription = Boolean(azureSubscription) && !clustersLoading && kustoClusters.length > 0;
                        const hasGuidedCluster = hasGuidedSubscription && Boolean(String(params.kusto_cluster || '').trim());
                        const hasGuidedDatabase = hasGuidedCluster && Boolean(String(params.kusto_database || '').trim());
                        const visibleConnectionParams = browseKusto ? connectionParams.filter(param =>
                            param.name === 'kusto_cluster' ? hasGuidedSubscription
                                : param.name === 'kusto_database' ? hasGuidedCluster : true
                        ) : connectionParams;
                        const showConnectAction = (!hasDelegated || selectedAuthParams.length > 0)
                            && (!browseKusto || hasGuidedDatabase);

                        // Where-to-connect comes before how-to-sign-in, unless the sign-in choice changes
                        // everything below it: on local Kusto, a CLI identity browses subscriptions, clusters
                        // and databases, while other paths type them in. Keyed on the connector rather than the
                        // sign-in state, so the form never reorders midway.
                        const authDrivesFields = loaderTypeKey === 'kusto' && isLocalMode && authPaths.some(path => path.cli_login);
                        const orderSx = (order: number) => authDrivesFields ? { order } : {};
                        // The dialog and the canvas card attach the chosen method's details to its tab; the inline chat card stays flat.
                        const authPanel = (!compact || comfortableSpacing) && authPaths.length > 1 && Boolean(selectedAuthPath?.description
                            || (isLocalMode && selectedAuthPath?.cli_login) || hasDelegated || selectedAuthParams.length > 0);

                        const advancedSettings = advancedConnectionParams.length > 0 && (
                            <Accordion disableGutters elevation={0} expanded={showAdvancedConnection}
                                onChange={() => setShowAdvancedConnection(value => !value)}
                                sx={theme => ({
                                    backgroundColor: alpha(theme.palette.text.primary, 0.04), borderRadius: 1, overflow: 'hidden',
                                    '&:before': { display: 'none' },
                                    '& .MuiAccordionSummary-root': { minHeight: compact ? 30 : 40, px: compact ? 1 : 1.5 },
                                    '& .MuiAccordionSummary-content': { my: compact ? 0.5 : 1 },
                                    '& .MuiAccordionSummary-expandIconWrapper .MuiSvgIcon-root': { fontSize: compact ? 18 : 24 },
                                    '& .MuiAccordionDetails-root': { px: compact ? 1 : 1.5, pt: 0.5, pb: compact ? 1 : 1.5 },
                                    ...disclosureSx,
                                })}>
                                <AccordionSummary expandIcon={<ExpandMoreIcon />}>
                                    <Typography variant="body2" sx={{ fontSize: bodyFontSize }}>
                                        {t('db.advancedSettings', { defaultValue: 'Advanced settings' })}
                                    </Typography>
                                </AccordionSummary>
                                <AccordionDetails>{renderParamGrid(advancedConnectionParams)}</AccordionDetails>
                            </Accordion>
                        );

                        return (
                            <Box sx={{ display: 'grid', gap: sectionGap, width: '100%' }}>
                                {browseKusto && <Box sx={{ display: 'grid', gap: 1, ...orderSx(1) }}>
                                    {browseKusto && <>
                                        <Box>
                                        {/* Labelled like the fields below it; the chat card floats its labels instead. */}
                                        {!comfortableSpacing && <Typography variant="body2" sx={labelSx}>{t('model.azureSubscription')}</Typography>}
                                        <Box sx={{ display: 'flex', gap: 0.5, alignItems: 'center' }}>
                                            <Autocomplete fullWidth size="small" options={azureSubscriptions}
                                                sx={{ minWidth: 0, flex: 1 }}
                                                value={azureSubscriptions.find(item => item.id === azureSubscription) || null}
                                                getOptionLabel={item => item.name}
                                                isOptionEqualToValue={(option, value) => option.id === value.id}
                                                loading={subscriptionsLoading} disabled={isConnecting}
                                                onChange={(_event, value) => {
                                                    setAzureSubscription(value?.id || '');
                                                    setKustoClusters([]);
                                                    setClusterDiscoveryError('');
                                                    invalidateDatabaseDiscovery();
                                                    dispatch(dfActions.updateDataLoaderConnectParam({ dataLoaderType, paramName: 'kusto_cluster', paramValue: '' }));
                                                    dispatch(dfActions.updateDataLoaderConnectParam({ dataLoaderType, paramName: 'kusto_database', paramValue: '' }));
                                                }}
                                                renderInput={inputParams => <TextField {...inputParams} sx={fieldSx}
                                                    {...(comfortableSpacing ? { label: t('model.azureSubscription') } : { placeholder: t('db.selectSubscription', { defaultValue: 'Select a subscription' }) })} />}
                                            />
                                            <Tooltip title={t('db.refreshClusters', { defaultValue: 'Refresh Azure clusters' })}><span>
                                                <IconButton size="small" aria-label={t('db.refreshClusters', { defaultValue: 'Refresh Azure clusters' })}
                                                    disabled={subscriptionsLoading || clustersLoading || isConnecting}
                                                    onClick={() => {
                                                        invalidateDatabaseDiscovery();
                                                        dispatch(dfActions.updateDataLoaderConnectParam({ dataLoaderType, paramName: 'kusto_cluster', paramValue: '' }));
                                                        dispatch(dfActions.updateDataLoaderConnectParam({ dataLoaderType, paramName: 'kusto_database', paramValue: '' }));
                                                        if (azureSubscription) setClusterRefresh(current => current + 1);
                                                        else setSubscriptionRefresh(current => current + 1);
                                                    }}><RefreshIcon fontSize="small" /></IconButton>
                                            </span></Tooltip>
                                        </Box>
                                        </Box>
                                        {(subscriptionsLoading || clustersLoading) && <Box role="status" sx={{ display: 'flex', gap: 0.75, alignItems: 'center', color: 'text.secondary' }}>
                                            <CircularProgress size={12} color="inherit" />
                                            <Typography variant="caption">{subscriptionsLoading
                                                ? t('db.loadingSubscriptions', { defaultValue: 'Loading Azure subscriptions...' })
                                                : t('db.loadingClusters', { defaultValue: 'Loading Azure clusters...' })}</Typography>
                                        </Box>}
                                        {subscriptionError && <Typography variant="caption" color="error" role="alert">{subscriptionError}</Typography>}
                                        {clusterDiscoveryError && <Typography variant="caption" color="error" role="alert">{clusterDiscoveryError}</Typography>}
                                        {!subscriptionsLoading && !subscriptionError && !azureSubscriptions.length && <Typography variant="caption" color="text.secondary">
                                            {t('db.noAzureSubscriptions', { defaultValue: 'No subscriptions available. You can enter a cluster URL manually.' })}
                                        </Typography>}
                                        {azureSubscription && !clustersLoading && !clusterDiscoveryError && !kustoClusters.length && <Typography variant="caption" color="text.secondary">
                                            {t('db.noAzureClustersInSubscription', { defaultValue: 'No clusters found in this subscription. Select another subscription or enter a cluster URL manually.' })}
                                        </Typography>}
                                    </>}
                                </Box>}
                                {visibleConnectionParams.length > 0 && (
                                    <Box sx={{ display: 'grid', gap: sectionGap, ...orderSx(1) }}>
                                        {renderParamGrid(visibleConnectionParams)}
                                        {advancedSettings}
                                    </Box>
                                )}

                                {filterParams.length > 0 && (!browseKusto || hasGuidedDatabase) && <Box sx={orderSx(2)}>{renderParamGrid(filterParams)}</Box>}

                                {/* Auth path selection reveals only the selected path's credential fields. */}
                                <Box sx={{ display: 'grid', gap: sectionGap, ...orderSx(0) }}>
                                    {authPaths.length > 1 && (
                                        <ToggleButtonGroup
                                            exclusive
                                            fullWidth
                                            size="small"
                                            value={selectedAuthPath?.id || ''}
                                            onChange={(_event, value) => {
                                                if (!value) return;
                                                selectAuthPath(value);
                                            }}
                                            aria-label={t('db.tierAuth')}
                                            sx={(theme) => compact && !comfortableSpacing ? ({
                                                '& .MuiToggleButton-root': {
                                                    textTransform: 'none',
                                                    color: 'text.secondary',
                                                    borderColor: 'divider',
                                                    ...(compact ? { fontSize: '0.7rem', py: 0.375, px: 1, lineHeight: 1.3 } : {}),
                                                    ...(comfortableSpacing ? { fontSize: '0.875rem', minHeight: 40, py: 1, px: 1.5, minWidth: 0, overflowWrap: 'anywhere' } : {}),
                                                    '&:hover': { backgroundColor: 'action.hover' },
                                                    '&.Mui-selected': {
                                                        color: 'primary.dark',
                                                        fontWeight: weight(600),
                                                        backgroundColor: alpha(theme.palette.primary.main, 0.1),
                                                        '&:hover': { backgroundColor: alpha(theme.palette.primary.main, 0.14) },
                                                    },
                                                },
                                            }) : ({
                                                // The standard toggle group, as in the model settings.
                                                ...(authPanel ? {
                                                    '& .MuiToggleButtonGroup-firstButton': { borderBottomLeftRadius: 0 },
                                                    '& .MuiToggleButtonGroup-lastButton': { borderBottomRightRadius: 0 },
                                                } : {}),
                                                '& .MuiToggleButton-root': {
                                                    textTransform: 'none', fontSize: comfortableSpacing ? '0.875rem' : bodyFontSize, py: 0.625,
                                                    color: 'text.primary',
                                                    ...(comfortableSpacing ? { minHeight: 36, minWidth: 0, overflowWrap: 'anywhere' } : {}),
                                                },
                                            })}
                                        >
                                            {authPaths.map(path => (
                                                <ToggleButton
                                                    key={path.id}
                                                    value={path.id}
                                                >
                                                    {path.label}
                                                </ToggleButton>
                                            ))}
                                        </ToggleButtonGroup>
                                    )}

                                    {/* The chosen tab's description and fields sit in a panel hanging from the tab,
                                        so it's clear they belong to that sign-in method. */}
                                    <Box sx={authPanel ? {
                                        display: 'grid', gap: sectionGap, mt: -sectionGap, px: 2, py: 1.75,
                                        border: 1, borderTop: 0, borderColor: 'divider', borderBottomLeftRadius: 4, borderBottomRightRadius: 4,
                                    } : { display: 'contents' }}>
                                    {authPaths.length > 1 && selectedAuthPath?.description && (compact && !comfortableSpacing ? (
                                        <Box sx={(theme) => ({
                                            display: 'flex', alignItems: 'flex-start', gap: 1,
                                            px: 1, py: 0.75, backgroundColor: alpha(theme.palette.primary.main, 0.06),
                                        })}>
                                            <InfoOutlinedIcon sx={{ fontSize: 15, color: 'primary.main', mt: '2px', flexShrink: 0 }} />
                                            <Typography variant="body2" sx={{ fontSize: bodyFontSize, lineHeight: 1.5 }}>
                                                {withInlineCode(selectedAuthPath.description)}
                                            </Typography>
                                        </Box>
                                    ) : (
                                        <Typography variant="body2" sx={{
                                            fontSize: bodyFontSize, lineHeight: 1.5, color: 'text.secondary',
                                            '& code': { fontFamily: 'var(--df-font-mono)', fontSize: '0.92em', color: 'text.primary' },
                                        }}>
                                            {withInlineCode(selectedAuthPath.description)}
                                        </Typography>
                                    ))}

                                    {isLocalMode && selectedAuthPath?.cli_login && (
                                        <Box sx={{ display: 'grid', gap: 0.75 }}>
                                            {cliStatusLoading && <Typography variant="caption" color="text.secondary" role="status">
                                                {t('db.cliStatusChecking', { defaultValue: 'Checking Azure CLI sign-in...' })}
                                            </Typography>}
                                            {cliLoginError && <Typography variant="caption" color="error" role="alert" sx={{ overflowWrap: 'anywhere' }}>
                                                {cliLoginError}
                                            </Typography>}
                                            {cliLoginStatus?.signed_in ? (
                                                <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', columnGap: 2, rowGap: 0.75 }}>
                                                {<Box sx={(theme) => ({
                                                    display: 'flex', alignItems: 'center', gap: 1,
                                                    flex: '1 1 200px', minWidth: 0, overflowWrap: 'anywhere',
                                                    px: compact ? 1 : 1.5, py: compact ? 0.625 : 1,
                                                    color: 'success.dark',
                                                    backgroundColor: alpha(theme.palette.success.main, 0.08),
                                                })}>
                                                    <CheckCircleOutlineIcon sx={{ fontSize: compact ? 15 : 17, flexShrink: 0 }} />
                                                    <Typography variant="body2" sx={{ fontSize: bodyFontSize, color: 'inherit' }}>
                                                        {browseKusto ? t('db.cliSignedInAs', {
                                                            user: cliLoginStatus.account?.user || t('db.cliLoginCurrentAccount', { defaultValue: 'your current account' }),
                                                            defaultValue: 'Signed in as {{user}}.',
                                                        }) : t('db.cliLoginReady', {
                                                            user: cliLoginStatus.account?.user || t('db.cliLoginCurrentAccount', { defaultValue: 'your current account' }),
                                                            defaultValue: 'Signed in as {{user}}. You are ready to connect.',
                                                        })}
                                                    </Typography>
                                                </Box>}
                                                {canBrowseKusto && <Button size="small" sx={{ ml: 'auto', textTransform: 'none', p: 0, minWidth: 0 }}
                                                    disabled={isConnecting} onClick={() => {
                                                        if (!browseKusto) {
                                                            invalidateDatabaseDiscovery();
                                                            dispatch(dfActions.updateDataLoaderConnectParam({ dataLoaderType, paramName: 'kusto_cluster', paramValue: '' }));
                                                            dispatch(dfActions.updateDataLoaderConnectParam({ dataLoaderType, paramName: 'kusto_database', paramValue: '' }));
                                                        }
                                                        setKustoManualEntry(current => !current);
                                                    }}>
                                                    {browseKusto ? t('db.enterClusterDetailsManually', { defaultValue: 'Enter cluster details manually' }) : t('db.browseClusters', { defaultValue: 'Browse Azure clusters' })}
                                                </Button>}
                                                </Box>
                                            ) : cliLoginStatus?.installed === false ? (
                                                <Typography variant="body2" sx={{ fontSize: bodyFontSize }}>
                                                    {t('db.cliNotInstalled', { defaultValue: 'Azure CLI not found. Install it and run `az login` in a terminal before connecting.' })}
                                                </Typography>
                                            ) : <Button variant="outlined" size="small"
                                                sx={{ ...actionButtonSx, justifySelf: 'start' }}
                                                disabled={cliStatusLoading || cliLoginPending || isConnecting}
                                                onClick={handleCliLogin}
                                                startIcon={cliLoginPending ? <CircularProgress size={14} color="inherit" /> : undefined}>
                                                {cliLoginPending
                                                    ? t('db.cliSignInPending', { defaultValue: 'Waiting for Azure CLI sign-in...' })
                                                    : t('db.cliLogin', { defaultValue: 'Sign in with Azure CLI' })}
                                            </Button>}
                                        </Box>
                                    )}

                                    {hasDelegated && selectedAuthParams.length > 0 ? (
                                        <Box sx={{ display: 'grid', gap: sectionGap }}>
                                            <Button
                                                variant="outlined"
                                                color="primary"
                                                size="small"
                                                sx={{ ...actionButtonSx, justifySelf: 'start' }}
                                                disabled={isConnecting}
                                                onClick={handleDelegatedLogin}
                                            >
                                                {delegatedLogin!.label || t('db.delegatedLogin')}
                                            </Button>
                                            {renderParamGrid(selectedAuthParams)}
                                        </Box>
                                    ) : hasDelegated ? (
                                        /* Delegated only */
                                        <Button
                                            variant="contained" color="primary" size="small"
                                            sx={{ ...actionButtonSx, justifySelf: 'start' }}
                                            disabled={isConnecting}
                                            onClick={handleDelegatedLogin}
                                        >
                                            {delegatedLogin!.label || t('db.delegatedLogin')}
                                        </Button>
                                    ) : (
                                        /* Manual credentials only */
                                        renderParamGrid(selectedAuthParams)
                                    )}
                                    </Box>

                                    </Box>

                                {showConnectAction && (
                                    <Box sx={{
                                        display: 'flex',
                                        flexWrap: 'wrap',
                                        alignItems: 'center',
                                        justifyContent: 'space-between',
                                        gap: compact ? 1 : 1.5,
                                        width: '100%',
                                        mt: compact ? 0 : 1,
                                        ...orderSx(3),
                                    }}>
                                        <Portal container={actionContainer} disablePortal={!actionContainer}><Button
                                            variant="contained" color="primary" size="small"
                                            disabled={isConnecting}
                                            sx={actionContainer ? { minHeight: 28, fontSize: textVar.md } : actionButtonSx}
                                            onClick={() => connectAndListTables()}>
                                            {connectLabel}
                                        </Button></Portal>
                                        {!onStageConnection && paramDefs.length > 0 && (
                                            <FormControlLabel
                                                sx={{ m: 0, ml: 'auto', flexShrink: 0 }}
                                                control={(
                                                    <Checkbox
                                                        size="small"
                                                        sx={compact ? { p: 0.5 } : undefined}
                                                        checked={persistCredentials}
                                                        onChange={(event) => setPersistCredentials(event.target.checked)}
                                                    />
                                                )}
                                                label={(
                                                    <Typography variant="body2" sx={{ fontSize: bodyFontSize, ...(comfortableSpacing ? { color: 'text.secondary' } : {}) }}>
                                                        {t('db.rememberCredentials')}
                                                    </Typography>
                                                )}
                                            />
                                        )}
                                    </Box>
                                )}
                            </Box>
                        );
                    })()}
                    {!showSideGuide && setupDetailsContent && (
                        <Box sx={{ mt: comfortableSpacing ? 0 : compact ? 1.5 : 3 }}>
                        {comfortableSpacing ? <Box sx={{ mt: 1, pt: 2.5, borderTop: 1, borderColor: 'divider' }}>
                            <Typography variant="subtitle1" sx={{ fontSize: '0.9375rem', fontWeight: weight(600), lineHeight: 1.5, mb: 1 }}>
                                {t('db.setupDetails', { defaultValue: 'Setup details' })}
                            </Typography>
                            {setupGuideBody}
                        </Box> : <Accordion
                            disableGutters
                            elevation={0}
                            expanded={instructionsExpanded}
                            onChange={() => setInstructionsExpanded(value => !value)}
                            sx={(theme) => ({
                                backgroundColor: alpha(theme.palette.text.primary, 0.04),
                                borderRadius: 1,
                                overflow: 'hidden',
                                '&:before': { display: 'none' },
                                '& .MuiAccordionSummary-root': { minHeight: compact ? 30 : 48, px: compact ? 1 : 2 },
                                '& .MuiAccordionSummary-content': { my: compact ? 0.5 : 1.5 },
                                '& .MuiAccordionSummary-expandIconWrapper .MuiSvgIcon-root': { fontSize: compact ? 18 : 24 },
                                '& .MuiAccordionDetails-root': { px: compact ? 1 : 2, pt: 0.5, pb: compact ? 1 : 2 },
                                ...disclosureSx,
                            })}
                        >
                            <AccordionSummary expandIcon={<ExpandMoreIcon />}>
                                <Typography variant="body2" sx={{ fontSize: bodyFontSize }}>
                                    {t('db.setupDetails', { defaultValue: 'Setup details' })}
                                </Typography>
                            </AccordionSummary>
                            <AccordionDetails>
                                {setupGuideBody}
                            </AccordionDetails>
                        </Accordion>}
                        </Box>
                    )}
                </Box>
                {showSideGuide && (
                    <Box component="aside" aria-label={t('db.setupDetails', { defaultValue: 'Setup details' })} sx={{
                        minWidth: 0,
                        maxWidth: '100%',
                        overflow: 'hidden',
                        borderInlineStart: theme => ({ md: `1px solid ${alpha(theme.palette.text.primary, 0.08)}` }),
                        paddingInlineStart: { md: 3 },
                    }}>
                        {!askAgentButton && <Typography variant="subtitle1" sx={{ fontSize: titleFontSize, fontWeight: weight(600), lineHeight: 1.5, mb: 1.5 }}>
                            {t('db.setupDetails', { defaultValue: 'Setup details' })}
                        </Typography>}
                        {setupGuideBody}
                    </Box>
                )}
                </Box>
        </Box>
    );
}