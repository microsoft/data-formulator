// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import React, { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { chartThemeKey, resolvedChartTheme, useSavedThemes } from '../app/savedThemes';
import { chartCategoryColors } from '../app/categoryColors';

import {
    Box,
    Button,
    Divider,
    Icon,
    IconButton,
    Stack,
    Tooltip,
    Typography,
    ListItemIcon,
    ListItemText,
    MenuItem,
    Card,
    ListSubheader,
    Menu,
    CardContent,
    Slider,
    Dialog,
    DialogTitle,
    DialogContent,
    TextField,
    Popover,
    Popper,
    Paper,
    ClickAwayListener,
    Snackbar,
    Alert,
    Fade,
    Grow,
    CircularProgress,
    alpha,
} from '@mui/material';

import _ from 'lodash';

import { cardRadius, floatingPillSx, paper, weight } from '../app/tokens';
import { CHART_SIZE_STOPS, chartSizeStopIndex, chartStretchCeiling, defaultChartSizeStop, gridSizeCaps, iconVar, textVar } from '../app/layout';
import { useContainerSize, useLayout, useSettledValue } from '../app/LayoutProvider';

import ButtonGroup from '@mui/material/ButtonGroup';


import '../scss/VisualizationView.scss';
import '../scss/DataView.scss';
import { useDispatch, useSelector } from 'react-redux';
import { DataFormulatorState, dfActions, dfSelectors, explanationContent } from '../app/dfSlice';
import { FLINT_INPUT, Size, assembleVegaChart, chartCanvasBox, containScale, extractFieldsFromEncodingMap, getUrls, prepVisTable, fetchWithIdentity } from '../app/utils';
import { displayRowsCache } from '../app/displayRowsCache';
import { apiRequest } from '../app/apiClient';
import { buildDictTableFromWorkspace } from '../app/tableThunks';
import embed from 'vega-embed';
import { Chart, DictTable, EncodingItem, EncodingMap, FieldItem, FieldSemanticsInfo, FormArtifact, TextTurn, chartTitleFits } from '../components/ComponentType';
import { WorkflowProgress } from './WorkflowPanel';
import { ScheduleFormArtifactView, SessionsFormArtifactView, WorkflowTurnView } from './SetupFormArtifacts';
import { McpFormSummary } from '../components/McpProposal';
import { SignInFormCard } from '../components/SignInFormCard';
import { ConnectedSourceOverview } from '../components/ConnectedSourceOverview';
import { ConversationCanvas } from './ConversationCanvas';

import TerminalIcon from '@mui/icons-material/Terminal';
import QuestionAnswerIcon from '@mui/icons-material/QuestionAnswer';
import TuneIcon from '@mui/icons-material/Tune';
import IosShareIcon from '@mui/icons-material/IosShare';
const ShareDialog = React.lazy(() => import('../components/ShareDialog'));
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import CheckIcon from '@mui/icons-material/Check';
import ZoomInIcon from '@mui/icons-material/ZoomIn';
import ZoomOutIcon from '@mui/icons-material/ZoomOut';
import CasinoIcon from '@mui/icons-material/Casino';
import SaveAltIcon from '@mui/icons-material/SaveAlt';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import CloseIcon from '@mui/icons-material/Close';
import AddchartIcon from '@mui/icons-material/Addchart';
import * as d3dsv from 'd3-dsv';
import { AgentToyIcon, AnimatedAgentToyIcon } from './AgentToyIcon';

import { CHART_TEMPLATES, getChartTemplate } from '../components/ChartTemplates';

import Prism from 'prismjs'
import 'prismjs/components/prism-python' // Language
import 'prismjs/components/prism-sql' // Language
import 'prismjs/components/prism-markdown' // Language
import 'prismjs/components/prism-typescript' // Language
import 'prismjs/themes/prism.css'; //Example style, you can use another

import { useTranslation } from 'react-i18next';

import { ChatDialog } from './ChatDialog';
import { EncodingShelfCard } from './EncodingShelfCard';
import { ChartQuickConfig } from './ChartQuickConfig';
import { ChartThemePicker } from './ChartThemePicker';
import { CustomReactTable } from './ReactTable';
import { getConnectorIcon, InsightIcon } from '../icons';
import { FreeDataViewFC, TableSearchField } from './DataView';
import { formatCellValue } from './ViewUtils';


import { CodeExplanationCard, ConceptExplCards, extractConceptExplanations } from './ExplComponents';
import CodeIcon from '@mui/icons-material/Code';
import type { DataOperation } from '../dataOperations/models';
import { DataFrameTable } from './DataFrameTable';
import { WorkspaceFileCanvas } from './WorkspaceFileCanvas';
import { ArtifactDraftCanvas } from './ArtifactDraft';
import { ExternalTableReferenceCanvas } from './ExternalTableReferenceCanvas';
import { ExplanationCanvas } from './ExplanationCanvas';

export interface VisPanelProps { }

export interface VisPanelState {
    focusedIndex: number;
    focusUpdated: boolean;
    viewMode: "gallery" | "carousel";
}

interface OperationPreviewResponse {
    display_name: string;
    source_id?: string;
    table_description?: string;
    error?: string;
    columns?: string[];
    rows?: Record<string, unknown>[];
}

interface OperationPreviewTable extends OperationPreviewResponse {
    columns: string[];
    rows: Record<string, unknown>[];
}

export const normalizeOperationPreview = (preview: OperationPreviewResponse): OperationPreviewTable => ({
    ...preview,
    columns: Array.isArray(preview.columns) ? preview.columns : [],
    rows: Array.isArray(preview.rows) ? preview.rows : [],
});

// Wide tables scroll horizontally; past this the row count makes the DOM the
// bottleneck, so the remainder collapses into the trailing marker column.
const PREVIEW_MAX_COLUMNS = 40;

const DataOperationCanvas: FC<{ operation: DataOperation }> = ({ operation }) => {
    const { t } = useTranslation();
    const dispatch = useDispatch();
    const connectors = useSelector((state: DataFormulatorState) => state.serverConfig.CONNECTORS ?? []);
    const [previews, setPreviews] = useState<Record<string, OperationPreviewTable[]>>({});
    const [failedPlans, setFailedPlans] = useState<Set<string>>(new Set());
    const previewGroups = useMemo(() => {
        const seen = new Set<string>();
        return operation.plans.map(plan => ({
            plan,
            tables: plan.steps
                .map((step, stepIndex) => ({ step, stepIndex }))
                .filter(({ step }) => {
                    const key = step.displayName.trim().toLocaleLowerCase();
                    if (seen.has(key)) return false;
                    seen.add(key);
                    return true;
                }),
        })).filter(group => group.tables.length > 0);
    }, [operation.plans]);

    // Several proposals have to stay comparable on one screen, so each table
    // keeps a shorter scroll window as the count grows.
    const previewTableCount = previewGroups.reduce((count, group) => count + group.tables.length, 0);
    const previewMaxHeight = previewTableCount > 2 ? 240 : 340;
    const selectedTableKeys = useMemo(() => new Set(
        operation.plans
            .find(plan => plan.id === operation.selectedPlanId)
            ?.steps.map(step => step.displayName.trim().toLocaleLowerCase()) ?? [],
    ), [operation.plans, operation.selectedPlanId]);
    const connectorNames = useMemo(() => new Map(
        connectors.map(connector => [connector.source_id, connector.name]),
    ), [connectors]);

    useEffect(() => {
        let active = true;
        setPreviews({});
        setFailedPlans(new Set());
        const previewPlanIds = new Set(previewGroups.map(({ plan }) => plan.id));
        operation.plans.filter(plan => previewPlanIds.has(plan.id)).forEach(plan => {
            apiRequest<{ previews?: OperationPreviewResponse[] }>('/api/agent/data-operation-preview', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ operation_id: operation.id, plan_id: plan.id }),
            }).then(({ data }) => {
                if (active) setPreviews(current => ({
                    ...current,
                    [plan.id]: (data.previews ?? []).map(normalizeOperationPreview),
                }));
            }).catch(() => {
                if (active) setFailedPlans(current => new Set(current).add(plan.id));
            });
        });
        return () => { active = false; };
    }, [operation.id, operation.plans, previewGroups]);

    return (
        <Box id="vis-view-canvas" sx={{ width: '100%', height: '100%', overflowY: 'auto', bgcolor: 'background.default' }}>
            <Box sx={{ width: '100%', maxWidth: 1040, mx: 'auto', boxSizing: 'border-box', px: { xs: 1.5, sm: 2.5, md: 3 }, py: { xs: 1.5, md: 2.25 } }}>
                <Box sx={{ mb: 1.75 }}>
                    <Typography sx={{ fontSize: textVar.xl, fontWeight: weight(400) }}>
                        {operation.canvasTitle || t('dataLoading.operation.previewHeading', { defaultValue: 'Tables to load' })}
                    </Typography>
                </Box>
                {previewGroups.map(({ plan, tables }) => (
                    <Box key={plan.id}>
                        {tables.map(({ step, stepIndex }) => {
                            const preview = previews[plan.id]?.[stepIndex];
                            const failed = failedPlans.has(plan.id);
                            const selected = selectedTableKeys.has(step.displayName.trim().toLocaleLowerCase());
                            const connectorName = preview?.source_id
                                ? connectorNames.get(preview.source_id) || preview.source_id
                                : undefined;
                            return (
                                <Box key={`${plan.id}-${stepIndex}`} sx={{
                                    mb: 2.5,
                                    '&:not(:first-of-type)': {
                                        pt: 2.5,
                                        borderTop: '1px solid',
                                        borderColor: 'divider',
                                    },
                                }}>
                                    <Box sx={{
                                        display: 'flex', alignItems: 'flex-start', gap: 0.75,
                                        px: 0.25, mb: 0.5,
                                    }}>
                                        <Box sx={{ minWidth: 0, flex: 1 }}>
                                            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                                                <Typography title={preview?.display_name || step.displayName}
                                                    sx={{
                                                        fontSize: textVar.sm, fontWeight: weight(600),
                                                        color: selected ? 'primary.main' : 'text.primary', minWidth: 0,
                                                    }} noWrap>
                                                    {preview?.display_name || step.displayName}
                                                </Typography>
                                                <Typography sx={{
                                                    fontSize: textVar.xxs, fontWeight: weight(500), color: 'text.secondary',
                                                    border: '1px solid', borderColor: 'divider', borderRadius: 0.75,
                                                    px: 0.5, lineHeight: 1.6, flexShrink: 0,
                                                }}>
                                                    {t('preview.preview', { defaultValue: 'Preview' })}
                                                </Typography>
                                            </Box>
                                            {(connectorName || preview?.table_description) && (
                                                <Typography
                                                    title={preview?.table_description || preview?.source_id}
                                                    sx={{ mt: 0.25, fontSize: textVar.xxs, color: 'text.secondary' }}
                                                    noWrap
                                                >
                                                    {connectorName && <>
                                                        {t('dataLoading.loadPlan.fromSource', { defaultValue: 'From' })}{' '}
                                                        <Box component="span" sx={{ fontWeight: weight(600) }}>{connectorName}</Box>
                                                    </>}
                                                    {connectorName && preview?.table_description && ' · '}
                                                    {preview?.table_description}
                                                </Typography>
                                            )}
                                        </Box>
                                        {preview && !preview.error && (
                                            <Typography sx={{ fontSize: textVar.xxs, color: 'text.secondary', flexShrink: 0 }}>
                                                {t('dataLoading.operation.previewColumns', {
                                                    count: preview.columns.length,
                                                    defaultValue: `${preview.columns.length} columns`,
                                                })}
                                                {preview.rows.length > 0 && ` · ${t('dataLoading.operation.previewShowingRows', {
                                                    count: preview.rows.length,
                                                    defaultValue: `showing ${preview.rows.length} rows`,
                                                })}`}
                                            </Typography>
                                        )}
                                    </Box>
                                    <Box sx={{
                                        border: '1px solid',
                                        borderColor: selected ? 'primary.main' : 'divider',
                                        borderRadius: 1,
                                        bgcolor: 'background.paper',
                                        overflow: 'hidden',
                                        boxShadow: theme => selected
                                            ? `0 0 0 2px ${alpha(theme.palette.primary.main, 0.12)}`
                                            : 'none',
                                    }}>
                                        {failed || preview?.error ? (
                                            <Typography sx={{ px: 1.5, py: 1.25, fontSize: textVar.xs, color: 'error.main' }}>
                                                {t('dataLoading.operation.previewUnavailable', { defaultValue: 'Preview unavailable' })}
                                            </Typography>
                                        ) : preview ? (
                                            // Natural column widths: the pane scrolls both ways rather
                                            // than squeezing a wide table until every cell is elided.
                                            <Box sx={{ maxHeight: previewMaxHeight, overflow: 'auto' }}>
                                            <DataFrameTable
                                                columns={preview.columns}
                                                rows={preview.rows}
                                                maxColumns={PREVIEW_MAX_COLUMNS}
                                                maxCellLength={32}
                                                truncationIndicator="none"
                                                autoWidth
                                                showIndex
                                            />
                                            </Box>
                                        ) : (
                                            <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 1, height: 96 }}>
                                                <CircularProgress size={14} />
                                                <Typography sx={{ fontSize: textVar.xs, color: 'text.secondary' }}>
                                                    {t('dataLoading.loadPlan.previewing')}
                                                </Typography>
                                            </Box>
                                        )}
                                    </Box>
                                </Box>
                            );
                        })}
                    </Box>
                ))}
            </Box>
        </Box>
    );
};

