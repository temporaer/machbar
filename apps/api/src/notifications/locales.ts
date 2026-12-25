import type {
  NotificationKind,
  PushLocale,
  PushNotificationAction,
} from "@machbar/shared";

interface NotificationCopy {
  title: string;
  body: (actorName: string | null, entityTitle: string) => string;
}

interface NotificationCatalog {
  notifications: Record<NotificationKind, NotificationCopy>;
  test: {
    title: string;
    body: string;
  };
  actions: Record<PushNotificationAction, string>;
}

const catalogs: Record<PushLocale, NotificationCatalog> = {
  de: {
    notifications: {
      task_assigned: {
        title: "Jetzt machbar",
        body: (actor, title) =>
          actor
            ? `${actor} hat dir „${title}“ zugewiesen.`
            : `Dir wurde „${title}“ zugewiesen.`,
      },
      project_assigned: {
        title: "Jetzt machbar",
        body: (actor, title) =>
          actor
            ? `${actor} hat dir das Projekt „${title}“ zugewiesen.`
            : `Dir wurde das Projekt „${title}“ zugewiesen.`,
      },
      task_reminder: {
        title: "Jetzt machbar",
        body: (_actor, title) => `Erinnerung: ${title}`,
      },
      context_entered: {
        title: "Hier machbar",
        body: (_actor, title) => title,
      },
      responsibility_handoff_batch: {
        title: "Machbar: Übergabe offen",
        body: (_actor, count) => count === "1" ? "Eine Zuständigkeitsübergabe wartet seit über 24 Stunden auf deine Antwort." : `${count} Zuständigkeitsübergaben warten seit über 24 Stunden auf deine Antwort.`,
      },
    },
    test: {
      title: "Machbar",
      body: "Benachrichtigungen funktionieren auf diesem Gerät.",
    },
    actions: {
      today: "Heute",
      open: "Öffnen",
      complete: "Erledigt",
    },
  },
  en: {
    notifications: {
      task_assigned: {
        title: "Ready to do",
        body: (actor, title) =>
          actor
            ? `${actor} assigned “${title}” to you.`
            : `“${title}” was assigned to you.`,
      },
      project_assigned: {
        title: "Ready to do",
        body: (actor, title) =>
          actor
            ? `${actor} assigned the project “${title}” to you.`
            : `The project “${title}” was assigned to you.`,
      },
      task_reminder: {
        title: "Ready to do",
        body: (_actor, title) => `Reminder: ${title}`,
      },
      context_entered: {
        title: "Available here",
        body: (_actor, title) => title,
      },
      responsibility_handoff_batch: {
        title: "Machbar: Handoff waiting",
        body: (_actor, count) => count === "1" ? "A responsibility handoff has been waiting for your response for over 24 hours." : `${count} responsibility handoffs have been waiting for your response for over 24 hours.`,
      },
    },
    test: {
      title: "Machbar",
      body: "Notifications are working on this device.",
    },
    actions: {
      today: "Today",
      open: "Open",
      complete: "Done",
    },
  },
};

export function notificationCatalog(locale: PushLocale): NotificationCatalog {
  return catalogs[locale];
}
