// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import React from 'react';
import { Button } from '@mui/material';
import FeedbackOutlinedIcon from '@mui/icons-material/FeedbackOutlined';
import { textVar } from '../app/layout';
import type { SpaceConfig } from './types';

// A space's feedback form (profile `feedback`), a Tally popup. Tally's script loads on the first click only, so
// visitors who never give feedback never reach tally.so.

const TALLY_SCRIPT = 'https://tally.so/widgets/embed.js';

declare global {
    interface Window {
        Tally?: { openPopup: (formId: string, options?: Record<string, unknown>) => void };
    }
}

let tallyScript: Promise<void> | null = null;

const loadTally = () => {
    if (window.Tally) return Promise.resolve();
    tallyScript ??= new Promise<void>((resolve, reject) => {
        const script = document.createElement('script');
        script.src = TALLY_SCRIPT;
        script.async = true;
        script.onload = () => resolve();
        script.onerror = () => {
            script.remove();
            tallyScript = null;
            reject(new Error('Tally could not be loaded'));
        };
        document.head.appendChild(script);
    });
    return tallyScript;
};

/** Opens the Tally form as a popup; its own page in a new tab if Tally's script cannot load. */
const openFeedback = (formId: string) => {
    const fallback = () => window.open(`https://tally.so/r/${encodeURIComponent(formId)}`, '_blank', 'noopener,noreferrer');
    loadTally()
        .then(() => window.Tally ? window.Tally.openPopup(formId, { emoji: { text: '👋', animation: 'wave' } }) : fallback())
        .catch(fallback);
};

export const FeedbackButton: React.FC<{ feedback: NonNullable<SpaceConfig['feedback']> }> = ({ feedback }) =>
    <Button size="small" color="inherit" onClick={() => openFeedback(feedback.tally)}
        startIcon={<FeedbackOutlinedIcon sx={{ fontSize: '16px !important' }} />}
        sx={{ textTransform: 'none', fontSize: textVar.sm, color: 'text.secondary', minWidth: 0, px: 1, whiteSpace: 'nowrap',
            '&:hover': { color: 'text.primary' } }}>
        {feedback.label}
    </Button>;
