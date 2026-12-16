import { afterEach, describe, expect, it, vi } from "vitest";

import {
    safeStorageGet,
    safeStorageRemove,
    safeStorageSet,
} from "../../../../src/app/identity";

describe("safeStorage helpers", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("round-trips through working storage", () => {
        safeStorageSet("df_test_key", "value");
        expect(safeStorageGet("df_test_key")).toBe("value");
        safeStorageRemove("df_test_key");
        expect(safeStorageGet("df_test_key")).toBeNull();
    });

    it("never throws when storage throws", () => {
        const boom = () => {
            throw new Error("storage unavailable");
        };
        vi.spyOn(Storage.prototype, "getItem").mockImplementation(boom);
        vi.spyOn(Storage.prototype, "setItem").mockImplementation(boom);
        vi.spyOn(Storage.prototype, "removeItem").mockImplementation(boom);

        expect(safeStorageGet("df_test_key")).toBeNull();
        expect(() => safeStorageSet("df_test_key", "value")).not.toThrow();
        expect(() => safeStorageRemove("df_test_key")).not.toThrow();
    });
});
