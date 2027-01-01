import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useTaskDetailEditingSession } from "./taskDetailEditingSession";

describe("task detail draft provenance", () => {
  it.each(["title", "notes"] as const)(
    "does not advance the sibling of a %s save across an unrelated revision",
    async (field) => {
      const sibling = field === "title" ? "notes" : "title";
      const { result, rerender } = renderHook(
        ({ revision }) => useTaskDetailEditingSession({
          taskId: 7, openingId: 1, memberId: 1, readRevision: revision,
        }),
        { initialProps: { revision: 1 } },
      );
      act(() => {
        result.current.begin("title", "Original title");
        result.current.begin("notes", "Original notes");
      });
      const write = vi.fn(async (revision: number) => ({
        id: 7, revision: revision + 1, title: "Original title", notes: "Original notes",
      }));
      rerender({ revision: 2 });
      act(() => {
        expect(result.current.refreshCleanDraft(field, field === "title" ? "Original title" : "Original notes",
          field === "title" ? "Original title" : "Original notes")).toBe(true);
      });
      await act(async () => {
        await result.current.commit(field, write);
      });
      expect(write).toHaveBeenCalledWith(2);
      expect(result.current.revisionForDraft(sibling)).toBe(1);
    },
  );

  it("advances a compatible sibling through contiguous own writes", async () => {
    const { result } = renderHook(() => useTaskDetailEditingSession({
      taskId: 7, openingId: 1, memberId: 1, readRevision: 1,
    }));
    act(() => {
      result.current.begin("title", "Original title");
      result.current.begin("notes", "Original notes");
    });
    await act(async () => {
      await result.current.commit("title", async (revision) => ({
        id: 7, revision: revision + 1, title: "Changed title", notes: "Original notes",
      }));
    });
    expect(result.current.revisionForDraft("notes")).toBe(2);
    const writeNotes = vi.fn(async (revision: number) => ({
      id: 7, revision: revision + 1, title: "Changed title", notes: "Changed notes",
    }));
    await act(async () => { await result.current.commit("notes", writeNotes); });
    expect(writeNotes).toHaveBeenCalledWith(2);
  });

  it("allows a separately rebased sibling to advance from the fresh read", async () => {
    const { result, rerender } = renderHook(
      ({ revision }) => useTaskDetailEditingSession({
        taskId: 7, openingId: 1, memberId: 1, readRevision: revision,
      }),
      { initialProps: { revision: 1 } },
    );
    act(() => {
      result.current.begin("title", "Original title");
      result.current.begin("notes", "Original notes");
    });
    rerender({ revision: 2 });
    act(() => {
      expect(result.current.refreshCleanDraft("notes", "Original notes", "Original notes")).toBe(true);
      expect(result.current.refreshCleanDraft("title", "Original title", "Original title")).toBe(true);
    });
    await act(async () => {
      await result.current.commit("title", async (revision) => ({
        id: 7, revision: revision + 1, title: "Changed title", notes: "Original notes",
      }));
    });
    expect(result.current.revisionForDraft("notes")).toBe(3);
  });

  it("does not advance an incompatible sibling even on a contiguous write", async () => {
    const { result } = renderHook(() => useTaskDetailEditingSession({
      taskId: 7, openingId: 1, memberId: 1, readRevision: 1,
    }));
    act(() => {
      result.current.begin("title", "Original title");
      result.current.begin("notes", "Original notes");
    });
    await act(async () => {
      await result.current.commit("title", async (revision) => ({
        id: 7, revision: revision + 1, title: "Changed title", notes: "Changed notes",
      }));
    });
    expect(result.current.revisionForDraft("notes")).toBe(1);
  });

  it("does not advance a sibling across a noncontiguous confirmed write", async () => {
    const { result } = renderHook(() => useTaskDetailEditingSession({
      taskId: 7, openingId: 1, memberId: 1, readRevision: 1,
    }));
    act(() => {
      result.current.begin("title", "Original title");
      result.current.begin("notes", "Original notes");
    });
    await act(async () => {
      await result.current.commit("title", async () => ({
        id: 7, revision: 3, title: "Changed title", notes: "Original notes",
      }));
    });
    expect(result.current.revisionForDraft("notes")).toBe(1);
  });

  it.each(["title", "notes"] as const)("qualifies %s conflict recovery using a read started after the conflict", async (field) => {
    const { result, rerender } = renderHook(
      ({ revision }) => useTaskDetailEditingSession({
        taskId: 7, openingId: 1, memberId: 1, readRevision: revision,
      }),
      { initialProps: { revision: 1 } },
    );
    act(() => { result.current.begin(field, "Original"); });
    const oldRead = result.current.conflictRead();
    await act(async () => {
      await expect(result.current.commit(field, async () => {
        throw Object.assign(new Error("stale"), { name: "ApiError", code: "stale_write_conflict" });
      })).rejects.toThrow("stale");
    });
    const newRead = result.current.conflictRead();
    rerender({ revision: 2 });
    expect(result.current.conflictState(field, oldRead, 2, "Original")).toBe("unavailable");
    expect(result.current.recoverDraft(field, oldRead, 2, "Original")).toBe(false);
    expect(result.current.conflictState(field, newRead, 2, "Remote")).toBe("changed");
    expect(result.current.recoverDraft(field, newRead, 2, "Remote")).toBe(false);
    expect(result.current.recoverDraft(field, newRead, 1, "Original")).toBe(false);
    act(() => { expect(result.current.recoverDraft(field, newRead, 2, "Original")).toBe(true); });
    expect(result.current.revisionForDraft(field)).toBe(2);
  });

  it.each(["checklist", "attachment"] as const)(
    "keeps title provenance through a confirmed %s one-shot without promoting changed notes",
    async (operation) => {
      const { result } = renderHook(() => useTaskDetailEditingSession({
        taskId: 7, openingId: 1, memberId: 1, readRevision: 1,
      }));
      act(() => {
        result.current.begin("title", "Original title");
        result.current.begin("notes", "Original notes");
        result.current.begin(operation);
      });
      await act(async () => {
        await result.current.commit(operation, async (revision) => ({
          id: 7, revision: revision + 1, title: "Original title", notes: "Updated notes",
        }));
      });
      expect(result.current.revisionForDraft("title")).toBe(2);
      expect(result.current.revisionForDraft("notes")).toBe(1);
      act(() => result.current.endDraft(operation));
      expect(result.current.revisionForDraft("title")).toBe(2);
    },
  );

  it("does not advance a sibling after an unconfirmed or retired write", async () => {
    const { result } = renderHook(() => useTaskDetailEditingSession({
      taskId: 7, openingId: 1, memberId: 1, readRevision: 1,
    }));
    act(() => {
      result.current.begin("title", "Original title");
      result.current.begin("notes", "Original notes");
    });
    await act(async () => {
      expect((await result.current.commit("title", async () => undefined)).kind).toBe("unconfirmed");
    });
    expect(result.current.revisionForDraft("notes")).toBe(1);
    let finish!: (value: { id: number; revision: number; title: string; notes: string }) => void;
    const pending = new Promise<{ id: number; revision: number; title: string; notes: string }>(
      (resolve) => { finish = resolve; },
    );
    let outcome: string | undefined;
    await act(async () => {
      const save = result.current.commit("title", () => pending);
      result.current.retire(result.current.sessionId!);
      finish({ id: 7, revision: 2, title: "Changed title", notes: "Original notes" });
      outcome = (await save).kind;
    });
    expect(outcome).toBe("retired");
    expect(result.current.revisionForDraft("notes")).toBe(1);
  });
});
