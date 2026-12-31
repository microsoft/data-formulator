// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * ResizeHandle — a draggable edge that lets users resize a panel.
 *
 * Usage:
 *   <ResizeHandle
 *       direction="horizontal"
 *       onResize={(delta) => setWidth(prev => clamp(prev + delta, MIN, MAX))}
 *   />
 *
 * The handle is a transparent strip centred on the panel's edge. Near it, the
 * whole edge lights up (after a short pause, so passing over it doesn't flash)
 * and the cursor changes; while dragging the edge stays lit. It captures the
 * pointer on drag start so the resize continues when the pointer leaves it.
 */

import React, { useCallback, useRef, useState } from 'react';
import { Box } from '@mui/material';

export interface ResizeHandleProps {
    /** 'horizontal' = left/right resize, 'vertical' = top/bottom resize */
    direction: 'horizontal' | 'vertical';
    /** Called continuously during drag with the pixel delta since last call */
    onResize: (delta: number) => void;
    /** Called once when drag ends */
    onResizeEnd?: () => void;
    /** Total thickness of the hit-target area, centred on the edge (default 8) */
    thickness?: number;
    /** Minimum pixels of movement before resize begins (default 4, prevents accidental drags) */
    deadZone?: number;
}

export const ResizeHandle: React.FC<ResizeHandleProps> = ({
    direction,
    onResize,
    onResizeEnd,
    thickness = 8,
    deadZone = 4,
}) => {
    const [dragging, setDragging] = useState(false);
    const lastPos = useRef(0);
    const startPos = useRef(0);
    const activated = useRef(false);

    const handlePointerDown = useCallback((e: React.PointerEvent) => {
        e.preventDefault();
        e.stopPropagation();
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
        const pos = direction === 'horizontal' ? e.clientX : e.clientY;
        startPos.current = pos;
        lastPos.current = pos;
        activated.current = false;
        setDragging(true);
    }, [direction]);

    const handlePointerMove = useCallback((e: React.PointerEvent) => {
        if (!e.buttons) return;
        const current = direction === 'horizontal' ? e.clientX : e.clientY;

        if (!activated.current) {
            if (Math.abs(current - startPos.current) < deadZone) return;
            activated.current = true;
            lastPos.current = current;
        }

        const delta = current - lastPos.current;
        if (delta !== 0) {
            lastPos.current = current;
            onResize(delta);
        }
    }, [direction, onResize, deadZone]);

    const handlePointerUp = useCallback(() => {
        if (activated.current) onResizeEnd?.();
        activated.current = false;
        setDragging(false);
    }, [onResizeEnd]);

    const isHorizontal = direction === 'horizontal';

    return (
        <Box
            data-dragging={dragging || undefined}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            sx={{
                position: 'absolute',
                ...(isHorizontal
                    ? { top: 0, bottom: 0, right: -thickness / 2, width: thickness, cursor: 'col-resize' }
                    : { left: 0, right: 0, bottom: -thickness / 2, height: thickness, cursor: 'row-resize' }),
                zIndex: 2,
                touchAction: 'none',
                // The whole edge, drawn over the panel's border.
                '&::after': {
                    content: '""',
                    position: 'absolute',
                    ...(isHorizontal
                        ? { top: 0, bottom: 0, left: '50%', width: 2, transform: 'translateX(-50%)' }
                        : { left: 0, right: 0, top: '50%', height: 2, transform: 'translateY(-50%)' }),
                    bgcolor: 'primary.main',
                    opacity: 0,
                    transition: 'opacity 0.15s',
                },
                '&:hover::after': { opacity: 0.6, transitionDelay: '0.2s' },
                '&[data-dragging]::after': { opacity: 1, transitionDelay: '0s' },
            }}
        />
    );
};