const FormArtifactCanvas: FC<{ turn: TextTurn; form: FormArtifact }> = ({ turn, form }) => {
    const { t } = useTranslation();
    const setupCanvas = (content: React.ReactNode) => (
        <Box id="vis-view-canvas" sx={{ width: '100%', height: '100%', overflow: 'auto', bgcolor: 'background.default' }}>
            <Box sx={{ width: '100%', maxWidth: 624, mx: 'auto', px: { xs: 2, sm: 3, md: 4 }, pt: { xs: 2, md: 3 }, pb: { xs: 3, md: 4 }, boxSizing: 'border-box' }}>
                {content}
            </Box>
        </Box>
    );

    switch (form.kind) {
        case 'workflow':
            return <WorkflowTurnView key={turn.id} turn={turn} form={form} canvas />;
        case 'schedule':
            return setupCanvas(<ScheduleFormArtifactView key={turn.id} turn={turn} form={form} />);
        case 'sessions':
            return setupCanvas(<SessionsFormArtifactView key={turn.id} turn={turn} form={form} />);
        case 'mcp':
            return setupCanvas(<McpFormSummary key={turn.id} turn={turn} form={form} />);
        case 'signin':
            return setupCanvas(<SignInFormCard key={turn.id} turn={turn} form={form} />);
        case 'connector': {
            // A connection form from before connections were setup files (design-docs/82): what it connected, or a note.
            const { status, connectorId } = form.connector;
            if (status === 'connected' && connectorId) return (
                <Box id="vis-view-canvas" sx={{ width: '100%', height: '100%', overflow: 'hidden', bgcolor: 'background.default',
                    display: 'flex', flexDirection: 'column',
                    px: { xs: 2, sm: 3, md: 4 }, pt: { xs: 2, md: 3 }, pb: { xs: 3, md: 4 }, boxSizing: 'border-box' }}>
                    <ConnectedSourceOverview key={connectorId} connectorId={connectorId} />
                </Box>
            );
            return setupCanvas(<Typography sx={{ fontSize: textVar.sm, color: 'text.secondary' }}>{t('setupFile.legacyForm')}</Typography>);
        }
        case 'source': {
            // A connected source the agent showed: its catalog browser, at the table it pointed to.
            const { connectorId, name, tablePath } = form.source;
            return (
                <Box id="vis-view-canvas" sx={{ width: '100%', height: '100%', overflow: 'hidden', bgcolor: 'background.default',
                    display: 'flex', flexDirection: 'column',
                    px: { xs: 2, sm: 3, md: 4 }, pt: { xs: 2, md: 3 }, pb: { xs: 3, md: 4 }, boxSizing: 'border-box' }}>
                    <ConnectedSourceOverview key={`${turn.id}:${connectorId}`} connectorId={connectorId} connectorName={name}
                        initialTablePath={tablePath} />
                </Box>
            );
        }
    }
};

// Re-export shared utilities from ChartUtils (canonical location)
import { generateChartSkeleton, getDataTable, checkChartAvailability } from './ChartUtils';
export { generateChartSkeleton, getDataTable, checkChartAvailability };

export let renderTableChart = (
    chart: Chart, conceptShelfItems: FieldItem[], extTable: any[], 
    width: number = 120, height: number = 120,
    fieldSemantics?: Record<string, FieldSemanticsInfo>) => {

    let fields = Object.entries(chart.encodingMap).filter(([channel, encoding]) => {
        return encoding.fieldID != undefined;
    }).map(([channel, encoding]) => conceptShelfItems.find(f => f.id == encoding.fieldID) as FieldItem);

    if (fields.length == 0) {
        fields = conceptShelfItems.filter(f => Object.keys(extTable[0]).includes(f.name));
    }

    let rows = extTable.map(row => Object.fromEntries(fields.filter(f => Object.keys(row).includes(f.name)).map(f => [f.name, row[f.name]])))

    let colDefs = fields.map(field => {
        let name = field.name;
        const isNumeric = rows.some(row => typeof row[name] === 'number');
        return {
            id: name, label: fieldSemantics?.[name]?.displayName || name, minWidth: 30,
            align: (isNumeric ? 'right' : undefined) as 'right' | undefined, 
            format: (value: any) => formatCellValue(value), source: field.source
        }
    })

    return <Box sx={{ position: "relative", display: "flex", flexDirection: "column", margin: 'auto' }}>
        <CustomReactTable rows={rows} columnDefs={colDefs} rowsPerPageNum={10} maxCellWidth={180} compact />
    </Box>
}

export let CodeBox : FC<{code: string, language: string, fontSize?: number}> = function  CodeBox({ code, language, fontSize = 10 }) {
    useEffect(() => {
        Prism.highlightAll();
      }, [code]);

    return (
        <pre style={{fontSize: fontSize}}>
            <code className={`language-${language}`} >{code}</code>
        </pre>
    );
  }


export let checkChartAvailabilityOnPreparedData = (chart: Chart, conceptShelfItems: FieldItem[], visTableRows: any[]) => {
    let visFieldsFinalNames = Object.keys(chart.encodingMap)
            .filter(key => chart.encodingMap[key as keyof EncodingMap].fieldID != undefined)
            .map(key => [chart.encodingMap[key as keyof EncodingMap].fieldID, chart.encodingMap[key as keyof EncodingMap].aggregate])
            .map(([id, aggregate]) => {
                let field = conceptShelfItems.find(f => f.id == id);
                if (field) {
                    if (aggregate) {
                        return aggregate == "count" ? "_count" : `${field.name}_${aggregate}`;
                    } else {
                        return field.name;
                    }
                }
                return undefined;
            }).filter((f): f is string => f != undefined);
    return visFieldsFinalNames.length > 0 && visTableRows.length > 0 && visFieldsFinalNames.every(name => Object.keys(visTableRows[0]).includes(name));
}

export let SampleSizeEditor: FC<{
    initialSize: number;
    totalSize: number;
    onSampleSizeChange: (newSize: number) => void;
}> = function SampleSizeEditor({ initialSize, totalSize, onSampleSizeChange }) {

    const { t } = useTranslation();
    const [localSampleSize, setLocalSampleSize] = useState<number>(initialSize);
    const [anchorEl, setAnchorEl] = useState<null | HTMLElement>(null);
    const open = Boolean(anchorEl);

    useEffect(() => {
        setLocalSampleSize(initialSize);
    }, [initialSize])

    let maxSliderSize = Math.min(totalSize, 30000);

    const handleClick = (event: React.MouseEvent<HTMLElement>) => {
        setAnchorEl(event.currentTarget);
    };

    const handleClose = () => {
        setAnchorEl(null);
    };

    return <Box component="span" sx={{ display: 'flex', flexDirection: 'row', alignItems: 'center' }}>
        <Button 
            onClick={handleClick}
            sx={{ textTransform: 'none', fontSize: textVar.sm }}
        >
            {localSampleSize} / {totalSize}
        </Button>
        <Popover
            open={open}
            anchorEl={anchorEl}
            onClose={handleClose}
            anchorOrigin={{
                vertical: 'bottom',
                horizontal: 'left',
            }}
            transformOrigin={{
                vertical: 'top',
                horizontal: 'left',
            }}
        >
            <Box sx={{ p: 2, width: 310 }}>
                <Typography fontSize="small" gutterBottom>
                    {t('chart.adjustSampleSize', { sampleSize: localSampleSize, totalSize })}
                </Typography>
                <Box sx={{ display: 'flex', flexDirection: 'row', alignItems: 'center' }}>
                    <Typography variant="caption" color="text.secondary" sx={{ mr: 1 }}>100</Typography>
                    <Slider
                        size="small"
                        min={100}
                        max={maxSliderSize}
                        sx={{ mr: 1 }}
                        value={localSampleSize}
                        onChange={(_, value) => setLocalSampleSize(value as number)}
                        valueLabelDisplay="auto"
                        aria-label={t('chart.sampleSizeAria')}
                    />
                    <Typography variant="caption" color="text.secondary" sx={{ ml: 1 }}>{maxSliderSize}</Typography>
                    <Button sx={{ textTransform: 'none', ml: 2, fontSize: textVar.sm }} onClick={() => {
                        onSampleSizeChange(localSampleSize);
                        setAnchorEl(null);
                    }}>
                        {t('chart.resample')}
                    </Button>
                </Box>
            </Box>
        </Popover>
    </Box>
}

/**
 * Recursively scale every width/height in a Vega-Lite spec by `factor`.
 * Used to apply the zoom resizer to style-variant specs, which bypass the
 * compiler's canvas sizing. Handles numeric sizes, `{step: N}` band sizes,
 * `config.view.continuousWidth/Height` (how continuous-scale charts encode
 * their plot size), and nested view-composition specs (spec / layer /
 * concat / facet).
 */
const scaleSpecSize = (node: any, factor: number): void => {
    if (!node || typeof node !== 'object') return;
    for (const dim of ['width', 'height'] as const) {
        const v = node[dim];
        if (typeof v === 'number') {
            node[dim] = Math.round(v * factor);
        } else if (v && typeof v === 'object' && typeof v.step === 'number') {
            node[dim] = { ...v, step: Math.round(v.step * factor) };
        }
    }
    // Continuous-scale charts (e.g. line/area with quantitative or temporal
    // axes) carry no top-level numeric width/height; their plot size lives in
    // config.view.continuousWidth / continuousHeight. Scale those too so the
    // zoom resizer affects continuous variant charts, not just discrete ones.
    const view = node.config?.view;
    if (view && typeof view === 'object') {
        for (const dim of ['continuousWidth', 'continuousHeight'] as const) {
            if (typeof view[dim] === 'number') {
                view[dim] = Math.round(view[dim] * factor);
            }
        }
    }
    for (const key of ['spec', 'layer', 'concat', 'hconcat', 'vconcat', 'facet'] as const) {
        const child = node[key];
        if (Array.isArray(child)) {
            child.forEach(c => scaleSpecSize(c, factor));
        } else if (child && typeof child === 'object') {
            scaleSpecSize(child, factor);
        }
    }
};

/**
 * Scale every font in a compiled spec by the same factor as its geometry.
 *
 * Without this a scaled chart has relatively *smaller* text: flint's
 * `computeLabelSizing` is shrink-to-fit (it caps label size at 10px however
 * much canvas there is), and titles/legends never appear in the compiled spec
 * at all — they fall through to Vega's defaults. So seed the defaults, then
 * scale everything, making the result a true uniform magnification.
 */
const VEGA_FONT_DEFAULTS = {
    axis: { labelFontSize: 10, titleFontSize: 11 },
    legend: { labelFontSize: 10, titleFontSize: 11 },
    title: { fontSize: 13, subtitleFontSize: 11 },
} as const;

const scaleSpecFonts = (spec: any, factor: number): void => {
    if (!spec || typeof spec !== 'object' || factor === 1) return;

    const config = (spec.config ??= {});
    for (const [section, defaults] of Object.entries(VEGA_FONT_DEFAULTS)) {
        const target = (config[section] ??= {});
        for (const [key, fallback] of Object.entries(defaults)) {
            if (typeof target[key] !== 'number') target[key] = fallback;
        }
    }

    const walk = (node: any): void => {
        if (Array.isArray(node)) { node.forEach(walk); return; }
        if (!node || typeof node !== 'object') return;
        for (const [key, value] of Object.entries(node)) {
            if (/fontSize$/i.test(key) && typeof value === 'number') {
                node[key] = Math.round(value * factor);
            } else {
                walk(value);
            }
        }
    };
    walk(spec);
};

/**
 * The CSS size Vega drew at: its inline style on a HiDPI canvas, else the
 * element's own width/height (a 1× canvas, or an SVG). Read from what Vega set,
 * not from layout, so `max-width: 100%` on the host can't clip it.
 */
const drawnCssSize = (drawn: HTMLElement): Size => {
    const px = (value: string | null | undefined) => {
        const n = value ? parseFloat(value) : NaN;
        return Number.isFinite(n) && n > 0 ? n : undefined;
    };
    const rect = drawn.getBoundingClientRect();
    return {
        width: px(drawn.style.width) ?? px(drawn.getAttribute('width')) ?? rect.width,
        height: px(drawn.style.height) ?? px(drawn.getAttribute('height')) ?? rect.height,
    };
};

