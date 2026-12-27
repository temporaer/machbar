import { describe, expect, it } from "vitest";
import { de } from "../i18n/de";
import { en } from "../i18n/en";
import { ApiError } from "./api";
import { localizedErrorMessage } from "./errorMessage";

describe("localizedErrorMessage", () => {
  it("uses stable API codes rather than server fallback prose", () => {
    const error = new ApiError(
      404,
      "The task could not be found.",
      "task_not_found",
    );

    expect(localizedErrorMessage(error, de)).toBe(
      "Die Aufgabe wurde nicht gefunden.",
    );
    expect(localizedErrorMessage(error, en)).toBe(
      "The task could not be found.",
    );
  });

  it("explains handoff restrictions for closed work and reference entries", () => {
    const error = new ApiError(409, "Server fallback", "handoff_not_actionable");

    expect(localizedErrorMessage(error, de)).toBe(
      "Nur offene Aufgaben und Projekte können übergeben werden, keine Referenzeinträge.",
    );
    expect(localizedErrorMessage(error, en)).toBe(
      "Only open tasks and projects can be handed off, not reference entries.",
    );
  });

  it("preserves local network and browser errors", () => {
    expect(localizedErrorMessage(new Error("offline"), de)).toBe("offline");
  });

  it("turns browser fetch failures into actionable connection guidance", () => {
    expect(localizedErrorMessage(new TypeError("Failed to fetch"), en)).toBe(
      "Machbar could not reach the server. Check your connection and try again.",
    );
    expect(localizedErrorMessage(new TypeError("NetworkError when attempting to fetch resource."), de))
      .toBe(
        "Machbar konnte den Server nicht erreichen. Prüfe deine Verbindung und versuche es erneut.",
      );
  });

  it("uses safe structured details for parameterized translations", () => {
    expect(
      localizedErrorMessage(
        new ApiError(
          409,
          "A member with this name already exists.",
          "member_name_conflict",
          { name: "Mira" },
        ),
        de,
      ),
    ).toBe("Eine Person mit dem Namen „Mira“ ist bereits vorhanden.");

  });

  it("localizes status and action details for invalid project transitions", () => {
    expect(
      localizedErrorMessage(
        new ApiError(
          409,
          "The requested project status transition is not allowed.",
          "project_transition_invalid",
          { currentStatus: "completed", action: "complete" },
        ),
        de,
      ),
    ).toBe(
      "Das Projekt kann im Status „Abgeschlossen“ nicht mit „Abschließen“ fortgesetzt werden.",
    );
  });
});
