import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ConnectorTablePreview } from '../../../../src/components/ConnectorTablePreview';

vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, params?: Record<string, any>) => {
            const map: Record<string, string> = {
                'connectorPreview.sourceMetadata': 'Source metadata',
                'connectorPreview.noSourceMetadata': 'No source metadata',
                'connectorPreview.metadataStatus.synced': 'Synced',
                'connectorPreview.columnsCount': 'columns',
                'connectorPreview.colName': 'Column',
                'connectorPreview.colType': 'Type',
                'connectorPreview.colDesc': 'Description',
            };
            return map[key] ?? params?.defaultValue ?? key;
        },
    }),
}));

describe('ConnectorTablePreview source metadata', () => {
    const baseProps = {
        displayName: 'orders',
        columns: [
            { name: 'order_id', type: 'NUMERIC', description: 'Primary order key', verbose_name: '订单编号' },
            { name: 'region', type: 'STRING' },
            { name: 'total', type: 'NUMERIC', description: 'Sum of line items', expression: 'SUM(line_items.amount)' },
        ],
        sampleRows: [{ order_id: 1, region: 'US', total: 42 }],
        rowCount: 1,
        loading: false,
        alreadyLoaded: false,
        onLoad: vi.fn(),
    };

    it('uses a centered track for empty previews and an inline status over retained rows', () => {
        const view = render(<ConnectorTablePreview {...baseProps} loading sampleRows={[]} />);
        expect(screen.getByText('Loading preview...').closest('[role="status"]')?.querySelector('.MuiLinearProgress-root')).not.toBeNull();
        expect(screen.getByRole('progressbar', { name: 'Loading preview...' })).toBeDefined();
        view.rerender(<ConnectorTablePreview {...baseProps} loading />);
        expect(screen.getByText('US')).toBeDefined();
        expect(screen.getByRole('status', { name: 'Refreshing preview...' }).querySelector('.MuiCircularProgress-root')).not.toBeNull();
        expect(screen.queryByRole('progressbar', { name: 'Loading preview...' })).toBeNull();
    });

    it('shows the source table description directly', () => {
        render(
            <ConnectorTablePreview
                {...baseProps}
                tableDescription="Orders from the warehouse"
            />,
        );

        expect(screen.getByText('Orders from the warehouse')).toBeDefined();
        expect(screen.queryByText('Source metadata')).toBeNull();
    });

    it.each([undefined, 50])('renders up to the preview limit (%s)', previewRowLimit => {
        const limit = previewRowLimit ?? 10;
        const rows = Array.from({ length: limit }, (_, index) => ({ value: `sample-${index + 1}` }));
        render(<ConnectorTablePreview
            {...baseProps}
            columns={[{ name: 'value', type: 'STRING' }]}
            sampleRows={[...rows, { value: 'beyond-limit' }]}
            rowCount={null}
            previewRowLimit={previewRowLimit}
        />);

        expect(screen.getByText(`sample-${limit}`)).toBeDefined();
        expect(screen.queryByText('beyond-limit')).toBeNull();
    });

    it('shows progress and disables the load action while loading', () => {
        render(<ConnectorTablePreview {...baseProps} loading />);

        const loadButton = screen.getByRole('button', { name: 'Loading...' });
        expect(loadButton.hasAttribute('disabled')).toBe(true);
        expect(screen.getByRole('progressbar')).toBeDefined();
    });
});
