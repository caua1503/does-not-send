import { AlertCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "./ui/Button.tsx";

const title = "A sessão será encerrada em breve";
const message =
  "Se o anfitrião não reconectar, a sessão será encerrada em até 2 minutos e os arquivos serão apagados.";

export function HostReconnectWarning({
  sessionId,
  expiring,
}: {
  sessionId: string;
  expiring: boolean;
}) {
  const [permission, setPermission] = useState(() =>
    window.isSecureContext && typeof Notification !== "undefined"
      ? Notification.permission
      : "unsupported",
  );

  useEffect(() => {
    if (!expiring || permission !== "granted") return;
    const tag = `host-reconnect-${sessionId}`;
    const options = { body: message, tag, data: { path: window.location.pathname } };
    let cancelled = false;
    let closeNotification: (() => void) | undefined;

    async function notify() {
      try {
        if ("serviceWorker" in navigator) {
          await navigator.serviceWorker.register("/session-notifications.js");
          const registration = await navigator.serviceWorker.ready;
          if (cancelled) return;
          await registration.showNotification(title, options);
          closeNotification = () => {
            void registration.getNotifications({ tag }).then((notifications) => {
              notifications.forEach((notification) => notification.close());
            }).catch(() => {});
          };
          if (cancelled) closeNotification();
          return;
        }
      } catch {
        // Some browsers can still show a page notification.
      }
      if (cancelled) return;
      try {
        const notification = new Notification(title, options);
        notification.onclick = () => window.focus();
        closeNotification = () => notification.close();
      } catch {
        // The warning stays visible in the session.
      }
    }

    void notify();
    return () => {
      cancelled = true;
      closeNotification?.();
    };
  }, [expiring, permission, sessionId]);

  async function enableNotifications() {
    try {
      setPermission(await Notification.requestPermission());
    } catch {
      setPermission("unsupported");
    }
  }

  return (
    <>
      {permission === "default" && (
        <div className="flex justify-end px-4 py-1">
          <Button variant="ghost" size="sm" onClick={() => void enableNotifications()}>
            Ativar avisos do navegador
          </Button>
        </div>
      )}
      {expiring && (
        <div
          role="status"
          className="flex items-center justify-center gap-2 bg-amber-500/10 border-b border-amber-500/20 px-4 py-2 text-xs font-medium text-amber-700 dark:text-amber-400"
        >
          <AlertCircle size={14} className="shrink-0" aria-hidden="true" />
          <span>{message}</span>
        </div>
      )}
    </>
  );
}