/** Main chart uses vega-embed (interactive tooltips). Static toSVG() removes hover behavior. */
const VegaChartRenderer: FC<{
    chart: Chart;
    conceptShelfItems: FieldItem[];
    visTableRows: any[];
    tableMetadata: any;
    chartWidth: number;
    chartHeight: number;
    scaleFactor: number;
    /**
     * Shrink applied to the *rendered* canvas rather than the spec. Scaling the
     * spec down would re-run Vega's layout, which is free to rotate or drop
     * labels — not a zoom. Sizing the drawn canvas down is a true uniform
     * shrink, costs no recompile, and only ever downsamples so it stays crisp.
     */
    displayScale?: number;
    maxStretchFactor?: number;
    chartUnavailable: boolean;
    insightTitle?: string;
    insightSubtitle?: string;
    themePreview?: { active: true; themeId: string | undefined };
    fieldSemantics?: Record<string, FieldSemanticsInfo>;
    onSpecReady?: (spec: any | null) => void;
}> = React.memo(({ chart, conceptShelfItems, visTableRows, tableMetadata, chartWidth, chartHeight, scaleFactor, displayScale = 1, maxStretchFactor, chartUnavailable, insightTitle, insightSubtitle, themePreview, fieldSemantics, onSpecReady }) => {

    const dispatch = useDispatch();
    const elementId = `focused-chart-element-${chart.id}`;
    // Bumped when a render lands, so the display-scale effect can re-apply.
    const [renderTick, setRenderTick] = useState(0);
    // Vega's own CSS size for the current render — the baseline the shrink is
    // measured against. Captured in the embed callback, never re-derived.
    const naturalSizeRef = useRef<Size | null>(null);
    // The box Flint laid this render out for, magnified with the render.
    const boxRef = useRef<Size | undefined>(undefined);
    const [assemblyError, setAssemblyError] = useState<string>();
    // The saved theme the chart (or the preview) names: the chart is drawn again when it changes.
    useSavedThemes();
    const themeId = themePreview?.active ? themePreview.themeId : chart.themeId;
    const themeKey = chartThemeKey(themeId);
    // Category values take the colours the session's solve gave them (ChartRenderService solves over every chart).
    const sessionColors = useSelector(dfSelectors.getSessionCategoryColors);
    const categoryColors = useMemo(() => chartCategoryColors(sessionColors, chart.encodingMap, conceptShelfItems, visTableRows,
        fieldSemantics, resolvedChartTheme(themeId)), [sessionColors, chart.encodingMap, conceptShelfItems, visTableRows, fieldSemantics, themeId, themeKey]);
    const valueColorsKey = JSON.stringify(categoryColors.colors ?? null);
    const valueColors = useMemo(() => categoryColors.colors, [valueColorsKey]);

    useEffect(() => {
        setAssemblyError(undefined);

        if (chart.chartType === "Auto" || chart.chartType === "Table" || chartUnavailable) {
            onSpecReady?.(null);
            return;
        }

        if (visTableRows.length === 0) {
            return;
        }

        let spec: any;
        try {
            spec = assembleVegaChart(
                chart.chartType,
                chart.encodingMap,
                conceptShelfItems,
                visTableRows,
                tableMetadata,
                chartWidth,
                chartHeight,
                true,
                chart.config,
                // Deliberately 1: pre-scaling the compiler's *input* re-runs
                // flint's layout (band size scales with canvas, stretch caps
                // are derived from it) and the factors compound. Scale the
                // compiled output instead — see the uniform scale below.
                1,
                maxStretchFactor,
                undefined,
                fieldSemantics,
                insightTitle,
                insightSubtitle,
                themeId,
                valueColors,
            );
        } catch (error) {
            console.warn('VegaChartRenderer: chart assembly failed', error);
            setAssemblyError(error instanceof Error ? error.message : String(error));
            onSpecReady?.(null);
            return;
        }

        if (!spec || spec === "Table") {
            onSpecReady?.(null);
            return;
        }

        // Uniform magnification of the finished spec: geometry and type by the
        // same factor, so the chart grows without its text shrinking relative
        // to it. Vega then draws at the larger size, so the canvas is genuinely
        // higher-resolution rather than an upscaled image.
        if (scaleFactor !== 1) {
            scaleSpecSize(spec, scaleFactor);
            scaleSpecFonts(spec, scaleFactor);
        }
        const box = chartCanvasBox(spec);

        onSpecReady?.(spec);

        const el = document.getElementById(elementId);
        if (!el) return;

        let cancelled = false;
        const embedResult: { current?: Awaited<ReturnType<typeof embed>> } = {};

        // Each render draws into its own host. A superseded render (e.g. a quick run of theme previews)
        // may still attach its canvas after a newer one has started; its host is removed with it, so only
        // the latest render is ever on screen.
        el.innerHTML = '';
        const host = document.createElement('div');
        el.appendChild(host);
        embed(host, { ...spec }, { actions: false, renderer: 'canvas' })
            .then((result) => {
                if (cancelled) {
                    result.finalize();
                    host.remove();
                    return;
                }
                embedResult.current = result;
                // Record Vega's own CSS size before anything rescales it. It
                // must be read here: Vega writes the size *inline*, so clearing
                // that style later doesn't reveal a natural size, it removes the
                // sizing and leaves the backing-store size (devicePixelRatio
                // times too large on HiDPI).
                const drawn = el.querySelector('canvas, svg') as HTMLElement | null;
                naturalSizeRef.current = drawn ? drawnCssSize(drawn) : null;
                boxRef.current = box && {
                    width: box.width * scaleFactor,
                    height: box.height * scaleFactor,
                };
                setRenderTick(t => t + 1);
            })
            .catch((err) => {
                if (!cancelled) {
                    console.warn('VegaChartRenderer: embed failed', err);
                }
            });

        return () => {
            cancelled = true;
            embedResult.current?.finalize();
            embedResult.current = undefined;
            host.remove();
            el.innerHTML = '';
        };

    }, [chart.id, chart.chartType, chart.encodingMap, chart.config, chart.themeId, themeKey, conceptShelfItems, visTableRows, tableMetadata, chartWidth, chartHeight, scaleFactor, maxStretchFactor, chartUnavailable, insightTitle, insightSubtitle, themePreview?.active, themePreview?.themeId, fieldSemantics, onSpecReady, elementId, valueColors]);

    // Resize the drawn canvas instead of recompiling. Overriding Vega's inline
    // width (with `height: auto` from the wrapper) scales the chart uniformly
    // and only ever downsamples, so it stays crisp. Two shrinks compose: the
    // user's zoom, and Flint's contract that the host contains the drawing in
    // the box it was laid out for (title, keys and axes may run past it).
    useEffect(() => {
        const el = document.getElementById(elementId);
        const drawn = el?.querySelector('canvas, svg') as HTMLElement | null;
        const natural = naturalSizeRef.current;
        if (!drawn || !natural) return;
        const fit = containScale(natural, boxRef.current);
        drawn.style.width = `${Math.round(natural.width * displayScale * fit)}px`;
    }, [displayScale, renderTick, elementId]);

    if (chart.chartType === "Auto") {
        return <Box sx={{ position: "relative", display: "flex", flexDirection: "column", margin: 'auto', color: 'darkgray' }}>
            <InsightIcon fontSize="large"/>
        </Box>
    }

    if (chart.chartType === "Table") {
        // Display names and semantic types live in the table's semantics; older tables kept names in metadata.
        const semantics: Record<string, FieldSemanticsInfo> = { ...fieldSemantics };
        for (const [k, v] of Object.entries(tableMetadata || {})) {
            const legacyName = (v as any)?.displayName;
            if (legacyName && !semantics[k]?.displayName) semantics[k] = { ...semantics[k], displayName: legacyName };
        }
        return visTableRows.length > 0 ? renderTableChart(chart, conceptShelfItems, visTableRows, 120, 120, semantics) : <Box sx={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }} >
            <InsightIcon fontSize="large"/>
        </Box>;
    }

    const chartTemplate = getChartTemplate(chart.chartType);
    if (assemblyError) {
        return <Box role="alert" sx={{ height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 1, p: 2, textAlign: 'center' }}>
            {generateChartSkeleton(chartTemplate?.icon, 48, 48)}
            <Typography sx={{ fontSize: textVar.sm, color: 'text.secondary', maxWidth: 480, overflowWrap: 'anywhere' }}>
                This chart can't be rendered: {assemblyError}
            </Typography>
        </Box>;
    }
    if (!checkChartAvailabilityOnPreparedData(chart, conceptShelfItems, visTableRows)) {
        return <Box sx={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }} >
            {generateChartSkeleton(chartTemplate?.icon, 48, 48)}
        </Box>
    }

    return (
        <Box sx={{ mx: 2, display: 'flex', flexDirection: 'column', alignItems: 'center', maxWidth: '100%', overflow: 'visible' }}>
            <Box
                id={elementId}
                sx={{
                    maxWidth: '100%',
                    overflow: 'hidden',
                    // Each render's host div (see the embed effect) gets the
                    // `.vega-embed` class and holds the <canvas>/<svg> as a direct
                    // child. Vega writes explicit inline width/height (in CSS px) on
                    // that canvas/svg, so we override them with !important to let
                    // the chart shrink to the panel width while keeping its aspect
                    // ratio (height: auto).
                    '& > div > canvas, & > div > svg': {
                        maxWidth: '100%',
                        height: 'auto !important',
                    },
                }}
            />
        </Box>
    );
});


