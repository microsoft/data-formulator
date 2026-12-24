import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AgentChatInput, activeMention } from '../../../../src/views/AgentChatInput';

describe('AgentChatInput with an IME', () => {
    it('sends on Enter, but not on the Enter that confirms a composition', () => {
        const onSend = vi.fn();
        render(<AgentChatInput value="안녕하세요" onChange={() => {}} images={[]} onImagesChange={() => {}}
            onSend={onSend} placeholder="Ask" />);
        const input = screen.getByPlaceholderText('Ask');

        fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
        // Safari sends the confirming Enter after compositionend, as keyCode 229.
        fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
        expect(onSend).not.toHaveBeenCalled();

        fireEvent.keyDown(input, { key: 'Enter' });
        expect(onSend).toHaveBeenCalledTimes(1);
    });
});

describe('AgentChatInput @ mentions', () => {
    const sources = [
        { id: 'seattle', label: 'Seattle Open Data' },
        { id: 'kusto', label: 'Kusto' },
        { id: 'sql', label: 'SQL Server', detail: 'not connected' },
    ];

    it('finds the @ being typed, allowing spaces only while a name still matches', () => {
        expect(activeMention('compare @Sea', sources)).toEqual({ start: 8, query: 'Sea' });
        expect(activeMention('@Seattle Open', sources)).toEqual({ start: 0, query: 'Seattle Open' });
        expect(activeMention('@Seattle Open Data and more', sources)).toBeNull();
        expect(activeMention('mail me@host', sources)).toBeNull();
        expect(activeMention('no mention here', sources)).toBeNull();
    });

    it('offers matches in the given order, then inserts the picked name and keeps Enter from sending', () => {
        const Harness = () => {
            const [value, setValue] = React.useState('');
            return <AgentChatInput value={value} onChange={setValue} images={[]} onImagesChange={() => {}}
                onSend={onSend} placeholder="Ask" mentionOptions={sources} mentionLabel="Data sources" mentionEmptyText="No sources match" />;
        };
        const onSend = vi.fn();
        render(<Harness />);
        const input = screen.getByPlaceholderText('Ask') as HTMLTextAreaElement;
        fireEvent.focus(input);
        fireEvent.change(input, { target: { value: 'look in @' } });
        const menu = screen.getByRole('menu', { name: 'Data sources' });
        expect(within(menu).getAllByRole('menuitem').map(item => item.textContent))
            .toEqual(['@Seattle Open Data', '@Kusto', '@SQL Servernot connected']);

        fireEvent.change(input, { target: { value: 'look in @s' } });
        expect(within(menu).getAllByRole('menuitem').map(item => item.textContent))
            .toEqual(['@Seattle Open Data', '@SQL Servernot connected', '@Kusto']);
        fireEvent.keyDown(input, { key: 'ArrowDown' });
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(input.value).toBe('look in @SQL Server ');
        expect(onSend).not.toHaveBeenCalled();

        fireEvent.change(input, { target: { value: 'look in @zzz' } });
        expect(screen.getByText('No sources match')).toBeInTheDocument();
    });
});
