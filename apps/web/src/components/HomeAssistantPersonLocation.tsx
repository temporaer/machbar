import type { HomeAssistantPerson } from "@machbar/shared";
import { useLocale } from "../lib/locale";
import { useStrings } from "../lib/strings";

export function HomeAssistantPersonLocation({
  person,
  stale,
  showObservedAt = false,
}: {
  person: HomeAssistantPerson;
  stale: boolean;
  showObservedAt?: boolean;
}) {
  const strings = useStrings();
  const { locale } = useLocale();
  const locations = person.contexts.filter(
    (context) => context.kind === undefined || context.kind === "zone",
  );
  const location =
    person.state === "unknown"
      ? strings.homeAssistantLocationUnknown
      : locations.length === 0
        ? strings.homeAssistantNoKnownLocation
        : (stale
            ? strings.homeAssistantLastKnownLocation
            : strings.homeAssistantCurrentLocation)(
            locations.map((context) => context.name).join(", "),
          );

  return (
    <small className="text-muted">
      {location}
      {showObservedAt ? (
        <>
          {" · "}
          {strings.homeAssistantObservedAt(
            new Date(person.observedAt).toLocaleString(locale),
          )}
        </>
      ) : null}
    </small>
  );
}