export const ChartEditorFC: FC<{}> = function ChartEditorFC({}) {

    const { t } = useTranslation();
    const config = useSelector((state: DataFormulatorState) => state.config);
    const serverConfig = useSelector((state: DataFormulatorState) => state.serverConfig);
    const componentRef = useRef<HTMLHeadingElement>(null);

    // Add ref for the container box that holds all exploration components


    let tables = useSelector(dfSelectors.getAllTables);
    
    let charts = useSelector(dfSelectors.getAllCharts);
    // Resolve via the canvas target so a focused text turn keeps the chart
    // detail on its source chart (design-docs/41).
    let focusedId = useSelector(dfSelectors.selectCanvasTarget);
    let focusedChartId = focusedId?.type === 'chart' ? focusedId.chartId : undefined;
    let chartSynthesisInProgress = useSelector((state: DataFormulatorState) => state.chartSynthesisInProgress) || [];

    // Track the assembled Vega-Lite spec from the renderer so we can open it in the Vega Editor
    const [renderedSpec, setRenderedSpec] = useState<any | null>(null);
    const handleSpecReady = useCallback((spec: any | null) => { setRenderedSpec(spec); }, []);

    // The Flint input behind the chart: its data, chart spec, semantic types and theme.
    const [flintCopied, setFlintCopied] = useState(false);
    const handleCopyFlintSpec = useCallback(() => {
        const input = renderedSpec?.[FLINT_INPUT];
        if (!input) return;
        void navigator.clipboard?.writeText(JSON.stringify(input, null, 2)).then(() => {
            setFlintCopied(true);
            setTimeout(() => setFlintCopied(false), 1500);
        });
    }, [renderedSpec]);

    const handleOpenInVegaEditor = useCallback(() => {
        if (!renderedSpec) return;
        const editorUrl = 'https://vega.github.io/editor/';
        const editor = window.open(editorUrl);
        if (!editor) return;
        const wait = 10_000;
        const step = 250;
        const { origin } = new URL(editorUrl);
        let count = Math.floor(wait / step);
        function listen(evt: MessageEvent) {
            if (evt.source === editor) {
                count = 0;
                window.removeEventListener('message', listen, false);
            }
        }
        window.addEventListener('message', listen, false);
        function send() {
            if (count <= 0) return;
            editor!.postMessage({ spec: JSON.stringify(renderedSpec, null, 2), mode: 'vega-lite' }, origin);
            setTimeout(send, step);
            count -= 1;
        }
        setTimeout(send, step);
    }, [renderedSpec]);

    let focusedChart = charts.find(c => c.id == focusedChartId) as Chart;
    let trigger = focusedChart.source == "trigger" ? tables.find(t => t.derive?.trigger?.chart?.id == focusedChartId)?.derive?.trigger : undefined;

    // On a short viewport `min(75vh, 800px)` reserves more than the canvas has,
    // pushing the data table off-screen entirely. Fall back to the minimum
    // legible chart height there. design-docs/45 §7.2.
    const { widthClass, heightClass, height: viewportHeight, tokens } = useLayout();
    const chartMinHeight = heightClass === 'short'
        ? `${tokens.canvas.minChartHeight}px`
        : 'min(75vh, 800px)';

    // The canvas pane grows with the screen; its contents were capped at fixed
    // sizes, so a 2560px canvas showed the same ~950px of content as 1366px.
    // Measured on the pane itself (width imposed by the split, `overflow:
    // hidden`) rather than on a content box: sizing the content from something
    // the content can widen is a feedback loop, and it shows up as size flicker
    // while resizing.
    const { width: canvasContentWidth } = useContainerSize(componentRef);
    const gridCaps = gridSizeCaps(canvasContentWidth, viewportHeight);

    // Charts get two independent things: permission to stretch when the *data*
    // wants it (the ceiling), and a uniform magnification for legibility (the
    // scale, below). Neither forces a simple chart to grow.
    //
    // Settled, not live: this feeds the compile, so a drag would otherwise
    // recompile the chart every frame — and a width resting near a step
    // boundary would flip between two ceilings. The chart resizes once, when
    // the drag stops.
    //
    // The user's stretch setting is the upper bound: a narrow panel can lower
    // the stretch, a wide one never raises it past what the user chose. The
    // factor comes from the width only; the box height follows it.
    const settledCanvasWidth = useSettledValue(canvasContentWidth);
    const chartStretch = Math.min(
        config.maxStretchFactor ?? 1.5,
        chartStretchCeiling(settledCanvasWidth, config.defaultChartWidth),
    );

    const dispatch = useDispatch();

    const conceptShelfItems = useSelector((state: DataFormulatorState) => state.conceptShelfItems);
    const tableSemantics = useSelector((state: DataFormulatorState) => state.tableSemantics);

    const [codeDialogOpen, setCodeDialogOpen] = useState<boolean>(false);
    const [localScaleFactor, setLocalScaleFactor] = useState<number>(1);
    const [themePreview, setThemePreview] = useState<{ active: true; themeId: string | undefined } | undefined>();
    // A preview never outlives a change of chart or of its chosen theme.
    useEffect(() => { setThemePreview(undefined); }, [focusedChart?.id, focusedChart?.themeId]);
    const handleThemePreview = useCallback((themeId: string | undefined) => {
        setThemePreview({ active: true, themeId });
    }, []);
    const handleThemePreviewEnd = useCallback(() => {
        setThemePreview(undefined);
    }, []);
    // Chart size is the user's choice, not a consequence of screen size — the
    // screen already has its say through the stretch ceiling. Magnifying needs
    // a real re-render; shrinking is a pure canvas resize, so every sub-1 stop
    // reuses the same render.
    const chartRenderScale = Math.max(1, localScaleFactor);
    const chartDisplayScale = Math.min(1, localScaleFactor);
    const [chatDialogOpen, setChatDialogOpen] = useState<boolean>(false);
    // Floating encoding-shelf popover. The button lives in the stable outer
    // panel (not inside the chart's <Fade>), so it never remounts or shifts
    // when the chart re-renders. We anchor the popover to that button via a ref.
    const [encodingOpen, setEncodingOpen] = useState<boolean>(false);
    const [shareOpen, setShareOpen] = useState(false);
    const editButtonRef = useRef<HTMLButtonElement | null>(null);

    // State for the compact action dock that sits below the chart-mode data
    // table (mirrors the table-focus dock; replaces the grid's inline footer).
    const [chartTableGridReport, setChartTableGridReport] = useState<{ loadedCount: number; rowCount: number; virtual: boolean; canRandomize: boolean; isRandom: boolean } | null>(null);
    const [chartRandomizeToken, setChartRandomizeToken] = useState(0);
    const [chartResetOrderToken, setChartResetOrderToken] = useState(0);

    // Reset local UI state when focused chart changes
    useEffect(() => {
        setCodeDialogOpen(false);
        // Restore the persisted zoom for the newly focused chart (stored on
        // the Chart object so it survives switching charts and session
        // save/load). Falls back to 1 for charts that have never been zoomed.
        setLocalScaleFactor(focusedChart?.scaleFactor ?? defaultChartSizeStop(widthClass));
        setThemePreview(undefined);
        setChatDialogOpen(false);
        setEncodingOpen(false);
    }, [focusedChartId]);

    // Until the chart carries a size of its own, it follows the screen. A user
    // choice is persisted onto the chart, so this stops applying the moment
    // they touch the resizer.
    useEffect(() => {
        if (focusedChart?.scaleFactor !== undefined) return;
        setLocalScaleFactor(defaultChartSizeStop(widthClass));
    }, [widthClass, focusedChart?.scaleFactor]);



    let table = getDataTable(focusedChart, tables, charts, conceptShelfItems);

    let visFieldIds = Object.keys(focusedChart.encodingMap).filter(key => focusedChart.encodingMap[key as keyof EncodingMap].fieldID != undefined).map(key => focusedChart.encodingMap[key as keyof EncodingMap].fieldID);
    let visFields = conceptShelfItems.filter(f => visFieldIds.includes(f.id));
    let dataFieldsAllAvailable = visFields.every(f => table.names.includes(f.name));
    const visDataFieldNames = [...new Set([...visFields.map(f => f.name),
        ...extractFieldsFromEncodingMap(focusedChart.encodingMap, conceptShelfItems).groupByFields])].filter(name => table.names.includes(name));

    // Create a stable identifier for data requirements (fields + aggregations)
    const dataRequirements = useMemo(() => {
        let { aggregateFields, groupByFields } = extractFieldsFromEncodingMap(focusedChart.encodingMap, conceptShelfItems);
        let sortedFields = [...aggregateFields.map(f => `${f[0]}_${f[1]}`), ...groupByFields].sort();

        return JSON.stringify({
            tableId: table.id,
            sortedFields
        });
    }, [focusedChart.encodingMap, conceptShelfItems, table.id]);

    let setSystemMessage = (content: string, severity: "error" | "warning" | "info" | "success") => {
        dispatch(dfActions.addMessages({
            "timestamp": Date.now(),
            "component": t('chart.chartBuilder'),
            "type": severity,
            "value": content
        }));
    }

    let createVisTableRowsLocal = (rows: any[]) => {
        if (visFields.length == 0) {
            return rows;
        }
        
        let filteredRows = rows.map(row => Object.fromEntries(visDataFieldNames.map(name => [name, row[name]])));
        let visTable = prepVisTable(filteredRows, conceptShelfItems, focusedChart.encodingMap);

        if (visTable.length > serverConfig.MAX_DISPLAY_ROWS) {
            let rowSample = _.sampleSize(visTable, serverConfig.MAX_DISPLAY_ROWS);
            visTable = rowSample;
        }

        visTable = structuredClone(visTable);

        return visTable;
    }

    const [visTableRows, setVisTableRows] = useState<any[]>(() => createVisTableRowsLocal(table.rows));

    const [visTableTotalRowCount, setVisTableTotalRowCount] = useState<number>(table.virtual?.rowCount || table.rows.length);

    let { aggregateFields, groupByFields } = extractFieldsFromEncodingMap(focusedChart.encodingMap, conceptShelfItems);
    let sortedVisDataFields = [...aggregateFields.map(f => `${f[0]}_${f[1]}`), ...groupByFields].sort();

    // Track which chart+table+requiredFields the current data belongs to (prevents showing stale data during transitions)
    const computeVersionId = () => {
        const contentSuffix = table.contentHash ? `-${table.contentHash.slice(0, 8)}` : `-${table.rows.length}`;
        return `${table.id}-${sortedVisDataFields.join("_")}${contentSuffix}`;
    };
    const [dataVersion, setDataVersion] = useState<string>(computeVersionId());
    const currentRequestRef = useRef<string>('');
    
    // Check if current data is stale (belongs to different table/fields — ignoring contentHash for stale check 
    // since we want to show the previous render while new data is loading)
    const baseVersionId = `${table.id}-${sortedVisDataFields.join("_")}`;
    const isDataStale = !dataVersion.startsWith(baseVersionId);

    // Use empty data if stale to avoid showing incorrect data during transitions
    const activeVisTableRows = isDataStale ? [] : visTableRows;
    const activeVisTableTotalRowCount = isDataStale ? 0 : visTableTotalRowCount;

    async function fetchDisplayRows(sampleSize?: number) {
        if (sampleSize == undefined) {
            sampleSize = 1000;
        }
        // If all rows are already in browser memory, sample locally (no server call needed).
        // This covers non-virtual tables and virtual tables whose rows have been fully loaded.
        const allRowsInMemory = !table.virtual || table.rows.length >= (table.virtual.rowCount || 0);
        if (!allRowsInMemory) {
            // Generate unique request ID to track this specific request
            const requestId = `${focusedChart.id}-${table.id}-${Date.now()}`;
            currentRequestRef.current = requestId;
            
            let { aggregateFields, groupByFields } = extractFieldsFromEncodingMap(focusedChart.encodingMap, conceptShelfItems);
            apiRequest<any>(getUrls().SAMPLE_TABLE, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    table: table.id,
                    size: sampleSize,
                    method: 'random',
                    select_fields: groupByFields.filter(name => table.names.includes(name)),
                    aggregate_fields_and_functions: aggregateFields,
                }),
            })
            .then(({ data }) => {
                // Only update if this is still the current request (not stale)
                if (currentRequestRef.current === requestId) {
                    const versionId = computeVersionId();
                    setVisTableRows(data.rows);
                    setVisTableTotalRowCount(data.total_row_count);
                    setDataVersion(versionId);
                    displayRowsCache.set(versionId, { rows: data.rows, totalCount: data.total_row_count });
                    dispatch(dfActions.bumpDisplayRowsTick());
                }
                // Else: this response is stale, ignore it
            })
            .catch(error => {
                if (currentRequestRef.current === requestId) {
                    setSystemMessage('Failed to sample table data', 'error');
                }
            });
        } else {
            // All rows available locally — use in-memory data
            // When sample size covers all rows, preserve original order
            // (_.sampleSize shuffles, which destroys data-driven sort order)
            const preparedRows = prepVisTable(table.rows, conceptShelfItems, focusedChart.encodingMap);
            const rowsToUse = sampleSize >= preparedRows.length
                ? preparedRows
                : _.sampleSize(preparedRows, sampleSize);
            const clonedRows = structuredClone(rowsToUse);
            const versionId = computeVersionId();
            setVisTableRows(clonedRows);
            setVisTableTotalRowCount(preparedRows.length);
            setDataVersion(versionId);
            // Cache for instant reuse on chart revisit
            displayRowsCache.set(versionId, { rows: clonedRows, totalCount: preparedRows.length });
            dispatch(dfActions.bumpDisplayRowsTick());
        }
    }

    useEffect(() => {
        const allRowsInMemory = !table.virtual || table.rows.length >= (table.virtual.rowCount || 0);
        if (!allRowsInMemory && visFields.length > 0 && dataFieldsAllAvailable) {
            fetchDisplayRows();
        }
    }, [])

    useEffect(() => {
        // Include contentHash in versionId so the cache invalidates when streaming/refreshed data changes
        const contentSuffix = table.contentHash ? `-${table.contentHash.slice(0, 8)}` : `-${table.rows.length}`;
        const versionId = `${table.id}-${sortedVisDataFields.join("_")}${contentSuffix}`;

        if (visFields.length > 0 && dataFieldsAllAvailable) {
            // Check cache first — avoid server round-trip on chart revisit
            const cached = displayRowsCache.get(versionId);
            if (cached) {
                setVisTableRows(cached.rows);
                setVisTableTotalRowCount(cached.totalCount);
                setDataVersion(versionId);
            } else {
                fetchDisplayRows();
            }
        } else {
            // If no fields, just use the table rows directly
            setVisTableRows(table.rows);
            setVisTableTotalRowCount(table.virtual?.rowCount || table.rows.length);
            setDataVersion(versionId);
        }
    }, [dataRequirements, table.rows])
    


    let encodingShelfEmpty = useMemo(() => {
        return Object.keys(focusedChart.encodingMap).every(key => 
            focusedChart.encodingMap[key as keyof EncodingMap].fieldID == undefined && focusedChart.encodingMap[key as keyof EncodingMap].aggregate == undefined);
    }, [focusedChart.encodingMap]);

    // Calculate chart availability in the parent
    const chartUnavailable = useMemo(() => {
        if (focusedChart.chartType === "Auto" || focusedChart.chartType === "Table") {
            return false;
        }
        
        // Check if fields exist in table and table has rows
        return !(dataFieldsAllAvailable && table.rows.length > 0);
    }, [focusedChart.chartType, dataFieldsAllAvailable, table.rows.length]);

    let triggerTable = tables.find(t => t.derive?.trigger?.chart?.id == focusedChart?.id);

    // Chart title: surfaced as the rendered chart heading. The title is kept
    // only while its key matches the chart's analytical encoding (chart type,
    // channels, fields, and aggregations), so it stays through cosmetic edits
    // but is dropped once the chart's meaning changes.
    const titleFresh = chartTitleFits(focusedChart);
    
    const actionBtnSx = {
        padding: '4px',
        borderRadius: 1.5,
        color: 'text.secondary',
        transition: 'all 0.15s ease',
        '&:hover': {
            backgroundColor: 'rgba(25, 118, 210, 0.08)',
            color: 'primary.main',
        },
        '&.Mui-disabled': {
            color: 'action.disabled',
        },
    };

    let transformCode = "";
    if (table.derive?.code) {
        transformCode = `${table.derive.code}`
    }

    // Check if concepts are available
    const hasDerived = !!(triggerTable?.derive || table.derive);

    let vegaEditorButton = (
        <Tooltip key="vega-editor-tooltip" title={t('chart.openInVegaEditor')}>
            <span>
                <IconButton key="vega-editor-btn" size="small" sx={actionBtnSx}
                    aria-label={t('chart.openInVegaEditor')}
                    disabled={!renderedSpec || focusedChart.chartType === "Table" || focusedChart.chartType === "Auto"}
                    onClick={handleOpenInVegaEditor}>
                    <OpenInNewIcon sx={{ fontSize: iconVar.lg }} />
                </IconButton>
            </span>
        </Tooltip>
    );

    let chartMessage = "";
    if (focusedChart.chartType == "Table") {
        chartMessage = t('chart.msgTable');
    } else if (focusedChart.chartType == "Auto") {
        chartMessage = t('chart.msgAuto');
    } else if (encodingShelfEmpty) {
        chartMessage = t('chart.msgEncodingEmpty');
    } else if (chartUnavailable) {
        chartMessage = t('chart.msgUnavailable');
    } else if (chartSynthesisInProgress.includes(focusedChart.id)) {
        chartMessage = t('chart.msgSynthesizing');
    }
    let chartActionItems = isDataStale ? [] : (
        <Box sx={{display: "flex", flexDirection: "column", flex: 1, my: 1}}>
            {(table.virtual ? activeVisTableTotalRowCount > serverConfig.MAX_DISPLAY_ROWS : table.rows.length > serverConfig.MAX_DISPLAY_ROWS) && !(chartUnavailable || encodingShelfEmpty) ? (
                <Box sx={{ display: 'flex', flexDirection: "row", margin: "auto", justifyContent: 'center', alignItems: 'center'}}>
                    <Typography component="span" fontSize="small" color="text.secondary" sx={{textAlign:'center'}}>
                        {t('chart.visualizing')}
                    </Typography>
                    <SampleSizeEditor 
                        initialSize={activeVisTableRows.length}
                        totalSize={activeVisTableTotalRowCount}
                        onSampleSizeChange={(newSize) => {
                            fetchDisplayRows(newSize);
                        }}
                    />
                    <Typography component="span" fontSize="small" color="text.secondary" sx={{textAlign:'center'}}>
                        {t('chart.sampleRows')}
                    </Typography>
                    <Tooltip title={t('chart.sampleAgain')}>
                        <IconButton size="small" color="primary" onClick={() => {
                            fetchDisplayRows(activeVisTableRows.length);
                        }}>
                            <CasinoIcon sx={{ fontSize: iconVar.sm, 
                                transition: 'transform 0.5s ease-in-out', '&:hover': { transform: 'rotate(180deg)' } }}/>
                        </IconButton>
                    </Tooltip>
                </Box>
            ) : ""}
            {chartMessage && <Typography component="span" fontSize="small" color="text.secondary" sx={{textAlign:'center'}}>
                {chartMessage}
            </Typography>}
        </Box>
    )
    
    let focusedComponent = [];

    let focusedElement = <Fade key={`fade-${focusedChart.id}-${dataVersion}-${focusedChart.chartType}-${JSON.stringify(focusedChart.encodingMap)}`}
                            in={!isDataStale} timeout={600}>
                            <Box sx={{display: "flex", flexDirection: "column", flexShrink: 0, justifyContent: 'center', justifyItems: 'center', maxWidth: '100%', minHeight: 320, mt: 'max(120px, 4vh)', mb: 'max(120px, 4vh)'}} className="chart-box">
                                {/*
                                  Chart container chrome
                                  ──────────────────────
                                  - pt: 40  → reserves a strip at the top so the absolutely
                                    positioned zoom-slider overlay (chartResizer, ~32px tall
                                    anchored top-left) never covers chart content. Without this,
                                    full-width charts like KPI grids run right up under the slider.
                                  - pr: 28  → reserves a strip on the right for the floating
                                    "edit chart" button overlay (see the focused-box in `content`).
                                  - minHeight (on .chart-box) → reserves vertical room even when a
                                    chart's intrinsic height is very small (two bars, one row of
                                    cards); the chart and its quick controls stay together and are
                                    centred in it, so the space doesn't pool under a short chart.
                                  These are view-level concerns and intentionally NOT solved per
                                  chart template.
                                */}
                                <Box sx={{maxWidth: '100%', overflow: 'hidden', pt: '40px', pr: '28px'}}>
                                    <VegaChartRenderer
                                        key={focusedChart.id}
                                        chart={focusedChart}
                                        conceptShelfItems={conceptShelfItems}
                                        visTableRows={activeVisTableRows}
                                        tableMetadata={table.metadata}
                                        chartWidth={config.defaultChartWidth}
                                        chartHeight={config.defaultChartHeight}
                                        scaleFactor={chartRenderScale}
                                        displayScale={chartDisplayScale}
                                        maxStretchFactor={chartStretch}
                                        chartUnavailable={chartUnavailable}
                                        insightTitle={titleFresh ? focusedChart.title : undefined}
                                        insightSubtitle={titleFresh ? focusedChart.subtitle : undefined}
                                        themePreview={themePreview}
                                        fieldSemantics={tableSemantics.find(info => info.tableId === table.id)?.fields}
                                        onSpecReady={handleSpecReady}
                                    />
                                </Box>
                                {/* Quick chart-config controls (toggles/sliders/selects) for
                                    fast in-place tweaks without opening the full encoding
                                    popover. Kept INSIDE the chart-box so it reads as part of
                                    the same chart component rather than drifting down toward
                                    the data panel below. The bar also hosts the built-in
                                    delete-chart action, so it always renders even when there
                                    are no property controls (e.g. Table/Auto charts or while
                                    synthesis is running — in which case property controls are
                                    suppressed but delete stays reachable). */}
                                <ChartQuickConfig
                                    chartId={focusedChart.id}
                                    tableMetadata={table.metadata}
                                    options={(!chartUnavailable && !chartSynthesisInProgress.includes(focusedChart.id) && focusedChart.chartType !== "Table" && focusedChart.chartType !== "Auto") ? renderedSpec?._options : undefined}
                                    deleteDisabled={trigger != undefined}
                                />
                                {chartActionItems}
                            </Box>
                        </Fade>;

    focusedComponent = [
        <Box key="chart-focused-element" className="chart-focused-box"  sx={{ minHeight: chartMinHeight, width: "100%", display: "flex", flexDirection: "column", flexShrink: 0}}>
            {/* Style-variant switcher now lives in the floating top toolbar
                (see vis-view-canvas return) so it stays pinned alongside the
                zoom resizer instead of scrolling with the chart content. */}
            <Box sx={{ my: 'auto' }}>
                {focusedElement}
            </Box>
        </Box>,
        <React.Fragment key="bottom-panels">
            {(() => {
                return <Box sx={{ px: 2 }}>
                    {(() => {
                        const ROW_HEIGHT = 25;
                        const HEADER_HEIGHT = 32;
                        const MIN_TABLE_HEIGHT = 60;
                        const MAX_TABLE_HEIGHT = gridCaps.maxHeight;
                        const MIN_TABLE_WIDTH = 300;
                        const MAX_TABLE_WIDTH = gridCaps.maxWidth;
                        const rowCount = table.virtual?.rowCount || table.rows?.length || 0;
                        // Footer is hidden in chart mode (hideFooter), so don't reserve its height.
                        const contentHeight = HEADER_HEIGHT + rowCount * ROW_HEIGHT + 12;
                        const adaptiveHeight = Math.max(MIN_TABLE_HEIGHT, Math.min(MAX_TABLE_HEIGHT, contentHeight));

                        // Estimate total width from columns (generous: account for type icons, sort arrows, padding)
                        const ROW_ID_COL_WIDTH = 56;
                        const sampleSize = Math.min(29, table.rows.length);
                        const step = table.rows.length > sampleSize ? table.rows.length / sampleSize : 1;
                        const sampledRows = Array.from({ length: sampleSize }, (_, i) => table.rows[Math.floor(i * step)]);
                        const totalColWidth = table.names.reduce((sum, name) => {
                            const values = sampledRows.map(row => String(row[name] || ''));
                            const avgLen = values.length > 0
                                ? values.reduce((s, v) => s + v.length, 0) / values.length
                                : 0;
                            const nameSegs = name.split(/[\s-]+/);
                            const maxNameSegLen = nameSegs.reduce((m, seg) => Math.max(m, seg.length), 0);
                            const contentLen = Math.max(maxNameSegLen, avgLen);
                            return sum + Math.max(80, Math.min(280, contentLen * 10)) + 60;
                        }, ROW_ID_COL_WIDTH);
                        const SCROLLBAR_WIDTH = 17;
                        // +34px gutter so the maximize button can sit just outside the table on the right.
                        const adaptiveWidth = Math.max(MIN_TABLE_WIDTH, Math.min(MAX_TABLE_WIDTH, totalColWidth + SCROLLBAR_WIDTH + 16)) + 34;

                        return (
                            <Box sx={{ margin: '8px auto 0 auto', padding: 0, height: adaptiveHeight, width: '100%', minWidth: '80%', maxWidth: adaptiveWidth, overflow: 'hidden' }}>
                                <FreeDataViewFC
                                    maximizable
                                    hideFooter
                                    randomizeToken={chartRandomizeToken}
                                    resetOrderToken={chartResetOrderToken}
                                    onStateReport={setChartTableGridReport}
                                />
                            </Box>
                        );
                    })()}
                    <TableActionDock
                        compact
                        tableId={table.id}
                        tableName={table.displayId || table.id || 'table'}
                        rows={table.rows || []}
                        virtual={!!table.virtual}
                        gridReport={chartTableGridReport}
                        onRandomize={() => setChartRandomizeToken(x => x + 1)}
                        onResetOrder={() => setChartResetOrderToken(x => x + 1)}
                    />
                </Box>;
            })()}
        </React.Fragment>,
        <Box key="bottom-spacer" sx={{ flexShrink: 0, height: 16 }} />,
        hasDerived ? <ChatDialog key="chat-dialog-overlay" open={chatDialogOpen}
            handleCloseDialog={() => setChatDialogOpen(false)}
            code={transformCode}
            dialog={triggerTable?.derive?.dialog || table.derive?.dialog as any[]} /> : null,
        // Code inspector: derivation code + formula/concept metadata, opened from
        // the floating top-right cluster. A clickaway/close dialog (not a bottom
        // tab) so the bottom panel stays a pure data table.
        hasDerived ? (
            <TableTransformationDialog key="code-dialog-overlay" table={table}
                open={codeDialogOpen} onClose={() => setCodeDialogOpen(false)} />
        ) : null,
    ]
    
    let content = [
        <Box key='focused-box' className="vega-focused vis-scroll" sx={{ display: "flex", overflowY: 'auto', overflowX: 'hidden', flexDirection: 'column', position: 'relative', flex: 1 }}>
            {focusedComponent}
        </Box>,
        /* Encoding shelf popover, anchored to the floating "edit chart" button.
           Rendered as a non-modal Popper (not a Modal-based Popover) so it does
           NOT mount a full-viewport backdrop/focus-trap. That backdrop used to
           swallow pointer events outside the panel, which broke dragging fields
           from the data table into the encoding channels while the shelf is
           open. A ClickAwayListener keeps the "click outside closes it"
           behavior. It listens on `onMouseUp` (mirroring EncodingBox): MUI
           menus/selects portal to document.body but remain REACT descendants of
           this listener, so their events bubble through the React tree on
           mouseUp (before the menu closes on click) and are correctly treated as
           "inside" — picking a chart type therefore does not collapse the shelf.
           A native HTML5 drag from the table fires no mouseUp, so dragging a
           field in does not close the shelf either. */
        <Popper
            key='encoding-popover'
            open={encodingOpen && Boolean(editButtonRef.current)}
            anchorEl={editButtonRef.current}
            placement='bottom-end'
            style={{ zIndex: 1300 }}
        >
            <ClickAwayListener
                mouseEvent="onMouseUp"
                touchEvent="onTouchStart"
                onClickAway={() => setEncodingOpen(false)}
            >
                <Paper
                    elevation={8}
                    sx={{ width: 280, maxHeight: '78vh', overflowY: 'auto', mt: 0.5, py: 0.5, borderRadius: 2.5, overflowX: 'visible' }}
                >
                    <EncodingShelfCard chartId={focusedChart.id} />
                    {/* Footer: low-emphasis link to inspect the assembled
                        Vega-Lite spec in the external Vega editor. */}
                    <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 1, px: 1.5, pb: 1 }}>
                        <Button
                            size="small"
                            startIcon={flintCopied ? <CheckIcon sx={{ fontSize: iconVar.sm }} /> : <ContentCopyIcon sx={{ fontSize: iconVar.sm }} />}
                            disabled={!renderedSpec?.[FLINT_INPUT] || focusedChart.chartType === "Table" || focusedChart.chartType === "Auto"}
                            onClick={handleCopyFlintSpec}
                            sx={{ textTransform: 'none', fontSize: '0.65rem', color: 'text.disabled', minWidth: 'auto', py: 0, '&:hover': { color: 'text.secondary', backgroundColor: 'transparent' } }}
                        >
                            {flintCopied ? t('chart.flintSpecCopied', { defaultValue: 'Copied' }) : t('chart.copyFlintSpec', { defaultValue: 'Copy Flint spec' })}
                        </Button>
                        <Button
                            size="small"
                            startIcon={<OpenInNewIcon sx={{ fontSize: iconVar.sm }} />}
                            disabled={!renderedSpec || focusedChart.chartType === "Table" || focusedChart.chartType === "Auto"}
                            onClick={handleOpenInVegaEditor}
                            sx={{ textTransform: 'none', fontSize: '0.65rem', color: 'text.disabled', minWidth: 'auto', py: 0, '&:hover': { color: 'text.secondary', backgroundColor: 'transparent' } }}
                        >
                            {t('chart.openInVegaEditor')}
                        </Button>
                    </Box>
                </Paper>
            </ClickAwayListener>
        </Popper>
    ]

    const sizeStopIndex = chartSizeStopIndex(localScaleFactor);

    // Persist the size onto the chart so it survives switching charts.
    const persistScaleFactor = React.useCallback((value: number) => {
        if (!focusedChartId) return;
        dispatch(dfActions.updateChartScaleFactor({
            chartId: focusedChartId,
            scaleFactor: value,
        }));
    }, [dispatch, focusedChartId]);

    const setSizeStop = React.useCallback((index: number, persist: boolean) => {
        const next = CHART_SIZE_STOPS[Math.min(CHART_SIZE_STOPS.length - 1, Math.max(0, index))];
        setLocalScaleFactor(next);
        if (persist) persistScaleFactor(next);
    }, [persistScaleFactor]);

    // Memoize chart resizer to avoid re-creating Material-UI components on every render
    let chartResizer = useMemo(() => <Stack spacing={0.25} direction="row" sx={{
        width: 140, flexShrink: 0,
    }} alignItems="center">
        <Tooltip key="zoom-out-tooltip" title={t('chart.zoomOut')}>
            <span>
                <IconButton size='small' aria-label={t('chart.zoomOut')} disabled={sizeStopIndex <= 0} onClick={() => setSizeStop(sizeStopIndex - 1, true)}
                        sx={{ p: 0.25, color: 'text.secondary' }}>
                    <ZoomOutIcon fontSize="small" />
                </IconButton>
            </span>
        </Tooltip>
        {/* Discrete stops, not a continuous factor: a chart lands on a
            predictable size and stays there across sessions. The marks drive
            snapping but stay hidden — five dots read as clutter at this size. */}
        <Slider aria-label={t('chart.resizeSliderAria')} size='small'
                step={null}
                marks={CHART_SIZE_STOPS.map((_, i) => ({ value: i }))}
                min={0} max={CHART_SIZE_STOPS.length - 1}
                value={sizeStopIndex}
                onChange={(event: Event, newValue: number | number[]) => setSizeStop(newValue as number, false)}
                onChangeCommitted={(event, newValue) => setSizeStop(newValue as number, true)}
                sx={{
                    mx: 0.75,
                    color: 'text.secondary',
                    '& .MuiSlider-mark': { display: 'none' },
                    '& .MuiSlider-rail': { opacity: 0.3 },
                    '& .MuiSlider-track': { border: 'none' },
                    '& .MuiSlider-thumb': {
                        width: 10, height: 10,
                        '&::before': { boxShadow: 'none' },
                        '&:hover, &.Mui-focusVisible': { boxShadow: '0 0 0 5px rgba(0,0,0,0.08)' },
                    },
                }} />
        <Tooltip key="zoom-in-tooltip" title={t('chart.zoomIn')}>
            <span>
                <IconButton size='small' aria-label={t('chart.zoomIn')} disabled={sizeStopIndex >= CHART_SIZE_STOPS.length - 1} onClick={() => setSizeStop(sizeStopIndex + 1, true)}
                        sx={{ p: 0.25, color: 'text.secondary' }}>
                    <ZoomInIcon fontSize="small" />
                </IconButton>
            </span>
        </Tooltip>
    </Stack>, [sizeStopIndex, setSizeStop, t]);

    return <Box ref={componentRef} id="vis-view-canvas" sx={{overflow: "hidden", display: 'flex', flex: 1, position: 'relative'}}>
        {/* No full-screen block while the agent works: the previous chart
            stays visible, and progress is signaled non-intrusively on the
            chat box + encoding shelf (see EncodingShelfCard). */}
        {/* Floating controls: the zoom resizer + theme picker on the left, the inspect/edit cluster on
            the right, pinned to the top of the panel (NOT inside the scrolling chart content). There is no
            band behind them, so the chart is never cropped; only the controls themselves have a surface.
            pointerEvents are disabled on the empty bar area so it never blocks the chart underneath. */}
        <Box sx={{
            position: 'absolute', top: 0, left: 0, right: 0, zIndex: 10,
            // pr clears the scroll area's scrollbar on the right.
            display: 'flex', alignItems: 'center', gap: 0.5, pl: 1, pr: 2.5, py: '8px',
            pointerEvents: 'none', '& > *': { pointerEvents: 'auto' },
        }}>
            <Box sx={{ display: 'flex', alignItems: 'center', borderRadius: 2.5, bgcolor: paper(0.88), backdropFilter: 'blur(2px)' }}>
                {chartResizer}
                {focusedChart && focusedChart.chartType !== 'Table' && focusedChart.chartType !== 'Auto' && (
                    <ChartThemePicker
                        chartId={focusedChart.id}
                        onThemePreview={handleThemePreview}
                        onThemePreviewEnd={handleThemePreviewEnd}
                    />
                )}
            </Box>
            {/* Right-aligned floating cluster near the top-right: "inspect /
                edit this chart" controls grouped together (agent log + code +
                encoding shelf). Chart deletion lives in the chart property-config
                bar below the chart. */}
            <Box sx={{ ml: 'auto', display: 'flex', alignItems: 'center', gap: 0.5 }}>
                {hasDerived && (
                    <Tooltip title={t('chart.log')} placement="bottom">
                        <IconButton
                            size="small"
                            onClick={() => setChatDialogOpen(true)}
                            sx={floatingPillSx}>
                            <QuestionAnswerIcon sx={{ fontSize: iconVar.lg }} />
                        </IconButton>
                    </Tooltip>
                )}
                {/* Code inspector button — opens the derivation code + formula
                    metadata in a dialog. Only shown for derived tables. */}
                {hasDerived && (
                    <Tooltip title={t('chart.code')} placement="bottom">
                        <IconButton
                            size="small"
                            onClick={() => setCodeDialogOpen(true)}
                            sx={floatingPillSx}>
                            <TerminalIcon sx={{ fontSize: iconVar.lg }} />
                        </IconButton>
                    </Tooltip>
                )}
                {focusedChart && !['Table', 'Auto', '?'].includes(focusedChart.chartType) && <>
                    <Tooltip title={t('share.button', { defaultValue: 'Share as an image' })} placement="bottom">
                        <IconButton size="small" aria-label={t('share.button', { defaultValue: 'Share as an image' })}
                            onClick={() => setShareOpen(true)} sx={floatingPillSx}>
                            <IosShareIcon sx={{ fontSize: iconVar.lg }} />
                        </IconButton>
                    </Tooltip>
                    {shareOpen && <React.Suspense fallback={null}><ShareDialog open={shareOpen} onClose={() => setShareOpen(false)}
                        title={focusedChart.title || table?.displayId || table?.id || t('share.chart', { defaultValue: 'Chart' })}
                        target={{ path: `session://charts/${focusedChart.id}`, kind: 'chart', id: focusedChart.id }} /></React.Suspense>}
                </>}
                {/* Edit-chart (encoding shelf) button — opens the encoding shelf
                    popover; stays available even when the chart can't render yet,
                    so users can fix the encoding. */}
                {focusedChart && focusedChart.chartType !== 'Table' && focusedChart.chartType !== 'Auto' && (
                    <Tooltip title={t('chart.editChart')} placement="left">
                        <IconButton
                            ref={editButtonRef}
                            size="small"
                            onClick={() => setEncodingOpen(o => !o)}
                            sx={{
                                ...floatingPillSx,
                                ...(encodingOpen ? {
                                    backgroundColor: 'primary.main',
                                    color: 'primary.contrastText',
                                    '&:hover': { backgroundColor: 'primary.dark', color: 'primary.contrastText' },
                                } : {}),
                            }}>
                            <TuneIcon sx={{ fontSize: iconVar.lg }} />
                        </IconButton>
                    </Tooltip>
                )}
            </Box>
        </Box>
        {content}
    </Box>
}

