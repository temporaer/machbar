import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { makeMember } from "../test/fixtures";
import { renderWithProviders } from "../test/testUtils";
import { MemberSelectionSheet } from "./MemberSelectionSheet";

describe("MemberSelectionSheet", () => {
  it("shows a pending project recipient and enables withdrawal before another offer", async () => {
    const anna = makeMember({ id: 7, name: "Anna" });
    const onOffer = vi.fn().mockResolvedValue(undefined);
    const onWithdraw = vi.fn().mockResolvedValue(undefined);
    const props = {
      title: "Projektleitung zuweisen",
      label: "Projektleitung",
      idPrefix: "project-driver",
      members: [anna],
      value: 1,
      unassignedLabel: null,
      onClose: vi.fn(),
      onSelect: vi.fn().mockResolvedValue(undefined),
      canOffer: true,
      excludeMemberId: 1,
      onOffer,
      onWithdraw,
    };
    const view = renderWithProviders(
      <MemberSelectionSheet {...props} pendingRecipientName="Anna" />,
    );

    expect(screen.getByText("Wartet auf Antwort von Anna")).toBeVisible();
    expect(screen.getByRole("button", { name: "Zurückziehen" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Übergabe anfragen" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Zurückziehen" }));
    expect(onWithdraw).toHaveBeenCalledOnce();
    expect(onOffer).not.toHaveBeenCalled();

    view.rerender(
      <MemberSelectionSheet {...props} pendingRecipientName={null} />,
    );
    expect(screen.getByRole("button", { name: "Übergabe anfragen" })).toBeVisible();
  });
});
