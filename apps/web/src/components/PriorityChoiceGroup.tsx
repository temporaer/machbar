import { useStrings } from "../lib/strings";

export function PriorityChoiceGroup({ value, disabled, onChange }: {
  value: number | null;
  disabled: boolean;
  onChange: (priority: number | null) => void;
}) {
  const strings = useStrings();
  return (
    <div className="choice-group" role="group" aria-label={strings.priority}>
      {[null, 1, 2, 3, 4, 5].map(priority => (
        <button
          key={priority ?? "none"}
          type="button"
          className="choice-chip"
          aria-pressed={value === priority}
          disabled={disabled}
          onClick={() => onChange(priority)}
        >
          {priority === null ? strings.none
            : priority === 1 ? `1 – ${strings.priorityHighest}`
            : priority === 5 ? `5 – ${strings.priorityLowest}`
            : String(priority)}
        </button>
      ))}
    </div>
  );
}