const TableLoadQueryDialog: FC<{ table: DictTable; loadQuery: NonNullable<NonNullable<DictTable['source']>['loadQuery']>; onClose: () => void }> = ({ table, loadQuery, onClose }) => {
    const { t } = useTranslation();
    const titleId = React.useId();
    const native = loadQuery?.query.native as { language?: string; text?: string } | undefined;
    const options = Object.fromEntries(Object.entries(loadQuery?.query || {}).filter(([key]) => key !== 'native'));
    return <Dialog open onClose={onClose} aria-labelledby={titleId} maxWidth="md" fullWidth>
        <DialogTitle id={titleId} sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }}>
            <Typography component="span" sx={{ fontSize: textVar.lg, fontWeight: weight(600), overflowWrap: 'anywhere' }}>
                {t('chart.loadQuery', { defaultValue: 'Load query' })}: {table.displayId || table.id}
            </Typography>
            <IconButton size="small" aria-label={t('app.close')} onClick={onClose}><CloseIcon /></IconButton>
        </DialogTitle>
        <DialogContent dividers sx={{ overflowX: 'hidden' }}>
            <>
                    {loadQuery.sourceTable && <Typography sx={{ fontSize: textVar.sm, color: 'text.secondary', mb: 1, overflowWrap: 'anywhere' }}>
                        {loadQuery.sourceTable}{native?.language ? ` (${native.language.toUpperCase()})` : ''}
                    </Typography>}
                    {typeof native?.text === 'string' && <CodeBox code={native.text} language={native.language || 'text'} />}
                    {(!native?.text || Object.keys(options).length > 0) && <CodeBox code={JSON.stringify(options, null, 2)} language="json" />}
            </>
        </DialogContent>
    </Dialog>;
};

