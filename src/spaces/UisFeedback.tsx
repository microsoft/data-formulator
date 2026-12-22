// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import React, { useState } from 'react';
import { useSelector } from 'react-redux';
import { Box, ButtonBase, IconButton, Paper, Popper, ClickAwayListener } from '@mui/material';
import FeedbackOutlinedIcon from '@mui/icons-material/FeedbackOutlined';
import CloseIcon from '@mui/icons-material/Close';
import type { DataFormulatorState } from '../app/dfSlice';
import { textVar } from '../app/layout';
import { paper, weight } from '../app/tokens';

// The UIS space's feedback form (Tally) in a small panel above a button floating at the bottom right, beside the
// system messages button. The form is Tally's embed page in a frame, loaded only once the panel is opened.

const UIS_SPACE = 'unesco';
const FORM = 'KplLXz';
// The form's own title repeats the panel's header.
const FORM_EMBED = `https://tally.so/embed/${FORM}?alignLeft=1&hideTitle=1&transparentBackground=1`;
const PANEL = { width: 380, height: 500 };
// Tally's text is sized for a full page; scaled down it matches the app's.
const FORM_SCALE = 0.85;

export const UisFeedbackButton: React.FC = () => {
    const spaceId = useSelector((state: DataFormulatorState) => state.serverConfig.SPACE?.id);
    const [anchor, setAnchor] = useState<HTMLElement | null>(null);
    if (spaceId !== UIS_SPACE) return null;
    return <>
        <ButtonBase data-space-feedback onClick={event => setAnchor(anchor ? null : event.currentTarget)} aria-expanded={!!anchor} sx={{
            // Left of the system messages button (MessageSnackbar: 30px square, 16px from the corner), matching it.
            position: 'fixed', bottom: 16, right: 56, zIndex: 10, height: 30, px: 1.25, gap: 0.75,
            borderRadius: 15, border: '1px solid', borderColor: 'grey.400', backgroundColor: paper(),
            boxShadow: '0 0 6px rgba(0,0,0,0.1)', color: 'text.secondary',
            fontFamily: 'inherit', fontSize: textVar.sm, lineHeight: 1,
            transition: 'color 0.2s ease, border-color 0.2s ease',
            '&:hover': { color: 'text.primary', borderColor: 'grey.600' },
        }}>
            <FeedbackOutlinedIcon sx={{ fontSize: 16 }} />
            Feedback
        </ButtonBase>
        <Popper open={!!anchor} anchorEl={anchor} placement="top-end" sx={{ zIndex: 1300 }}
            modifiers={[{ name: 'offset', options: { offset: [0, 8] } }]}>
            <ClickAwayListener onClickAway={event => { if (!anchor?.contains(event.target as Node)) setAnchor(null); }}>
                <Paper elevation={6} role="dialog" aria-label="Feedback" sx={{ width: PANEL.width, maxWidth: 'calc(100vw - 32px)',
                    height: PANEL.height, maxHeight: 'calc(100vh - 80px)', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, pl: 2, pr: 1, py: 1,
                        borderBottom: '1px solid', borderColor: 'divider' }}>
                        <Box sx={{ flex: 1, fontSize: textVar.md, fontWeight: weight(500) }}>Feedback on UIS Data Formulator</Box>
                        <IconButton size="small" onClick={() => setAnchor(null)} aria-label="Close"
                            sx={{ p: 0.5, color: 'text.secondary', '&:hover': { color: 'text.primary' } }}>
                            <CloseIcon sx={{ fontSize: 18 }} />
                        </IconButton>
                    </Box>
                    {/* The form's own side margins are tiny (alignLeft), so the panel gives it room. */}
                    <Box sx={{ flex: 1, minHeight: 0, display: 'flex', pl: 2, pr: 0.5, pt: 1.5 }}>
                        <Box sx={{ flex: 1, minHeight: 0, overflow: 'hidden', position: 'relative' }}>
                            <Box component="iframe" src={FORM_EMBED} title="Feedback form" sx={{
                                position: 'absolute', top: 0, left: 0, border: 0,
                                width: `${100 / FORM_SCALE}%`, height: `${100 / FORM_SCALE}%`,
                                transform: `scale(${FORM_SCALE})`, transformOrigin: 'top left',
                            }} />
                        </Box>
                    </Box>
                </Paper>
            </ClickAwayListener>
        </Popper>
    </>;
};
