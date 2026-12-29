// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * ConnectorTablePreview — unified preview panel for connector tables.
 *
 * Used by ConnectedSourceOverview's table pane. Provides: header with name/row-count, DataFrameTable, and Load /
 * Already-Loaded footer. Loading takes the whole table (or a reference to
 * it); subsets are the agent's to query, not a form here.
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { Box, Button, CircularProgress, Typography } from '@mui/material';
import CheckIcon from '@mui/icons-material/Check';

import { DataFrameTable } from '../views/DataFrameTable';
import { InlineLoadingStatus, LoadingStatus } from './FunComponents';
import { iconVar, textVar } from '../app/layout';
import { weight } from '../app/tokens';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface ColumnMeta {
    name: string;
    type: string;
    source_type?: string;
    description?: string;
    source_description?: string;
    verbose_name?: string;
    expression?: string;
}

export interface ConnectorTablePreviewProps {
    displayName: string;
    pathBreadcrumb?: string;
    /** Effective table-level description shown to users. */
    tableDescription?: string;
    /** Original source-system table description (kept for compatibility). */
    sourceDescription?: string;

    columns: ColumnMeta[];
    sampleRows: Record<string, any>[];
    rowCount: number | null;
    loading: boolean;

    alreadyLoaded: boolean;

    /** Hide the load footer entirely — the preview then shows only
     *  table metadata (used when loading is driven from elsewhere, e.g. a
     *  batch action bar). */
    hideLoadActions?: boolean;
    hideHeader?: boolean;
    dockActions?: boolean;
    previewRowLimit?: number;
    loadLabel?: string;

    onLoad?: () => void;
    onUnload?: () => void;
}

// ─── Load action ─────────────────────────────────────────────────────────────

/** The one Load button of a connection's table pane, for tables and files alike. */
export const LoadButton: React.FC<{ label: string; loading?: boolean; disabled?: boolean; onClick?: () => void }> = ({ label, loading, disabled, onClick }) => {
    const { t } = useTranslation();
    return <Button variant="contained" size="small" disableElevation disabled={disabled || loading} onClick={onClick}
        startIcon={loading ? <CircularProgress size={14} color="inherit" /> : undefined}
        sx={{ textTransform: 'none', fontSize: textVar.sm, px: 3, height: 30, flexShrink: 0 }}>
        {loading ? t('common.loading', { defaultValue: 'Loading...' }) : label}
    </Button>;
};

/** The pane's action row: centred under what it loads (so also clear of the floating help button at the corner). */
export const loadActionRowSx = { display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 1, flexWrap: 'wrap',
    mt: 1.5, pt: 0.5, flexShrink: 0 } as const;

// ─── Component ───────────────────────────────────────────────────────────────