const TableTransformationDialog: FC<{
    table: DictTable;
    open: boolean;
    onClose: () => void;
}> = ({ table, open, onClose }) => {
    const { t } = useTranslation();
    const titleId = React.useId();
    const concepts = extractConceptExplanations(table);
    return (
        <Dialog open={open} onClose={onClose} aria-labelledby={titleId}
            sx={{ '& .MuiDialog-paper': { maxHeight: '90%' } }} maxWidth="md" fullWidth>
            <DialogTitle id={titleId} sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, py: 1.25 }}>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
                    <TerminalIcon sx={{ fontSize: iconVar.lg, color: 'text.secondary', flexShrink: 0 }} />
                    <Typography component="span" sx={{ fontSize: textVar.lg, fontWeight: weight(600), overflowWrap: 'anywhere' }}>
                        {t('chart.transformation', { defaultValue: 'Transformation' })}: {table.displayId || table.id}
                    </Typography>
                </Box>
                <IconButton size="small" aria-label={t('app.close')} onClick={onClose}>
                    <CloseIcon sx={{ fontSize: iconVar.lg }} />
                </IconButton>
            </DialogTitle>
            <DialogContent sx={{ overflowY: 'auto', overflowX: 'hidden' }} dividers>
                {concepts.length > 0 && (
                    <Box sx={{ pb: 1.5, mb: 1.5, borderBottom: '1px solid', borderColor: 'divider' }}>
                        <Typography sx={{ fontSize: textVar.xxs, fontWeight: 700, letterSpacing: 0, textTransform: 'uppercase', color: 'text.secondary', mb: 0.75 }}>
                            {t('chart.derivedConcepts')}
                        </Typography>
                        <ConceptExplCards concepts={concepts} maxCards={8} />
                    </Box>
                )}
                <CodeBox code={(table.derive?.code || '').trimStart()} language={table.virtual ? 'sql' : 'python'} />
            </DialogContent>
        </Dialog>
    );
};

