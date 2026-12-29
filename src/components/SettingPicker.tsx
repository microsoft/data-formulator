// Top-level settings choices as macOS System Settings draws them (Appearance,
// Text size): every option visible at once, a preview above a label, picked
// with one click. Finer choices (palettes, chart themes) stay dropdowns.

import React from 'react';
import { Box, ButtonBase, Tooltip, Typography } from '@mui/material';

import { iconVar, textVar } from '../app/layout';
import { ink } from '../app/tokens';
import StarRoundedIcon from '@mui/icons-material/StarRounded';

export interface SettingOption<T extends string> {
    value: T;
    label: string;
    preview: React.ReactNode;
    /** Longer explanation, shown on hover. */
    description?: string;
}

interface PickerProps<T extends string> {
    title: string;
    value: T;
    options: SettingOption<T>[];
    onChange: (value: T) => void;
    hint?: React.ReactNode;
}

const titleId = (title: string) => `setting-${title.replace(/\W+/g, '-').toLowerCase()}`;

const SettingHeader: React.FC<{ title: string }> = ({ title }) => (
    <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1, mb: 1 }}>
        <Typography id={titleId(title)} sx={{ fontSize: textVar.md, fontWeight: 500 }}>{title}</Typography>
    </Box>
);

const SettingHint: React.FC<{ hint?: React.ReactNode }> = ({ hint }) => hint
    ? <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.75 }}>{hint}</Typography>
    : null;

/** Arrow keys move the choice, as in a native radio group. */
const arrowKeys = <T extends string>(options: SettingOption<T>[], value: T, onChange: (v: T) => void) =>
    (event: React.KeyboardEvent) => {
        const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1
            : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0;
        if (!step) return;
        event.preventDefault();
        const index = options.findIndex(o => o.value === value);
        const next = options[(index + step + options.length) % options.length];
        onChange(next.value);
        const group = event.currentTarget as HTMLElement;
        requestAnimationFrame(() => group.querySelector<HTMLElement>('[aria-checked="true"]')?.focus());
    };

export function SettingTiles<T extends string>({
    title, value, options, onChange, hint, tileWidth = 72, previewHeight = 46,
}: PickerProps<T> & { tileWidth?: number; previewHeight?: number }) {
    return (
        <Box>
            <SettingHeader title={title} />
            <Box role="radiogroup" aria-labelledby={titleId(title)} onKeyDown={arrowKeys(options, value, onChange)}
                sx={{ display: 'grid', gridTemplateColumns: `repeat(auto-fill, minmax(${tileWidth}px, 1fr))`, gap: 1.25 }}>
                {options.map(option => {
                    const selected = option.value === value;
                    const tile = (
                        <ButtonBase key={option.value} role="radio" aria-checked={selected} aria-label={option.label}
                            tabIndex={selected ? 0 : -1} onClick={() => onChange(option.value)} disableRipple
                            sx={{
                                display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-start', gap: 0.5, minWidth: 0,
                                borderRadius: 1.5,
                                '&.Mui-focusVisible .setting-preview': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: 2 },
                            }}>
                            <Box className="setting-preview" sx={{
                                width: '100%', height: previewHeight, borderRadius: 1.5, overflow: 'hidden',
                                display: 'flex', alignItems: 'center', justifyContent: 'center',
                                border: '1px solid', borderColor: ink(0.14),
                                boxShadow: theme => selected ? `0 0 0 2px ${theme.palette.primary.main}` : 'none',
                                transition: 'box-shadow 120ms',
                                '&:hover': selected ? undefined : { borderColor: ink(0.3) },
                            }}>
                                {option.preview}
                            </Box>
                            <Typography component="span" sx={{
                                fontSize: textVar.xs, maxWidth: '100%', textAlign: 'center', lineHeight: 1.25, overflowWrap: 'break-word',
                                display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden',
                                color: selected ? 'text.primary' : 'text.secondary', fontWeight: selected ? 600 : 400,
                            }}>
                                {option.label}
                            </Typography>
                        </ButtonBase>
                    );
                    return option.description
                        ? <Tooltip key={option.value} title={option.description} enterDelay={600}>{tile}</Tooltip>
                        : tile;
                })}
            </Box>
            <SettingHint hint={hint} />
        </Box>
    );
}

/**
 * A macOS grouped list: a titled, outlined card of rows, each a label on the
 * left and a compact control on the right.
 */
export const SettingGroup: React.FC<{ title?: string; children: React.ReactNode }> = ({ title, children }) => (
    <Box>
        {title && <SettingHeader title={title} />}
        <Box sx={{
            border: '1px solid', borderColor: ink(0.12), borderRadius: 2, px: 1.5,
            '& > :not(:last-child)': { borderBottom: '1px solid', borderColor: ink(0.08) },
        }}>
            {children}
        </Box>
    </Box>
);

export const SettingRow: React.FC<{
    label: string;
    hint?: string;
    /** Replaces the hint, in red, while the value is invalid. */
    error?: string;
    /** Put the control under the label, full width (for pill lists). */
    stacked?: boolean;
    children: React.ReactNode;
}> = ({ label, hint, error, stacked, children }) => (
    <Box sx={{ display: 'flex', flexDirection: stacked ? 'column' : 'row', alignItems: stacked ? 'stretch' : 'center', gap: stacked ? 1 : 2, py: 1.25 }}>
        <Box sx={{ flex: 1, minWidth: 0 }}>
            <Typography sx={{ fontSize: textVar.md, '&::first-letter': { textTransform: 'uppercase' } }}>{label}</Typography>
            {(error || hint) && (
                <Typography sx={{ fontSize: textVar.xs, color: error ? 'error.main' : 'text.secondary', mt: 0.25, lineHeight: 1.35 }}>
                    {error || hint}
                </Typography>
            )}
        </Box>
        {stacked ? children : <Box sx={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 0.75 }}>{children}</Box>}
    </Box>
);