export const ConnectorTablePreview: React.FC<ConnectorTablePreviewProps> = ({
    displayName,
    pathBreadcrumb,
    tableDescription,
    sourceDescription,
    columns,
    sampleRows,
    rowCount,
    loading,
    alreadyLoaded,
    hideLoadActions = false,
    hideHeader = false,
    dockActions = false,
    previewRowLimit = 10,
    loadLabel,
    onLoad,
    onUnload,
}) => {
    const { t } = useTranslation();

    const isLoading = loading;
    const effectiveDesc = (tableDescription || sourceDescription || '').trim();
    // Source-metadata row only renders the table-level description.
    // Per-column metadata is exposed as header tooltips on the preview table
    // (DataFrameTable.columnDescriptions) — see design-docs/23-table-description-unification.md.
    const hasMetadataRow = Boolean(effectiveDesc);

    // ── JSX ──────────────────────────────────────────────────────────────

    return (
        <Box sx={{ display: 'flex', flexDirection: 'column', height: dockActions ? undefined : '100%', flex: dockActions ? 1 : undefined, minHeight: 0 }}>
            <Box sx={dockActions
                // Sized to its table (scrolling past the pane's height), so the load action follows right after it.
                ? { display: 'flex', flexDirection: 'column', flex: '0 1 auto', minHeight: 0, overflow: 'auto' }
                : { display: 'contents' }}>
            {/* Header — name + row count */}
            {!hideHeader && <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1, mb: 0.5, flexShrink: 0 }}>
                <Box sx={{ flex: 1, minWidth: 0 }}>
                    <Typography sx={{ fontSize: textVar.lg, fontWeight: weight(600) }} noWrap>{displayName}</Typography>
                    {pathBreadcrumb && (
                        <Typography sx={{ fontSize: textVar.xs, color: 'text.disabled' }} noWrap>{pathBreadcrumb}</Typography>
                    )}
                    {(() => {
                        // Row-count line — ALWAYS rendered as a single
                        // `Typography` so the header height is identical
                        // across loading/loaded states and across tables
                        // (no wrap, no conditional rendering, no visibility
                        // toggling between elements).
                        //
                        // `rowCount` is shown only when reliable as the
                        // true table total:
                        //   - it exceeds the preview sample (more rows
                        //     exist than we returned), OR
                        //   - the sample is shorter than the preview cap
                        //     (we exhausted the table).
                        // Otherwise we fall back to the "Preview shows
                        // first N rows" notice, or — during loading — a
                        // hidden non-breaking space placeholder that
                        // reserves the same line height.
                        const sampleLen = sampleRows.length;
                        const totalReliable = rowCount != null && (rowCount > sampleLen || sampleLen < previewRowLimit);
                        const previewNotice = t('connectorPreview.previewRowsNotice', {
                            count: sampleLen,
                            defaultValue: `Preview shows first ${sampleLen} rows only`,
                        });

                        let content: React.ReactNode;
                        let hidden = false;
                        if (totalReliable) {
                            content = (
                                <>
                                    {t('connectorPreview.rowCount', {
                                        count: Number(rowCount).toLocaleString(),
                                        defaultValue: '{{count}} rows',
                                    })}
                                    {sampleLen > 0 && rowCount! > sampleLen && (
                                        <Box component="span" sx={{ opacity: 0.7, ml: 0.5 }}>
                                            ({previewNotice})
                                        </Box>
                                    )}
                                </>
                            );
                        } else if (sampleLen > 0) {
                            content = previewNotice;
                        } else {
                            content = '\u00A0';
                            hidden = true;
                        }

                        return (
                            <Typography
                                noWrap
                                sx={{
                                    fontSize: textVar.xs,
                                    color: 'text.disabled',
                                    visibility: hidden ? 'hidden' : 'visible',
                                }}
                            >
                                {content}
                            </Typography>
                        );
                    })()}
                </Box>
            </Box>}

            {hasMetadataRow && !hideHeader && (
                <Box sx={{
                    flexShrink: 0,
                    mt: 0.5, mb: 0.75,
                    // Cap the metadata block so a very long description
                    // doesn't push the table off-screen. Scrolls within.
                    maxHeight: 120,
                    overflowY: 'auto',
                }}>
                    <Typography
                        sx={{
                            fontSize: textVar.xs,
                            color: 'text.primary',
                            whiteSpace: 'pre-wrap',
                            wordBreak: 'break-word',
                        }}
                    >
                        {effectiveDesc}
                    </Typography>
                </Box>
            )}

            {isLoading && sampleRows.length > 0 && <InlineLoadingStatus
                label={t('connectorPreview.refreshingPreview', { defaultValue: 'Refreshing preview...' })} sx={{ py: 1 }} />}
            <Box aria-busy={isLoading} sx={{
                flex: dockActions ? '0 1 auto' : '0 0 auto',
                height: dockActions ? undefined : 290,
                minHeight: dockActions ? (sampleRows.length ? 0 : 120) : undefined,
                position: 'relative',
                overflowX: 'auto',
                overflowY: dockActions ? 'auto' : 'hidden',
            }}>
                {isLoading && sampleRows.length === 0 ? (
                    <LoadingStatus size="compact" label={t('connectorPreview.loadingPreview', { defaultValue: 'Loading preview...' })}
                        sx={{ position: 'absolute', inset: 0, p: 2 }} />
                ) : sampleRows.length > 0 ? (
                    <DataFrameTable
                        columns={columns.map(c => c.name)}
                        rows={sampleRows}
                        totalRows={rowCount ?? undefined}
                        maxColumns={20}
                        maxRows={previewRowLimit}
                        // The preview pane is wide: show more of each value (JSON, text) than the compact default.
                        maxCellLength={80}
                        fontSize={12}
                        headerFontSize={12}
                        showIndex
                        autoWidth
                        columnDescriptions={columns.reduce<Record<string, string>>((acc, c) => {
                            if (c.description) acc[c.name] = c.description;
                            return acc;
                        }, {})}
                    />
                ) : (
                    <Typography sx={{ fontSize: textVar.sm, color: 'text.disabled', fontStyle: 'italic', py: 2, textAlign: 'center' }}>
                        {t('connectorPreview.noPreviewAvailable', { defaultValue: 'No preview available' })}
                    </Typography>
                )}
            </Box>

            {/* Footer — load buttons (hidden when loading is driven externally) */}
            </Box>
            {!hideLoadActions && (
            <Box sx={dockActions ? loadActionRowSx : { mt: 1, pt: 1, flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 1,
                borderTop: '1px solid', borderColor: 'divider', bgcolor: 'background.paper' }}>
                {alreadyLoaded ? (
                    <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: dockActions ? 'center' : undefined, gap: 0.5 }}>
                        <Button
                            variant="outlined" size="small" disabled
                            startIcon={<CheckIcon sx={{ fontSize: iconVar.sm }} />}
                            sx={{
                                textTransform: 'none', fontSize: textVar.sm, px: 2, height: 30,
                                color: 'success.main', borderColor: 'success.main',
                                '&.Mui-disabled': { color: 'success.main', borderColor: 'success.main', opacity: 0.8 },
                            }}
                        >
                            {t('connectorPreview.loaded', { defaultValue: 'Loaded' })}
                        </Button>
                        {onUnload && (
                            <Button
                                variant="text" size="small" onClick={onUnload}
                                sx={{
                                    textTransform: 'none', fontSize: textVar.sm, px: 1, minWidth: 0, height: 28, color: 'text.secondary',
                                    '&:hover': { color: 'error.main', backgroundColor: 'rgba(211,47,47,0.04)' },
                                }}
                            >
                                {t('connectorPreview.unload', { defaultValue: 'Unload' })}
                            </Button>
                        )}
                    </Box>
                ) : (
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
                        {!dockActions && <Box sx={{ flex: 1 }} />}
                        <LoadButton loading={isLoading} onClick={() => onLoad?.()}
                            label={loadLabel || t('connectorPreview.loadTable', { defaultValue: 'Load Table' })} />
                    </Box>
                )}
            </Box>
            )}
        </Box>
    );
};

export default ConnectorTablePreview;
