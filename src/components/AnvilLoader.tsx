// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import React, { useEffect, useState } from 'react';
import { Box, LinearProgress, SxProps, Theme, Typography } from '@mui/material';
import { keyframes } from '@mui/system';
import { weight } from '../app/tokens';

const ROWS = 3;
const COLS = 12;
const CYCLE_MS = 120;

const fadeIn = keyframes`
  0%   { opacity: 0; transform: translateY(4px); }
  100% { opacity: 1; transform: translateY(0); }
`;

const pulse = keyframes`
  0%, 100% { opacity: 0.4; }
  50%      { opacity: 1; }
`;

function BinaryGrid() {
    const [grid, setGrid] = useState<number[][]>(() =>
        Array.from({ length: ROWS }, () =>
            Array.from({ length: COLS }, () => Math.round(Math.random()))
        )
    );

    useEffect(() => {
        const id = setInterval(() => {
            setGrid(prev =>
                prev.map(row =>
                    row.map(cell =>
                        Math.random() < 0.3 ? (cell === 0 ? 1 : 0) : cell
                    )
                )
            );
        }, CYCLE_MS);
        return () => clearInterval(id);
    }, []);

    return (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: '2px', fontFamily: '"Courier New", monospace' }}>
            {grid.map((row, r) => (
                <Box key={r} sx={{ display: 'flex', gap: '3px', justifyContent: 'center' }}>
                    {row.map((cell, c) => (
                        <Box
                            key={`${r}-${c}`}
                            sx={{
                                width: 14,
                                height: 20,
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                fontSize: '0.75rem',
                                fontWeight: weight(500),
                                color: cell === 1 ? 'primary.main' : 'text.disabled',
                                opacity: cell === 1 ? 0.9 : 0.25,
                                transition: 'opacity 0.2s ease, color 0.2s ease',
                                animation: `${fadeIn} 0.3s ease-out`,
                            }}
                        >
                            {cell}
                        </Box>
                    ))}
                </Box>
            ))}
        </Box>
    );
}

export interface AnvilLoaderProps {
    /** Override container height. Defaults to `'100vh'` (full-screen). */
    height?: string | number;
    /** Optional text shown below the binary grid. When omitted no text is rendered. */
    label?: React.ReactNode;
    /** Optional control shown beside the loading label. */
    action?: React.ReactNode;
    /** How much is done, 0 to 1, when known; shown as a bar under the label. */
    progress?: number;
    /** Extra sx applied to the outermost container. */
    sx?: SxProps<Theme>;
}

export function AnvilLoader({ height = '100vh', label, action, progress, sx }: AnvilLoaderProps) {
    return (
        <Box sx={{
            display: 'flex', flexDirection: 'column', alignItems: 'center',
            justifyContent: 'center', height, gap: 3,
            userSelect: 'none',
            ...sx as any,
        }}>
            <BinaryGrid />
            {(label !== undefined || action !== undefined) && (
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
                    {label !== undefined && (
                        <Typography
                            variant="body2"
                            sx={{
                                color: 'text.secondary',
                                fontFamily: '"Courier New", monospace',
                                letterSpacing: 3,
                                fontSize: '0.75rem',
                                fontWeight: weight(400),
                                animation: `${pulse} 2.5s ease-in-out infinite`,
                                textTransform: 'uppercase',
                            }}
                        >
                            {label}
                        </Typography>
                    )}
                    {action}
                </Box>
            )}
            {progress !== undefined && (
                <LinearProgress
                    variant="determinate"
                    value={Math.round(Math.min(1, Math.max(0, progress)) * 100)}
                    aria-label={typeof label === 'string' ? label : undefined}
                    sx={{ width: 240, maxWidth: '80%', height: 3, borderRadius: 1.5 }}
                />
            )}
        </Box>
    );
}