// Landing / empty-state hero shown when no chart is focused AND there is
// no existing thread (no charts, no derived/ancestor tables) for the
// focused table — i.e., the very first moment after data is loaded.
// Leads with a friendly welcome and points the user toward the chat input
// at the bottom-left, then presents the manual chart palette below an
// "or" divider so it's still one click away.
const EmptyStateHero: FC<{ chartSelectionBox: React.ReactNode }> = ({ chartSelectionBox }) => {
    const { t } = useTranslation();
    return (
        <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1, width: '100%', py: 2 }}>
            <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 0.75, maxWidth: 820, textAlign: 'center' }}>
                <AnimatedAgentToyIcon sx={{ fontSize: iconVar.md, color: 'text.secondary' }} />
                <Typography sx={{ fontSize: textVar.md, color: 'text.secondary', lineHeight: 1.6 }}>
                    {t('chart.emptyStateSubtitle')}
                </Typography>
            </Box>
            {/* "or" divider + manual chart picker — always visible on the
                fresh-start landing so a user who'd rather start manually
                isn't gated behind an extra click. */}
            <Divider sx={{ mt: 3, mb: 2, width: '100%', maxWidth: 960 }} textAlign='left'>
                <Typography sx={{ fontSize: textVar.xs, color: 'text.secondary' }}>
                    {t('chart.orCreateYourself')}
                </Typography>
            </Divider>
            <Box sx={{ width: '100%', display: 'flex', justifyContent: 'center' }}>
                {chartSelectionBox}
            </Box>
        </Box>
    );
};

// The data actions under a table (focused, or below a chart): download, the
// load query, and the row count with row sampling. The view actions (chat,
// transformation, Quick chart) float at the canvas's top right, as on charts.
// NOTE: designed to extend to multi-table selection — when several tables
// are highlighted this dock can summarize the selection and offer actions
// that span them (e.g. "combine", "chart each").
const TableActionDock: FC<{
    // The table search box, for the focused table (the grid under a chart has none).
    search?: { query: string; onSearch: (query: string) => void };
    tableId: string;
    tableName: string;
    rows: any[];
    virtual: boolean;
    // Compact variant (smaller paddings) used below the chart-mode data table.
    compact?: boolean;
    gridReport?: { loadedCount: number; rowCount: number; virtual: boolean; canRandomize: boolean; isRandom: boolean } | null;
    onRandomize?: () => void;
    onResetOrder?: () => void;
}> = ({ search, tableId, tableName, rows, virtual, compact, gridReport, onRandomize, onResetOrder }) => {
    const { t } = useTranslation();
    const [isDownloading, setIsDownloading] = useState(false);
    const [loadQueryOpen, setLoadQueryOpen] = useState(false);
    const table = useSelector(dfSelectors.getAllTables).find(table => table.id === tableId);
    const workspaceId = useSelector((state: DataFormulatorState) => state.activeWorkspace?.id);
    const queryKey = `${workspaceId}:${table?.virtual?.tableId || tableId}`;
    const [savedQuery, setSavedQuery] = useState<{ key: string; query: NonNullable<DictTable['source']>['loadQuery'] }>();
    const loadQuery = table?.source?.loadQuery || (savedQuery?.key === queryKey ? savedQuery.query : undefined);
    useEffect(() => {
        if (!table || table.source?.loadQuery || table.source?.type !== 'database' || table.derive) return;
        let cancelled = false;
        void apiRequest(getUrls().LIST_TABLES, { method: 'GET',
            ...(workspaceId ? { headers: { 'X-Workspace-Id': workspaceId } } : {}),
        }).then(({ data }) => {
            if (cancelled) return;
            const listing = (data.tables || []).find((item: any) => item.name === (table.virtual?.tableId || table.id));
            setSavedQuery({ key: queryKey, query: listing ? buildDictTableFromWorkspace(listing, undefined).source?.loadQuery : undefined });
        }).catch(() => { if (!cancelled) setSavedQuery({ key: queryKey, query: undefined }); });
        return () => { cancelled = true; };
    }, [queryKey, workspaceId, table?.id, table?.virtual?.tableId, table?.source?.loadQuery, table?.source?.type, table?.derive]);
    const handleDownload = async () => {
        if (isDownloading) return;
        setIsDownloading(true);
        try {
            if (virtual) {
                const response = await fetchWithIdentity(getUrls().EXPORT_TABLE_CSV, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ table_name: tableId, delimiter: ',' }),
                });
                if (!response.ok) throw new Error('Export failed');
                const blob = await response.blob();
                const a = document.createElement('a');
                a.href = URL.createObjectURL(blob);
                a.download = `${tableName}.csv`;
                a.click();
                URL.revokeObjectURL(a.href);
            } else {
                const csvContent = d3dsv.dsvFormat(',').format(rows);
                const blob = new Blob([csvContent], { type: 'text/csv' });
                const a = document.createElement('a');
                a.href = URL.createObjectURL(blob);
                a.download = `${tableName}.csv`;
                a.click();
                URL.revokeObjectURL(a.href);
            }
        } catch (error) {
            console.error('Error downloading table:', error);
        } finally {
            setIsDownloading(false);
        }
    };

    return (
        <Box sx={{
            position: 'static',
            display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 0.75,
            px: 2, pt: compact ? 1.5 : 1.5, pb: compact ? 1 : 2,
            backgroundColor: 'background.paper',
        }}>
            <Box sx={{
                display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexWrap: 'wrap', gap: 0.5,
                px: 1, py: compact ? 0.25 : 0.5, borderRadius: cardRadius('8px'),
                backgroundColor: 'background.paper',
                border: '1px solid', borderColor: 'divider',
            }}>
                {search && <>
                    <TableSearchField query={search.query} onSearch={search.onSearch} width={180} bare />
                    <Divider orientation="vertical" flexItem sx={{ mx: 0.5, my: 0.75 }} />
                </>}
                <Button
                    size="small"
                    variant="text"
                    startIcon={isDownloading ? <CircularProgress size={14} /> : <SaveAltIcon />}
                    onClick={handleDownload}
                    disabled={isDownloading}
                    sx={{ textTransform: 'none', flexShrink: 0, color: 'text.secondary', ...(compact ? { fontSize: textVar.sm } : {}) }}
                >
                    {t('dataGrid.downloadCsv', { defaultValue: 'Download CSV' })}
                </Button>
                <Divider orientation="vertical" flexItem sx={{ mx: 0.5, my: 0.75 }} />
                <Button size="small" variant="text" startIcon={<CodeIcon />} disabled={!loadQuery}
                    onClick={() => setLoadQueryOpen(true)}
                    sx={{ textTransform: 'none', flexShrink: 0, color: 'text.secondary', ...(compact ? { fontSize: textVar.sm } : {}) }}>
                    {t('chart.loadQuery', { defaultValue: 'Load query' })}
                </Button>
                <Typography sx={{ fontSize: textVar.sm, color: 'text.secondary', px: 0.5, whiteSpace: 'nowrap', display: 'flex', alignItems: 'center' }}>
                    {gridReport?.virtual
                        ? (gridReport.loadedCount < gridReport.rowCount
                            ? t('dataGrid.loadedOfTotal', { loaded: gridReport.loadedCount, total: gridReport.rowCount })
                            : t('dataGrid.rowCount', { count: gridReport.rowCount }))
                        : t('dataGrid.rowCount', { count: rows.length })}
                </Typography>
                {gridReport?.virtual && gridReport.canRandomize && (
                    <Tooltip title={gridReport.isRandom
                        ? t('dataGrid.restoreOrder', { defaultValue: 'Restore original order' })
                        : t('dataGrid.viewRandomRows')}>
                        <IconButton
                            size="small"
                            color={gridReport.isRandom ? 'primary' : 'default'}
                            onClick={gridReport.isRandom ? onResetOrder : onRandomize}
                        >
                            <CasinoIcon sx={{
                                fontSize: textVar.xxl,
                                color: gridReport.isRandom ? 'primary.main' : 'text.secondary',
                                transform: gridReport.isRandom ? 'rotate(15deg)' : 'none',
                                transition: 'transform 0.2s, color 0.2s',
                                '&:hover': { transform: 'rotate(180deg)' },
                            }} />
                        </IconButton>
                    </Tooltip>
                )}
            </Box>
            {/* An AI-derived table carries one quiet note at its foot, not a line in the middle of the canvas. */}
            {table?.derive && <Typography sx={{ fontSize: '0.6875rem', lineHeight: 1.4, color: 'text.disabled', textAlign: 'center' }}>
                {t('chart.aiDisclaimer', { defaultValue: 'AI can make mistakes. Check important results.' })}
            </Typography>}
            {loadQueryOpen && loadQuery && table && <TableLoadQueryDialog key={queryKey} table={table} loadQuery={loadQuery} onClose={() => setLoadQueryOpen(false)} />}
        </Box>
    );
};

/**
 * A focused table's floating top-right buttons, matching the chart canvas: the conversation
 * that made it, its transformation, and Quick chart (where a chart has its encoding shelf).
 */
const TableCanvasActions: FC<{ table: DictTable; chartSelectionBox: React.ReactNode }> = ({ table, chartSelectionBox }) => {
    const { t } = useTranslation();
    const [chatOpen, setChatOpen] = useState(false);
    const [transformationOpen, setTransformationOpen] = useState(false);
    const [chartAnchor, setChartAnchor] = useState<HTMLElement | null>(null);
    const hasTransformation = !!table.derive && (!!table.derive.code?.trim() || extractConceptExplanations(table).length > 0);
    const transformationLabel = t('chart.transformation', { defaultValue: 'Transformation' });
    const quickChartLabel = t('chart.quickChart', { defaultValue: 'Quick chart' });
    return <>
        {/* Same spot as the chart's cluster, which sits centered in its 8px-padded toolbar row. */}
        <Box sx={{ position: 'absolute', top: 10, right: 20, zIndex: 10, display: 'flex', alignItems: 'center', gap: 0.5 }}>
            {table.derive && <Tooltip title={t('chart.log')} placement="bottom">
                <IconButton size="small" aria-label={t('chart.log')} onClick={() => setChatOpen(true)} sx={floatingPillSx}>
                    <QuestionAnswerIcon sx={{ fontSize: iconVar.lg }} />
                </IconButton>
            </Tooltip>}
            {hasTransformation && <Tooltip title={transformationLabel} placement="bottom">
                <IconButton size="small" aria-label={transformationLabel} onClick={() => setTransformationOpen(true)} sx={floatingPillSx}>
                    <TerminalIcon sx={{ fontSize: iconVar.lg }} />
                </IconButton>
            </Tooltip>}
            <Tooltip title={quickChartLabel} placement="left">
                <IconButton size="small" aria-label={quickChartLabel} onClick={event => setChartAnchor(event.currentTarget)}
                    sx={{ ...floatingPillSx, ...(chartAnchor ? { backgroundColor: 'primary.main', color: 'primary.contrastText',
                        '&:hover': { backgroundColor: 'primary.dark', color: 'primary.contrastText' } } : {}) }}>
                    <AddchartIcon sx={{ fontSize: iconVar.lg }} />
                </IconButton>
            </Tooltip>
        </Box>
        {table.derive && <ChatDialog open={chatOpen} handleCloseDialog={() => setChatOpen(false)}
            code={table.derive.code || ''} dialog={table.derive.dialog as any[]} />}
        {hasTransformation && <TableTransformationDialog table={table} open={transformationOpen} onClose={() => setTransformationOpen(false)} />}
        <Popover open={!!chartAnchor} anchorEl={chartAnchor} onClose={() => setChartAnchor(null)}
            anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }} transformOrigin={{ vertical: 'top', horizontal: 'right' }}
            slotProps={{ paper: { sx: { mt: 0.5, p: 2, maxWidth: 'min(90vw, 1140px)' } } }}>
            {/* Picking a template creates the chart and the table view unmounts; closing first keeps the frame tidy. */}
            <Box onClickCapture={() => setChartAnchor(null)}>{chartSelectionBox}</Box>
        </Popover>
    </>;
};

