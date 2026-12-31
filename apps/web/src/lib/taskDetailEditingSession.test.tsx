import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useTaskDetailEditingSession } from "./taskDetailEditingSession";

describe("task detail draft provenance", () => {
  it.each(["title", "notes"] as const)(
    "does not advance the sibling of a %s save across an unrelated revision",
    async (field) => {
      const sibling = field === "title" ? "notes" : "title";
      const { result } = renderHook(() => useTaskDetailEditingSession({
        taskId: 7, openingId: 1, memberId: 1, readRevision: 1,
      }));
      act(() => {
        result.current.begin("title", { title: "Original title" });
        result.current.begin("notes", { notes: "Original notes" });
      });
      const write = vi.fn(async (revision: number) => ({
        id: 7, revision: revision + 1, title: "Original title", notes: "Original notes",
      }));
      await act(async () => {
        await result.current.commit(field, write, undefined, 2, () => true);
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
      result.current.begin("title", { title: "Original title" });
      result.current.begin("notes", { notes: "Original notes" });
    });
    await act(async () => {
      await result.current.commit("title", async (revision) => ({
        id: 7, revision: revision + 1, notes: "Original notes",
      }), undefined, undefined, (owner, baseline, value) =>
        owner === "notes" && (baseline as { notes: string }).notes === value.notes);
    });
    expect(result.current.revisionForDraft("notes")).toBe(2);
    const writeNotes = vi.fn(async (revision: number) => ({ id: 7, revision: revision + 1 }));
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
      result.current.begin("title", { title: "Original title" });
      result.current.begin("notes", { notes: "Original notes" });
    });
    rerender({ revision: 2 });
    act(() => { expect(result.current.rebaseDraftToRead("notes", { notes: "Original notes" })).toBe(true); });
    await act(async () => {
      await result.current.commit("title", async (revision) => ({
        id: 7, revision: revision + 1, notes: "Original notes",
      }), undefined, 2, (owner, baseline, value) =>
        owner === "notes" && (baseline as { notes: string }).notes === value.notes);
    });
    expect(result.current.revisionForDraft("notes")).toBe(3);
  });

  it("does not advance an incompatible sibling even on a contiguous write", async () => {
    const { result } = renderHook(() => useTaskDetailEditingSession({
      taskId: 7, openingId: 1, memberId: 1, readRevision: 1,
    }));
    act(() => {
      result.current.begin("title", { title: "Original title" });
      result.current.begin("notes", { notes: "Original notes" });
    });
    await act(async () => {
      await result.current.commit("title", async (revision) => ({
        id: 7, revision: revision + 1, notes: "Changed notes",
      }), undefined, undefined, (owner, baseline, value) =>
        owner === "notes" && (baseline as { notes: string }).notes === value.notes);
    });
    expect(result.current.revisionForDraft("notes")).toBe(1);
  });
});
