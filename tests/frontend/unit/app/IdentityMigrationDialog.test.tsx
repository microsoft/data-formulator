/**
 * Scenario tests for IdentityMigrationDialog.
 *
 * Covers the user journey: anonymous user logs in via SSO, sees the
 * migration prompt, and chooses either "Start Fresh" or "Import Data".
 *
 * Key behavioral requirements:
 * - "Start Fresh" deletes the anonymous workspaces via cleanup-anonymous
 *   (declining the import must not leave them to prompt again)
 * - "Start Fresh" must NOT show "Importing workspaces…"
 * - "Import Data" calls the migrate endpoint and shows progress
 * - Finishing (either choice) resets only session-scoped state via
 *   dfActions.resetState; it must NOT purge the persisted store, which
 *   also holds the user's models and selected model
 */
import React from "react";
import "@testing-library/jest-dom/vitest";
import { describe, it, expect, vi, beforeEach, type Mock } from "vitest";
import { render, screen, waitFor, act, fireEvent } from "@testing-library/react";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockFetchWithIdentity = vi.fn();
const mockDispatch = vi.fn();
const mockFlush = vi.fn(async () => {});

vi.mock("../../../../src/app/utils", () => ({
    fetchWithIdentity: (...args: any[]) => mockFetchWithIdentity(...args),
    getUrls: () => ({ SESSION_LIST: "/api/sessions/list" }),
}));

vi.mock("../../../../src/app/store", () => ({
    default: { dispatch: (...args: any[]) => mockDispatch(...args), getState: () => ({}) },
    persistor: { flush: () => mockFlush() },
}));

vi.mock("../../../../src/app/dfSlice", () => ({
    dfActions: { resetState: () => ({ type: "dataFormulatorSlice/resetState" }) },
}));

vi.mock("react-i18next", () => ({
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
        return jsonResponse({ status: "success", data: {} });
    });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    // Prevent actual navigation
    Object.defineProperty(window, "location", {
        writable: true,
        value: { href: "/" },
    });
});

describe("Anonymous user logs in and sees migration dialog", () => {

    it("shows the dialog when anonymous workspaces exist", async () => {
        setupAnonymousWorkspaces(3);
        const onDone = vi.fn();

        render(<IdentityMigrationDialog oldBrowserId="abc-123" onDone={onDone} />);

        await waitFor(() => {
            expect(screen.getByText("Import Previous Data?")).toBeInTheDocument();
        });
        expect(screen.getByText(/You have 3 workspace/)).toBeInTheDocument();
        expect(screen.getByText("Import Data")).toBeInTheDocument();
        expect(screen.getByText("Start Fresh")).toBeInTheDocument();
    });

    it("auto-closes when no anonymous workspaces exist", async () => {
        setupAnonymousWorkspaces(0);
        const onDone = vi.fn();

        render(<IdentityMigrationDialog oldBrowserId="abc-123" onDone={onDone} />);

        await waitFor(() => {
            expect(onDone).toHaveBeenCalled();
        });
    });
});

describe("User clicks 'Start Fresh'", () => {

    it("calls cleanup-anonymous (declined data does not prompt again)", async () => {
        setupAnonymousWorkspaces(2);

        render(<IdentityMigrationDialog oldBrowserId="abc-123" onDone={vi.fn()} />);

        await waitFor(() => {
            expect(screen.getByText("Start Fresh")).toBeInTheDocument();
        });

        await act(async () => {
            fireEvent.click(screen.getByText("Start Fresh"));
        });

        const calls = mockFetchWithIdentity.mock.calls.map((c: any[]) => c[0]);
        expect(calls).toContainEqual(
            expect.stringContaining("cleanup-anonymous"),
        );
    });

    it("resets session state instead of purging the persisted store", async () => {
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
        expect(mockDispatch).toHaveBeenCalledWith(
            { type: "dataFormulatorSlice/resetState" },
        );
        expect(mockFlush).toHaveBeenCalled();
    });

    it("does NOT call migrate endpoint", async () => {
        setupAnonymousWorkspaces(2);

        render(<IdentityMigrationDialog oldBrowserId="abc-123" onDone={vi.fn()} />);

        await waitFor(() => {
            expect(screen.getByText("Start Fresh")).toBeInTheDocument();
        });

        await act(async () => {
            fireEvent.click(screen.getByText("Start Fresh"));
        });

        const calls = mockFetchWithIdentity.mock.calls.map((c: any[]) => c[0]);
        expect(calls).not.toContainEqual(
            expect.stringContaining("/api/sessions/migrate"),
        );
    });

    it("navigates to home page", async () => {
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
    });
});

describe("User clicks 'Import Data'", () => {

    it("calls migrate endpoint and shows importing state", async () => {
        setupAnonymousWorkspaces(2);
        let resolveMigrate!: (v: Response) => void;
        mockFetchWithIdentity.mockImplementation(async (url: string) => {
            if (url.includes("/api/sessions/list")) {
                return jsonResponse({
                    status: "success",
                    data: { sessions: [{ id: "ws-0" }, { id: "ws-1" }] },
                });
            }
            if (url.includes("/api/sessions/migrate")) {
                return new Promise<Response>((resolve) => {
                    resolveMigrate = resolve;
                });
            }
            return jsonResponse({ status: "success", data: {} });
        });

        render(<IdentityMigrationDialog oldBrowserId="abc-123" onDone={vi.fn()} />);

        await waitFor(() => {
            expect(screen.getByText("Import Data")).toBeInTheDocument();
        });

        await act(async () => {
            fireEvent.click(screen.getByText("Import Data"));
        });

        await waitFor(() => {
            expect(screen.getByText("Importing workspaces…")).toBeInTheDocument();
        });

        await act(async () => {
            resolveMigrate(jsonResponse({ status: "success", data: { moved: ["ws-0", "ws-1"] } }));
        });

        await waitFor(() => {
            expect(screen.getByText(/Imported 2 workspace/)).toBeInTheDocument();
        });
    });
});
