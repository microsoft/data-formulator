// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * An MCP proposal stored on a thread turn, from before MCP setup was a `.mcp.json` setup file (design-docs/82).
 * Old threads still show what it proposed and whether it was applied; MCP servers are managed in Tools.
 */

import React from 'react';
import { Box, Button, Typography } from '@mui/material';
import ExtensionOutlinedIcon from '@mui/icons-material/ExtensionOutlined';
import CheckIcon from '@mui/icons-material/Check';
import { useTranslation } from 'react-i18next';
import { textVar } from '../app/layout';
import { requestToolsDialog } from '../app/toolsSettings';
import type { McpFormArtifact, TextTurn } from './ComponentType';
import { weight } from '../app/tokens';

export const mcpFormDone = (mcp: McpFormArtifact['mcp']) =>
    mcp.add.every(item => item.addedId) && (!!mcp.applied || (!mcp.changes.length && !mcp.mode));

/** What the canvas shows for an MCP proposal turn: a short summary; MCP servers are managed in Tools. */
export const McpFormSummary = ({ form }: { turn: TextTurn; form: McpFormArtifact }) => {
    const { t } = useTranslation();
    const done = mcpFormDone(form.mcp);
    return <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, p: 2, border: '1px solid', borderColor: 'divider', borderRadius: 1.5 }}>
        <ExtensionOutlinedIcon sx={{ fontSize: 18, color: 'text.secondary' }} />
        <Box sx={{ flex: 1, minWidth: 0 }}>
            <Typography sx={{ fontSize: textVar.sm, fontWeight: weight(600), overflowWrap: 'anywhere' }}>{form.title}</Typography>
            <Typography sx={{ fontSize: textVar.xs, color: 'text.secondary', display: 'flex', alignItems: 'center', gap: 0.5 }}>
                {done && <CheckIcon sx={{ fontSize: 14, color: 'success.main' }} />}
                {done ? t('mcp.form.done', { defaultValue: 'Done. Manage it in Tools.' }) : t('setupFile.legacyForm')}
            </Typography>
        </Box>
        <Button size="small" onClick={() => requestToolsDialog()} sx={{ textTransform: 'none', flexShrink: 0 }}>
            {t('mcp.form.openTools', { defaultValue: 'Open Tools' })}
        </Button>
    </Box>;
};
