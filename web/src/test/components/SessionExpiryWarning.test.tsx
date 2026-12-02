import { afterEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SessionExpiryWarning } from "../../components/SessionExpiryWarning.tsx";

afterEach(() => vi.unstubAllGlobals());

it("pede permissão ao clicar, notifica quando o prazo se aproxima e fecha o aviso quando a atividade é retomada", async () => {
  const requestPermission = vi.fn().mockResolvedValue("granted");
  const close = vi.fn();
  const showNotification = vi.fn().mockResolvedValue(undefined);
  const getNotifications = vi.fn().mockResolvedValue([{ close }]);
  const registration = { showNotification, getNotifications };
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("Notification", { permission: "default", requestPermission });
  vi.stubGlobal("navigator", {
    serviceWorker: {
      register: vi.fn().mockResolvedValue(registration),
      ready: Promise.resolve(registration),
    },
  });

  const { rerender } = render(<SessionExpiryWarning sessionId="session-id" expiring={false} />);
  expect(requestPermission).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Ativar avisos do navegador" }));
  await waitFor(() => expect(screen.queryByRole("button")).not.toBeInTheDocument());
  expect(requestPermission).toHaveBeenCalledTimes(1);
  expect(showNotification).not.toHaveBeenCalled();

  rerender(<SessionExpiryWarning sessionId="session-id" expiring />);
  await waitFor(() => expect(showNotification).toHaveBeenCalledTimes(1));
  expect(showNotification).toHaveBeenCalledWith(
    "A sessão será encerrada em breve",
    expect.objectContaining({ body: expect.stringContaining("2 minutos"), tag: "session-expiry-session-id" }),
  );

  rerender(<SessionExpiryWarning sessionId="session-id" expiring={false} />);
  await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
});
