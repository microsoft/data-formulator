/**
 * Slice-level tests for the identity migration gate.
 *
 * While the anonymous-to-signed-in migration prompt is unresolved, the
 * `identityMigrationPending` flag blocks model connects and agent runs
 * (enforced in ModelSelectionDialog and SimpleChartRecBox), so a connect
 * and its first use land under one identity. The flag is transient: it
 * starts false, is blacklisted from persistence, and a session reset
 * (the migration finish) clears it.
 */
import { describe, expect, it } from "vitest";

import { dataFormulatorReducer, dfActions } from "../../../../src/app/dfSlice";

describe("identityMigrationPending gate flag", () => {
    it("starts false and toggles with setIdentityMigrationPending", () => {
        let state = dataFormulatorReducer(undefined, { type: "@@init" } as any);
        expect(state.identityMigrationPending).toBe(false);

        state = dataFormulatorReducer(state, dfActions.setIdentityMigrationPending(true));
        expect(state.identityMigrationPending).toBe(true);

        state = dataFormulatorReducer(state, dfActions.setIdentityMigrationPending(false));
        expect(state.identityMigrationPending).toBe(false);
    });

    it("is cleared by resetState while models and selection are preserved", () => {
        let state = dataFormulatorReducer(undefined, { type: "@@init" } as any);
        state = dataFormulatorReducer(state, dfActions.addModel({
            id: "model-1", endpoint: "github_copilot", model: "gpt-test",
        } as any));
        state = dataFormulatorReducer(state, dfActions.selectModel("model-1"));
        state = dataFormulatorReducer(state, dfActions.setIdentityMigrationPending(true));
        expect(state.identityMigrationPending).toBe(true);

        state = dataFormulatorReducer(state, dfActions.resetState());
        expect(state.identityMigrationPending).toBe(false);
        expect(state.models.map((m: any) => m.id)).toContain("model-1");
        expect(state.selectedModelId).toBe("model-1");
    });
});
