/**
 * Persistence test for IdentityMigrationDialog against the REAL store.
 *
 * Regression: finishing the migration prompt used to purge the whole
 * persisted Redux store. The user's account connection survived in the
 * server-side credential vault, but its model vanished from the client
 * model list and the selection was lost, so the model had to be selected
 * again after every sign-in prompt, whether the user imported or not.
 *
 * Seeds the real store with a model, a selection, and session state,
 * runs both dialog exits, and asserts the model and the selection
 * survive while the session state is cleared.
 */
import React from "react";
import "@testing-library/jest-dom/vitest";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, act, fireEvent } from "@testing-library/react";

// ---------------------------------------------------------------------------
// Mocks (network + i18n only; the store and slice stay real)
// ---------------------------------------------------------------------------

const mockFetchWithIdentity = vi.fn();

vi.mock("../../../../src/app/utils", () => ({
    fetchWithIdentity: (...args: any[]) => mockFetchWithIdentity(...args),
    getUrls: () => ({ SESSION_LIST: "/api/sessions/list" }),
}));

vi.mock("react-i18next", () => ({
    // The real dfSlice pulls in src/i18n, which registers this plugin.
    initReactI18next: { type: "3rdParty", init: () => {} },
    useTranslation: () => ({
        t: (key: string, opts?: any) => {
            const map: Record<string, string> = {
                "auth.migration.title": "Import Previous Data?",
                "auth.migration.description": `You have ${opts?.count ?? 0} workspace(s).`,
                "auth.migration.importButton": "Import Data",
                "auth.migration.freshButton": "Start Fresh",
                "auth.migration.importing": "Importing workspaces…",
                "auth.migration.success": `Imported ${opts?.count ?? 0} workspace(s).`,
                "auth.migration.failed": `Failed: ${opts?.message ?? ""}`,
            };
            return map[key] ?? key;
        },
    }),
}));

import { IdentityMigrationDialog } from "../../../../src/app/IdentityMigrationDialog";
import store from "../../../../src/app/store";
import { dfActions } from "../../../../src/app/dfSlice";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function jsonResponse(body: any, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
    });
}

function setupAnonymousWorkspaces(count: number) {
    mockFetchWithIdentity.mockImplementation(async (url: string) => {
        if (url.includes("/api/sessions/list")) {
            return jsonResponse({
                status: "success",
                data: { sessions: Array.from({ length: count }, (_, i) => ({ id: `ws-${i}` })) },
            });
        }
        if (url.includes("/api/sessions/migrate")) {
            return jsonResponse({
                status: "success",
                data: { moved: Array.from({ length: count }, (_, i) => `ws-${i}`) },
            });
        }
        return jsonResponse({ status: "success", data: {} });
    });
}

const MODEL = {
    id: "model-1",
    endpoint: "github_copilot",
    model: "gpt-test",
    connection_id: "github_copilot",
} as any;

function seedStore() {
    const state = store.getState() as any;
    for (const m of [...state.models]) {
        store.dispatch(dfActions.removeModel(m.id));
    }
    store.dispatch(dfActions.resetState());
    store.dispatch(dfActions.addModel(MODEL));
    store.dispatch(dfActions.selectModel("model-1"));
    store.dispatch(dfActions.setActiveWorkspace({ id: "ws-anon", displayName: "Anon session" } as any));
}

function expectModelKeptSessionCleared() {
    const state = store.getState() as any;
    expect(state.models.map((m: any) => m.id)).toContain("model-1");
    expect(state.selectedModelId).toBe("model-1");
    expect(state.activeWorkspace).toBeNull();
}

beforeEach(async () => {
    vi.clearAllMocks();
    localStorage.clear();
    Object.defineProperty(window, "location", {
        writable: true,
        value: { href: "/start" },
    });
    // Let the persisted store finish rehydrating before seeding.
    await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
    });
    seedStore();
    expect((store.getState() as any).activeWorkspace?.id).toBe("ws-anon");
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Migration finish preserves models and selection (real store)", () => {

    it("Start Fresh: model and selection survive, session state cleared", async () => {
        setupAnonymousWorkspaces(2);

        render(<IdentityMigrationDialog oldBrowserId="abc-123" onDone={vi.fn()} />);

        await waitFor(() => {
            expect(screen.getByText("Start Fresh")).toBeInTheDocument();
        });

        await act(async () => {
            fireEvent.click(screen.getByText("Start Fresh"));
        });

        await waitFor(() => {
            expect(window.location.href).toBe("/");
        });
        expectModelKeptSessionCleared();
    });

    it("Import Data: model and selection survive, session state cleared", async () => {
        setupAnonymousWorkspaces(2);

        render(<IdentityMigrationDialog oldBrowserId="abc-123" onDone={vi.fn()} />);

        await waitFor(() => {
            expect(screen.getByText("Import Data")).toBeInTheDocument();
        });

        await act(async () => {
            fireEvent.click(screen.getByText("Import Data"));
        });

        await waitFor(() => {
            expect(screen.getByText(/Imported 2 workspace/)).toBeInTheDocument();
        });

        // finishMigration runs after the success message delay (1200 ms).
        await waitFor(() => {
            expect(window.location.href).toBe("/");
        }, { timeout: 4000 });
        expectModelKeptSessionCleared();
    });
});