/** Many small named choices (chart themes): wrapping pills, one click each. */
export function SettingPills<T extends string>({ label, value, options, onChange, disabled }: {
    label: string;
    value: T;
    options: { value: T; label: string; icon?: React.ReactNode; description?: string }[];
    onChange: (value: T) => void;
    disabled?: boolean;
}) {
    return (
        <Box role="radiogroup" aria-label={label} aria-disabled={disabled || undefined}
            onKeyDown={arrowKeys(options.map(o => ({ ...o, preview: null })), value, onChange)}
            sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75 }}>
            {options.map(option => {
                const selected = option.value === value;
                return (
                    <ButtonBase key={option.value} role="radio" aria-checked={selected} aria-label={option.label}
                        tabIndex={selected || (!value && option === options[0]) ? 0 : -1}
                        title={option.description} onClick={() => onChange(option.value)} disableRipple disabled={disabled}
                        sx={{
                            display: 'inline-flex', alignItems: 'center', gap: 0.5, height: 24, px: 1, borderRadius: 12,
                            fontSize: textVar.xs, whiteSpace: 'nowrap',
                            border: '1px solid', borderColor: selected ? 'primary.main' : ink(0.14),
                            color: selected ? 'primary.main' : 'text.primary', fontWeight: selected ? 600 : 400,
                            bgcolor: theme => selected ? `${theme.palette.primary.main}14` : 'transparent',
                            '&:hover': selected ? undefined : { borderColor: ink(0.3) },
                            '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: 1 },
                            '&.Mui-disabled': { opacity: selected ? 1 : 0.5 },
                        }}>
                        {option.icon}
                        {option.label}
                    </ButtonBase>
                );
            })}
        </Box>
    );
}

/**
 * A few big first-step choices (how to connect a model): one full-width card
 * per row, each an optional icon, a title, a plain-language line on what it means and
 * an optional footer under it (the provider marks).
 */
export function SettingCards<T extends string>({ label, value, options, onChange, disabled }: {
    label: string;
    value: T | '';
    /** `badge` marks a recommended choice with a small corner star; its text is the star's label. */
    options: { value: T; title: string; description: string; icon?: React.ReactNode; badge?: string; footer?: React.ReactNode }[];
    onChange: (value: T) => void;
    disabled?: boolean;
}) {
    const id = React.useId();
    return (
        <Box role="radiogroup" aria-label={label}
            // Choosing a card moves on to the next step, so arrows only move focus; Enter or Space chooses.
            onKeyDown={event => {
                const step = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1
                    : event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 0;
                const cards = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(':scope > [role="radio"]'));
                const index = cards.indexOf(event.target as HTMLElement);
                if (!step || index < 0) return;
                event.preventDefault();
                cards[(index + step + cards.length) % cards.length].focus();
            }}
            sx={{ display: 'grid', gap: 1 }}>
            {options.map((option, index) => {
                const selected = option.value === value;
                return (
                    // A div, not a button: its footer may hold its own buttons (provider chips).
                    <Box key={option.value} role="radio" aria-checked={selected} aria-disabled={disabled || undefined}
                        aria-labelledby={`${id}-${index}-title`} aria-describedby={`${id}-${index}-description`}
                        tabIndex={disabled ? -1 : selected || (!value && index === 0) ? 0 : -1}
                        onClick={() => !disabled && onChange(option.value)}
                        onKeyDown={event => {
                            if (disabled || event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
                            event.preventDefault();
                            onChange(option.value);
                        }}
                        sx={{
                            cursor: disabled ? 'default' : 'pointer',
                            position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'flex-start', textAlign: 'left', gap: 1.5,
                            px: 1.75, py: 1.25, borderRadius: 2, border: '1px solid', borderColor: selected ? 'primary.main' : ink(0.14),
                            boxShadow: theme => selected ? `0 0 0 1px ${theme.palette.primary.main}` : 'none',
                            bgcolor: theme => selected ? `${theme.palette.primary.main}0d` : 'transparent',
                            '&:hover': selected ? undefined : { borderColor: ink(0.3) },
                            '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: 2 },
                            ...(disabled && { opacity: selected ? 1 : 0.5, pointerEvents: 'none' }),
                        }}>
                        {option.icon && <Box sx={{ display: 'flex', color: selected ? 'primary.main' : 'text.secondary' }}>{option.icon}</Box>}
                        <Box sx={{ flex: 1, minWidth: 0 }}>
                            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
                                <Typography component="span" id={`${id}-${index}-title`} sx={{ fontSize: textVar.md, fontWeight: 600, color: selected ? 'primary.main' : 'text.primary' }}>
                                    {option.title}
                                </Typography>
                            </Box>
                            <Typography component="span" id={`${id}-${index}-description`} sx={{ display: 'block', fontSize: textVar.xs, color: 'text.secondary', lineHeight: 1.4, mt: 0.25 }}>
                                {option.description}
                            </Typography>
                            {option.footer && <Box sx={{ mt: 0.75 }}>{option.footer}</Box>}
                        </Box>
                        {option.badge && <Box component="span" role="img" aria-label={option.badge} title={option.badge}
                            sx={{ position: 'absolute', top: 6, right: 8, display: 'flex', color: '#f2b01e' }}>
                            <StarRoundedIcon sx={{ fontSize: iconVar.sm }} />
                        </Box>}
                    </Box>
                );
            })}
        </Box>
    );
}
