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

interface CriticalAttentionCounts {
  overdue: number;
  today: number;
  overdueProject: number;
  todayProject: number;
  important: number;
  incoming: number;
  declined: number;
}

function criticalAttentionBody(value: string, locale: "de" | "en"): string {
  let counts: CriticalAttentionCounts;
  try {
    counts = JSON.parse(value) as CriticalAttentionCounts;
  } catch {
    return locale === "de"
      ? "Öffne Heute für aktuelle wichtige Aufgaben."
      : "Open Today to review current important work.";
  }
  const categories = locale === "de"
    ? [
        [counts.overdue, "überfällige Aufgabe", "überfällige Aufgaben"],
        [counts.today, "heute fällige Aufgabe", "heute fällige Aufgaben"],
        [counts.overdueProject, "überfällige Projektdeadline", "überfällige Projektdeadlines"],
        [counts.todayProject, "heute fällige Projektdeadline", "heute fällige Projektdeadlines"],
        [counts.important, "wichtige Deadline in Kürze", "wichtige Deadlines in Kürze"],
        [counts.incoming, "unbeantwortete Übergabe", "unbeantwortete Übergaben"],
        [counts.declined, "abgelehnte Übergabe braucht Aufmerksamkeit", "abgelehnte Übergaben brauchen Aufmerksamkeit"],
      ] as const
    : [
        [counts.overdue, "overdue task", "overdue tasks"],
        [counts.today, "task due today", "tasks due today"],
        [counts.overdueProject, "overdue project deadline", "overdue project deadlines"],
        [counts.todayProject, "project deadline due today", "project deadlines due today"],
        [counts.important, "important upcoming deadline", "important upcoming deadlines"],
        [counts.incoming, "unanswered handoff", "unanswered handoffs"],
        [counts.declined, "declined handoff needs attention", "declined handoffs need attention"],
      ] as const;
  const details = categories
    .filter(([count]) => count > 0)
    .map(([count, singular, plural]) => `${count} ${count === 1 ? singular : plural}`)
    .join(", ");
  const total = categories.reduce((sum, [count]) => sum + Math.max(0, count), 0);
  if (total === 0) {
    return locale === "de"
      ? "Öffne Heute für aktuelle wichtige Aufgaben."
      : "Open Today to review current important work.";
  }
  if (locale === "de") {
    return `${total} ${total === 1 ? "Ding braucht" : "Dinge brauchen"} deine Aufmerksamkeit: ${details}.`;
  }
  return `${total} ${total === 1 ? "item needs" : "items need"} your attention: ${details}.`;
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
      critical_attention_batch: {
        title: "Machbar: wichtige Aufmerksamkeit",
        body: (_actor, counts) => criticalAttentionBody(counts, "de"),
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
      critical_attention_batch: {
        title: "Machbar: important attention",
        body: (_actor, counts) => criticalAttentionBody(counts, "en"),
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
