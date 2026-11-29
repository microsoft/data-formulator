import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AgentChatInput } from '../../../../src/views/AgentChatInput';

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
