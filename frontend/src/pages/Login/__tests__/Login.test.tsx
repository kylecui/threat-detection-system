import { StrictMode } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigationType } from "react-router-dom";
import { beforeEach, describe, expect, test, vi } from "vitest";
import LoginPage from "../index";

const mocks = vi.hoisted(() => ({ warning: vi.fn() }));

vi.mock("antd", async (importOriginal) => {
  const antd = await importOriginal<typeof import("antd")>();
  return { ...antd, notification: { ...antd.notification, warning: mocks.warning } };
});

vi.mock("@/services/api", () => ({
  default: { get: vi.fn().mockResolvedValue({ data: { bootstrapRequired: false } }) },
}));

vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ login: vi.fn() }) }));

function RouteProbe() {
  const { pathname, search, hash } = useLocation();
  const historyAction = useNavigationType();
  return <output data-testid="route" data-history-action={historyAction}>{pathname + search + hash}</output>;
}

function renderLogin(url: string) {
  return render(
    <StrictMode>
      <MemoryRouter initialEntries={[url]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <LoginPage />
        <RouteProbe />
      </MemoryRouter>
    </StrictMode>,
  );
}

async function waitForLoginReady() {
  await waitFor(() => expect(screen.getByRole("main")).toHaveAttribute("data-app-ready", "true"));
}

describe("Login session expiry notice", () => {
  beforeEach(() => {
    mocks.warning.mockClear();
  });

  test.each([
    ["session_expired", "login.sessionExpired"],
    ["idle_timeout", "login.idleTimeout"],
  ])("shows one %s warning in StrictMode and replaces only the expiry parameter", async (reason, message) => {
    const cleanUrl = "/login?next=%2Foverview&filter=a&filter=b#signin";
    const login = renderLogin(`/login?next=%2Foverview&reason=${reason}&filter=a&filter=b#signin`);
    await waitForLoginReady();

    const route = screen.getByTestId("route");
    expect(route.textContent).toBe(cleanUrl);
    expect(route).toHaveAttribute("data-history-action", "REPLACE");
    expect(mocks.warning).toHaveBeenCalledExactlyOnceWith({
      key: "session-expired",
      placement: "topRight",
      duration: 4,
      message,
    });
    expect(login.container.querySelector("form .ant-alert-warning")).toBeNull();

    login.unmount();
    renderLogin(cleanUrl);
    await waitForLoginReady();
    expect(mocks.warning).toHaveBeenCalledOnce();
  });

  test("leaves unrelated reason parameters intact", async () => {
    const url = "/login?reason=signed_out&next=%2Foverview";
    renderLogin(url);
    await waitForLoginReady();

    expect(screen.getByTestId("route").textContent).toBe(url);
    expect(mocks.warning).not.toHaveBeenCalled();
  });
});
