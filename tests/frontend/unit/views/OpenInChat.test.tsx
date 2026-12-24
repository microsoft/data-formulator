import React from 'react';
import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import { expect, it, vi } from 'vitest';
import { dataFormulatorReducer, dfActions } from '../../../../src/app/dfSlice';
import { ExplanationPanel, FailedDraftPanel } from '../../../../src/views/AgentPausePanel';
import { ConversationCanvas } from '../../../../src/views/ConversationCanvas';
import type { TextTurn } from '../../../../src/components/ComponentType';

it('offers to open a long answer in the chat view', () => {
    const onOpen = vi.fn();
    const { rerender } = render(<ExplanationPanel content="A long answer" onClose={() => {}} onOpen={onOpen} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open in chat' }));
    expect(onOpen).toHaveBeenCalled();
    rerender(<ExplanationPanel content="Still writing" onClose={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Open in chat' })).toBeNull();
});

it('offers retry without a separate chat action for a stopped run', () => {
    const onRetry = vi.fn();
    render(<FailedDraftPanel prompt="Find outages" error="Stopped" onClose={() => {}} onRetry={onRetry} />);
    expect(screen.queryByRole('button', { name: 'Open in chat' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledOnce();
});

it('shows intermediate output from the stopped draft without repeating a command already on its message', () => {
    const store = configureStore({ reducer: dataFormulatorReducer });
    store.dispatch(dfActions.addTextTurn({ kind: 'text', id: 'step', displayId: 'step', textKind: 'explain',
        parentNodeId: 'conversation-root:test', content: '', createdAt: 1,
        executions: [{ id: 'cmd', argv: ['pwd'], cwd: '.', purpose: 'Check directory', status: 'completed' }] }));
    store.dispatch(dfActions.createDraftNode({ id: 'run', displayId: 'run', parentNodeId: 'step', parentTableId: 'step',
        source: [], interaction: [], actionId: 'run' }));
    store.dispatch(dfActions.updateDraftRunningPlan({ draftId: 'run', plan: 'Old progress', progressSteps: [
        { id: 'one', kind: 'tool', label: 'Check directory', executionId: 'cmd', status: 'completed' },
        { id: 'two', kind: 'tool', label: 'Read page', toolCallId: 'browser', status: 'completed' },
    ], toolCalls: [{ id: 'browser', tool: 'mcp_call', status: 'completed', args: { purpose: 'Read page', server: 'Edge' },
        output: 'Found 12 records' }] }));
    store.dispatch(dfActions.updateDeriveStatus({ nodeId: 'run', status: 'interrupted' }));
    render(<Provider store={store}><ConversationCanvas textTurnId="thread-step" nodeIds={['step', 'run']} /></Provider>);
    expect(screen.getAllByText('Check directory')).toHaveLength(1);
    fireEvent.click(screen.getByText('Read page · Edge'));
    expect(screen.getByText('Found 12 records')).toBeVisible();
});

it('brings the opened message into view in the chat', () => {
    const store = configureStore({ reducer: dataFormulatorReducer });
    const turn = (id: string, extra: Partial<TextTurn>) => store.dispatch(dfActions.addTextTurn({ kind: 'text', id, displayId: id,
        textKind: 'explain', content: '', createdAt: 1, ...extra } as TextTurn));
    turn('ask', { prompt: 'Find papers' });
    turn('answer', { content: 'Here are the papers', parentNodeId: 'ask' });
    const scrolled: string[] = [];
    const previous = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) { scrolled.push(this.getAttribute('data-conversation-entry') || ''); };
    render(<Provider store={store}><ConversationCanvas textTurnId="thread-ask" nodeIds={['ask', 'answer']} anchorId="answer" /></Provider>);
    expect(screen.getByText('Here are the papers')).toBeInTheDocument();
    expect(scrolled).toEqual(['answer']);
    HTMLElement.prototype.scrollIntoView = previous;
});