export const VisualizationViewFC: FC<VisPanelProps> = function VisualizationView({ }) {

    const { t } = useTranslation();
    let allCharts = useSelector(dfSelectors.getAllCharts);
    const textTurns = useSelector((state: DataFormulatorState) => state.textTurns);
    // Resolve the canvas target: a focused text turn (clarify/explain) is
    // non-canvas-owning — the canvas keeps showing its source chart, or the
    // source table when no chart exists (design-docs/41).
    let focusedId = useSelector(dfSelectors.selectCanvasTarget);
    const focusedOperationTurn = focusedId?.type === 'text'
        ? textTurns.find(turn => turn.id === focusedId.textId && turn.dataOperation)
        : undefined;
    const focusedWorkflowTurn = focusedId?.type === 'text'
        ? textTurns.find(turn => turn.id === focusedId.textId && turn.workflow)
        : undefined;
    const focusedFormTurn = focusedId?.type === 'text'
        ? textTurns.find(turn => turn.id === focusedId.textId && turn.form && turn.form.kind !== 'signin')
        : undefined;
    const focusedExplanationTurn = focusedId?.type === 'text'
        ? textTurns.find(turn => turn.id === focusedId.textId && turn.textKind === 'explain' && turn.presentation === 'long_response' && !turn.form && !turn.dataOperation)
        : undefined;
    let focusedChartId = focusedId?.type === 'chart' ? focusedId.chartId : undefined;
    let focusedTableId = React.useMemo(() => {
        if (!focusedId) return undefined;
        if (focusedId.type === 'table') return focusedId.tableId;
        if (focusedId.type !== 'chart') return undefined;
        const chart = allCharts.find(c => c.id === focusedId.chartId);
        return chart?.tableRef;
    }, [focusedId, allCharts]);
    let chartSynthesisInProgress = useSelector((state: DataFormulatorState) => state.chartSynthesisInProgress) || [];

    const dispatch = useDispatch();

    let tables = useSelector(dfSelectors.getAllTables);

    // Virtual-pagination state reported up from the focused-table grid, so the
    // bottom toolbar can show the loaded/total count and drive the random dice.
    const [tableGridReport, setTableGridReport] = React.useState<{ loadedCount: number; rowCount: number; virtual: boolean; canRandomize: boolean; isRandom: boolean } | null>(null);
    const [tableRandomizeToken, setTableRandomizeToken] = React.useState(0);
    const [tableResetOrderToken, setTableResetOrderToken] = React.useState(0);
    // The focused table's search term, per table (switching tables starts fresh).
    const [tableSearch, setTableSearch] = React.useState<{ tableId?: string; query: string }>({ query: '' });
    const tableSearchQuery = tableSearch.tableId === focusedTableId ? tableSearch.query : '';
    const searchTable = (query: string) => setTableSearch({ tableId: focusedTableId, query });

    if (focusedId?.type === 'external-table') {
        return <ExternalTableReferenceCanvas key={focusedId.referenceId} referenceId={focusedId.referenceId} />;
    }
    if (focusedId?.type === 'file') {
        return <WorkspaceFileCanvas fileName={focusedId.fileName} floatingAppControls />;
    }
    // A run's open end owns the canvas only while it writes an app or map (selectCanvasTarget).
    if (focusedId?.type === 'draft') {
        return <ArtifactDraftCanvas draftId={focusedId.draftId} />;
    }
    if (focusedId?.type === 'conversation') {
        return <ConversationCanvas textTurnId={focusedId.tableId} nodeIds={focusedId.nodeIds} label={focusedId.label} anchorId={focusedId.anchorId} />;
    }
    if (focusedWorkflowTurn) {
        if (focusedWorkflowTurn.workflow?.status === 'paused' && focusedWorkflowTurn.workflow.dataOperation) {
            return <DataOperationCanvas operation={focusedWorkflowTurn.workflow.dataOperation} />;
        }
        return <WorkflowProgress key={focusedWorkflowTurn.id} turn={focusedWorkflowTurn} canvas />;
    }
    if (focusedExplanationTurn) {
        return <ExplanationCanvas content={explanationContent(focusedExplanationTurn.content)} textTurnId={focusedExplanationTurn.id} executions={focusedExplanationTurn.executions} />;
    }
    if (focusedOperationTurn?.dataOperation) {
        return <DataOperationCanvas operation={focusedOperationTurn.dataOperation} />;
    }
    if (focusedFormTurn?.form) {
        return <FormArtifactCanvas turn={focusedFormTurn} form={focusedFormTurn.form} />;
    }

    let focusedChart = allCharts.find(c => c.id == focusedChartId) as Chart;
    let synthesisRunning = focusedChartId ? chartSynthesisInProgress.includes(focusedChartId) : false;

    // when there is no result and synthesis is running, just show the waiting panel
    if (!focusedChart || focusedChart?.chartType == "?") {
        let chartSelectionBox = <Box sx={{ display: "flex", flexDirection: "row", flexWrap: "wrap", rowGap: 3, columnGap: 2.5, justifyContent: 'center', maxWidth: 1100 }}>
            {Object.entries(CHART_TEMPLATES)
                .filter(([category, templates]) => category !== "Custom" && templates.some(t => t.chart !== "Auto"))
                .map(([category, templates]) => (
                    <Box key={category} sx={{ display: 'flex', flexDirection: 'column', alignItems: 'stretch', px: 0.5, py: 0.5, gap: 0.25 }}>
                        <Typography sx={{
                            fontSize: textVar.xs,
                            color: 'text.secondary',
                            fontWeight: weight(400),
                            mb: 1.5,
                            pl: 1,
                        }}>{category}</Typography>
                        {templates
                            .filter(t => t.chart !== "Auto")
                            .map((t, index) => (
                                <Button
                                    disabled={synthesisRunning}
                                    key={`${category}-${index}-${t.chart}-btn`}
                                    sx={{
                                        margin: 0, padding: '4px 8px 4px 4px',
                                        display: 'flex', flexDirection: 'row',
                                        textTransform: 'none', justifyContent: 'flex-start',
                                        minWidth: 0,
                                    }}
                                    onClick={() => {
                                        let focusedChart = allCharts.find(c => c.id == focusedChartId);
                                        if (focusedChart?.chartType == "?") {
                                            dispatch(dfActions.updateChartType({ chartType: t.chart, chartId: focusedChartId as string }));
                                        } else {
                                            dispatch(dfActions.createNewChart({ chartType: t.chart, tableId: focusedTableId as string }));
                                        }
                                    }}
                                >
                                    <Box sx={{ opacity: synthesisRunning ? 0.5 : 1, width: 30, height: 30, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                                        {typeof t?.icon == 'string'
                                            ? <img height="30px" width="30px" src={t?.icon} alt="" role="presentation" />
                                            : <Box sx={{ '& svg': { width: 30, height: 30 } }}>{t.icon}</Box>}
                                    </Box>
                                    <Typography sx={{ ml: '6px', whiteSpace: "nowrap", fontSize: textVar.xs, lineHeight: 1.2 }}>{t?.chart}</Typography>
                                </Button>
                            ))
                        }
                    </Box>
                ))
            }
        </Box>
        const isTableFocus = focusedId?.type === 'table' && !!focusedTableId;
        return (
            <Box id="vis-view-canvas" sx={{ width: "100%", overflow: "hidden", display: "flex", flexDirection: "row", position: 'relative' }}>
                {isTableFocus && focusedTableId && (() => {
                    const ft = tables.find(t => t.id === focusedTableId);
                    return ft ? <TableCanvasActions key={focusedTableId} table={ft} chartSelectionBox={chartSelectionBox} /> : null;
                })()}
                <Box sx={{ overflow: "hidden", display: 'flex', flex: 1 }}>
                    <Box className="vis-scroll" sx={{ display: 'flex', overflowY: 'auto', overflowX: 'hidden', flexDirection: 'column', flex: 1 }}>
                        {!isTableFocus && (
                        <Box sx={{ minHeight: 'min(75vh, 600px)', width: '100%', display: 'flex', flexDirection: 'column', flex: 1, justifyContent: 'center', alignItems: 'center' }}>
                            <Box sx={{ margin: 'auto', width: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
                                {(() => {
                                    // "Has thread" = the focused table is
                                    // already part of an exploration: it has
                                    // real charts, or it's derived from /
                                    // feeds into another table. In that case
                                    // we keep the original compact layout
                                    // (provenance ribbon + "or" + palette).
                                    // Otherwise (fresh start, just-loaded
                                    // data) we show the welcoming hero with
                                    // a chat pointer.
                                    const hasRealCharts = !!focusedTableId && allCharts.some(c =>
                                        c.tableRef === focusedTableId
                                        && c.chartType !== '?'
                                        && c.chartType !== 'Auto'
                                        && c.source !== 'trigger'
                                    );
                                    const focusedTable = focusedTableId ? tables.find(t => t.id === focusedTableId) : undefined;
                                    const hasDerivation = !!focusedTable && (
                                        focusedTable.derive !== undefined
                                        || tables.some(t => t.derive?.trigger?.tableId === focusedTableId)
                                    );
                                    const hasThread = hasRealCharts || hasDerivation;

                                    if (hasThread) {
                                        return chartSelectionBox;
                                    }
                                    return <EmptyStateHero chartSelectionBox={chartSelectionBox} />;
                                })()}
                            </Box>
                        </Box>
                        )}
                        {focusedId?.type === 'table' && focusedTableId && (() => {
                            const focusedTable = tables.find(t => t.id === focusedTableId);
                            if (!focusedTable) return null;
                            const ROW_HEIGHT = 25;
                            const HEADER_HEIGHT = 32;
                            const FOOTER_HEIGHT = 32;
                            const MIN_TABLE_HEIGHT = 150;
                            const MIN_TABLE_WIDTH = 300;
                            const MAX_TABLE_WIDTH = 900;
                            const rowCount = focusedTable.virtual?.rowCount || focusedTable.rows?.length || 0;
                            const contentHeight = HEADER_HEIGHT + rowCount * ROW_HEIGHT + FOOTER_HEIGHT;
                            const ROW_ID_COL_WIDTH = 56;
                            const sampleSize = Math.min(29, focusedTable.rows.length);
                            const step = focusedTable.rows.length > sampleSize ? focusedTable.rows.length / sampleSize : 1;
                            const sampledRows = Array.from({ length: sampleSize }, (_, i) => focusedTable.rows[Math.floor(i * step)]);
                            const totalColWidth = focusedTable.names.reduce((sum, name) => {
                                const values = sampledRows.map(row => String(row[name] || ''));
                                const avgLen = values.length > 0 ? values.reduce((s, v) => s + v.length, 0) / values.length : 0;
                                const nameSegs = name.split(/[\s-]+/);
                                const maxNameSegLen = nameSegs.reduce((m, seg) => Math.max(m, seg.length), 0);
                                const contentLen = Math.max(maxNameSegLen, avgLen);
                                return sum + Math.max(80, Math.min(280, contentLen * 10)) + 60;
                            }, ROW_ID_COL_WIDTH);
                            const SCROLLBAR_WIDTH = 17;
                            // +34px gutter so the maximize button can sit just outside the table on the right.
                            const adaptiveWidth = Math.max(MIN_TABLE_WIDTH, Math.min(MAX_TABLE_WIDTH, totalColWidth + SCROLLBAR_WIDTH + 16)) + 34;
                            // Single card that fills the available canvas height as much
                            // as possible (tall tables scroll inside), but never grows past
                            // its own content so short tables stay compact and centered.
                            // Width fills up to adaptiveWidth with an 80% floor. +48px is
                            // the focused-view header bar.
                            const HEADER_BAR_HEIGHT = 48;
                            const maxCardHeight = contentHeight + HEADER_BAR_HEIGHT;
                            return (
                                <Box sx={{
                                    flex: 1, minHeight: 0, width: '100%',
                                    display: 'flex', flexDirection: 'column',
                                    justifyContent: 'center', alignItems: 'center',
                                    px: 3, pt: 2, pb: 2, boxSizing: 'border-box',
                                }}>
                                    <Box sx={{ width: '100%', minWidth: '80%', maxWidth: adaptiveWidth, flex: '1 1 auto', minHeight: MIN_TABLE_HEIGHT, maxHeight: maxCardHeight }}>
                                        <FreeDataViewFC tableId={focusedTableId} maximizable showHeaderBar hideFooter randomizeToken={tableRandomizeToken} resetOrderToken={tableResetOrderToken} onStateReport={setTableGridReport}
                                            searchQuery={tableSearchQuery} onSearchChange={searchTable} />
                                    </Box>
                                </Box>
                            );
                        })()}
                        {isTableFocus && focusedTableId && (() => {
                            const ft = tables.find(t => t.id === focusedTableId);
                            return (
                                <TableActionDock
                                    key={focusedTableId}
                                    search={{ query: tableSearchQuery, onSearch: searchTable }}
                                    tableId={focusedTableId}
                                    tableName={ft?.displayId || ft?.id || 'table'}
                                    rows={ft?.rows || []}
                                    virtual={!!ft?.virtual}
                                    gridReport={tableGridReport}
                                    onRandomize={() => setTableRandomizeToken(x => x + 1)}
                                    onResetOrder={() => setTableResetOrderToken(x => x + 1)}
                                />
                            );
                        })()}
                    </Box>
                </Box>
            </Box>
        )
    }

    let visPanel = <Box sx={{ width: "100%", overflow: "hidden", display: "flex", flexDirection: "row" }}>
        <Box className="visualization-carousel" sx={{display: "contents"}} >
            <ChartEditorFC />
        </Box>
    </Box>

    return visPanel;
}
