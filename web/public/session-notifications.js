self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
      const session = windows.find(
        (client) => new URL(client.url).pathname === event.notification.data?.path,
      );
      return session?.focus();
    }),
  );
});
