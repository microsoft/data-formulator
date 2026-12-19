// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it } from 'vitest';

import { MemoryStorage } from '../setup';

// The setup shim installs MemoryStorage wherever the ambient Web
// Storage is unusable (Node 25+, where Node's own localStorage global
// shadows the test environment's). These tests pin the Storage
// contract repo code relies on, including the parts a naive
// object-backed double gets wrong.
describe('MemoryStorage (test setup shim)', () => {
    it('round-trips values and reports length and keys in insertion order', () => {
        const storage = new MemoryStorage();
        storage.setItem('df-live:https://example.test/a', '1');
        storage.setItem('df_selected_model', 'm');

        expect(storage.getItem('df_selected_model')).toBe('m');
        expect(storage.getItem('missing')).toBeNull();
        expect(storage.length).toBe(2);
        expect(storage.key(0)).toBe('df-live:https://example.test/a');
        expect(storage.key(1)).toBe('df_selected_model');
        expect(storage.key(2)).toBeNull();

        storage.removeItem('df_selected_model');
        expect(storage.length).toBe(1);
        storage.clear();
        expect(storage.length).toBe(0);
    });

    it('exposes entries to Object.keys, as liveDataPick cache eviction relies on', () => {
        const storage = new MemoryStorage();
        storage.setItem('df-live:https://example.test/a', '1');
        storage.setItem('df-live:https://example.test/b', '2');

        expect(Object.keys(storage).sort()).toEqual([
            'df-live:https://example.test/a',
            'df-live:https://example.test/b',
        ]);
        expect((storage as Record<string, unknown>)['df-live:https://example.test/a']).toBe('1');
    });

    it('stores entries named like Storage members without breaking the members', () => {
        const storage = new MemoryStorage();
        storage.setItem('length', '5');
        storage.setItem('clear', 'x');

        expect(storage.getItem('length')).toBe('5');
        expect(storage.getItem('clear')).toBe('x');
        expect(storage.length).toBe(2);
        expect(typeof storage.clear).toBe('function');

        storage.clear();
        expect(storage.length).toBe(0);
        expect(storage.getItem('clear')).toBeNull();
    });
});
