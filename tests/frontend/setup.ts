import '@testing-library/jest-dom/vitest';
import { configure } from '@testing-library/react';

// Node 25+ ships a built-in Web Storage global: localStorage exists on
// the global object but is unusable without --localstorage-file (its
// getter returns undefined). Vitest does not populate the storage
// globals from the jsdom window in this version, so the broken Node
// global is what test code sees, and anything that touches
// localStorage at import time (for example dfSlice's initial state)
// throws before any test runs. When the ambient storage is missing or
// unusable, install the in-memory Storage below so tests get the same
// contract on every Node version. Where the ambient storage works
// (the pinned Node 22 toolchain included), this is a no-op.
export class MemoryStorage implements Storage {
    private items = new Map<string, string>();

    constructor() {
        // Entries are exposed as own enumerable properties through the
        // proxy, because code in this repo enumerates them with
        // Object.keys(localStorage) — but they are stored out-of-band
        // in the Map, so an entry named like a Storage member
        // ('length', 'clear', …) can neither shadow a method nor trip
        // the length getter, matching real Storage behavior.
        return new Proxy(this, {
            get(target, prop, receiver) {
                if (typeof prop === 'string' && !(prop in target) && target.items.has(prop)) {
                    return target.items.get(prop);
                }
                return Reflect.get(target, prop, receiver);
            },
            ownKeys(target) {
                return [...target.items.keys()];
            },
            getOwnPropertyDescriptor(target, prop) {
                if (typeof prop === 'string' && target.items.has(prop)) {
                    return {
                        value: target.items.get(prop),
                        writable: true,
                        enumerable: true,
                        configurable: true,
                    };
                }
                return Reflect.getOwnPropertyDescriptor(target, prop);
            },
        });
    }

    get length(): number {
        return this.items.size;
    }

    clear(): void {
        this.items.clear();
    }

    getItem(key: string): string | null {
        const normalized = String(key);
        return this.items.has(normalized) ? this.items.get(normalized)! : null;
    }

    key(index: number): string | null {
        return [...this.items.keys()][index] ?? null;
    }

    removeItem(key: string): void {
        this.items.delete(String(key));
    }

    setItem(key: string, value: string): void {
        this.items.set(String(key), String(value));
    }
}

function storageIsUsable(storage: unknown): boolean {
    try {
        const candidate = storage as Storage | undefined;
        if (!candidate || typeof candidate.getItem !== 'function') {
            return false;
        }
        const probe = '__df_storage_probe__';
        candidate.setItem(probe, '1');
        candidate.removeItem(probe);
        return true;
    } catch {
        return false;
    }
}

for (const name of ['localStorage', 'sessionStorage'] as const) {
    if (!storageIsUsable(globalThis[name])) {
        Object.defineProperty(globalThis, name, {
            value: new MemoryStorage(),
            configurable: true,
            writable: true,
        });
    }
}

// The full suite runs test files in parallel on every core, which can make a render several times slower than
// it is alone. Waits (findBy…, waitFor) get room to finish rather than failing at the 1 s default.
configure({ asyncUtilTimeout: 5000 });
