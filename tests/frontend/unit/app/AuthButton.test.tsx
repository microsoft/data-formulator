/**
 * Scenario tests for AuthButton sign-in / sign-out behavior.
 *
 * Covers the regression case where a backend OIDC user signs out on a shared
 * browser: DF must clear the backend session and immediately fall back to the
 * anonymous browser identity in persisted frontend state.
 *
 * Also covers the Azure EasyAuth ("transparent") mode: anonymous visitors
 * get a "Sign In" button that navigates to the platform login endpoint,
 * signed-in users get a sign-out control that navigates to the platform
 * logout endpoint, and with no auth provider (local/desktop) the button
 * renders nothing.
 */
import React from "react";
import "@testing-library/jest-dom/vitest";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
    dispatch: vi.fn(),
    flush: vi.fn(async () => {}),
    getAuthInfo: vi.fn(),
    getUserManager: vi.fn(),
    getBrowserId: vi.fn(() => "browser-123"),
    identity: {
        type: "user",
        id: "alice",
        displayName: "Alice",
    } as { type: string; id: string; displayName?: string },
}));

vi.mock("react-redux", () => ({
    useDispatch: () => mocks.dispatch,
    useSelector: (selector: any) => selector({
        identity: mocks.identity,
    }),
}));

vi.mock("../../../../src/app/store", () => ({
    persistor: {
        flush: () => mocks.flush(),
    },
}));

vi.mock("../../../../src/app/oidcConfig", () => ({
    getAuthInfo: () => mocks.getAuthInfo(),
    getUserManager: () => mocks.getUserManager(),
}));

vi.mock("../../../../src/app/identity", () => ({
    getBrowserId: () => mocks.getBrowserId(),
}));

vi.mock("react-i18next", () => ({
    initReactI18next: {
        type: "3rdParty",
        init: vi.fn(),
    },
    useTranslation: () => ({
        t: (key: string) => ({
            "auth.signOut": "Sign out",
            "auth.signIn": "Sign In",
            "auth.ssoDescription": "Single sign-on",
            "auth.ssoLogin": "SSO Login",
        }[key] ?? key),
    }),
}));

import { AuthButton } from "../../../../src/app/AuthButton";
import { dfActions } from "../../../../src/app/dfSlice";

beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();

    mocks.identity = {
        type: "user",
        id: "alice",
        displayName: "Alice",
    };
    mocks.getAuthInfo.mockResolvedValue({
        action: "backend",
        logout_url: "/api/auth/oidc/logout",
    });
    mocks.getUserManager.mockResolvedValue(null);

    globalThis.fetch = vi.fn(async () => new Response(
        JSON.stringify({ status: "success", data: {} }),
        { status: 200, headers: { "Content-Type": "application/json" } },
    ));

    Object.defineProperty(window, "location", {
        writable: true,
        value: { href: "/workspace", pathname: "/workspace", search: "" },
    });
});

describe("AuthButton backend logout", () => {
    it("clears backend session and switches persisted identity to browser", async () => {
        render(<AuthButton />);

        await waitFor(() => {
            expect(screen.getByText("Alice")).toBeInTheDocument();
        });

        await waitFor(() => {
            expect(screen.getByRole("button", { name: "Sign out" })).toBeInTheDocument();
        });

        fireEvent.click(screen.getByRole("button", { name: "Sign out" }));

        await waitFor(() => {
            const [url, options] = (globalThis.fetch as any).mock.calls[0];
            expect(url).toBe("/api/auth/oidc/logout");
            expect(options.method).toBe("POST");
            expect(options.headers).toBeInstanceOf(Headers);
        });
        expect(mocks.dispatch).toHaveBeenCalledWith(
            dfActions.setIdentity({ type: "browser", id: "browser-123" }),
        );
        expect(localStorage.getItem("df_identity_type")).toBe("browser");
        expect(localStorage.getItem("df_browser_id")).toBe("browser-123");
        expect(mocks.flush).toHaveBeenCalledOnce();
        expect(window.location.href).toBe("/");
    });
});

describe("AuthButton Azure EasyAuth (transparent) mode", () => {
    beforeEach(() => {
        mocks.getAuthInfo.mockResolvedValue({
            action: "transparent",
            label: "Azure App Service Authentication",
            login_url: "/.auth/login/aad",
            logout_url: "/.auth/logout",
        });
        mocks.getUserManager.mockResolvedValue(null);
    });

    it("shows a Sign In button for anonymous visitors that navigates to the platform login endpoint", async () => {
        mocks.identity = { type: "browser", id: "browser-123" };

        render(<AuthButton />);

        // The MUI Tooltip overrides the button's accessible name with the
        // tooltip text, so locate it by its visible label instead.
        const label = await screen.findByText("Sign In");
        fireEvent.click(label.closest("button")!);

        expect(window.location.href).toBe(
            "/.auth/login/aad?post_login_redirect_uri=%2Fworkspace",
        );
    });

    it("shows the signed-in user and a Sign out control that navigates to the platform logout endpoint", async () => {
        render(<AuthButton />);

        await waitFor(() => {
            expect(screen.getByText("Alice")).toBeInTheDocument();
        });

        const button = await screen.findByRole("button", { name: "Sign out" });
        fireEvent.click(button);

        expect(window.location.href).toBe(
            "/.auth/logout?post_logout_redirect_uri=%2F",
        );
        // Platform sign-out must not touch the backend OIDC session endpoint
        // or rewrite the persisted identity; the platform owns the session.
        expect(globalThis.fetch).not.toHaveBeenCalled();
        expect(mocks.dispatch).not.toHaveBeenCalled();
    });
});

describe("AuthButton with no auth provider (local/desktop)", () => {
    beforeEach(() => {
        mocks.getAuthInfo.mockResolvedValue({ action: "none" });
        mocks.getUserManager.mockResolvedValue(null);
    });

    it("renders nothing for an anonymous browser identity", async () => {
        mocks.identity = { type: "browser", id: "browser-123" };

        const { container } = render(<AuthButton />);

        await waitFor(() => {
            expect(mocks.getAuthInfo).toHaveBeenCalled();
        });
        expect(screen.queryByRole("button")).not.toBeInTheDocument();
        expect(container).toBeEmptyDOMElement();
    });

    it("renders nothing for a local identity", async () => {
        mocks.identity = { type: "local", id: "local-user" };

        const { container } = render(<AuthButton />);

        await waitFor(() => {
            expect(mocks.getAuthInfo).toHaveBeenCalled();
        });
        expect(screen.queryByRole("button")).not.toBeInTheDocument();
        expect(container).toBeEmptyDOMElement();
    });
});
