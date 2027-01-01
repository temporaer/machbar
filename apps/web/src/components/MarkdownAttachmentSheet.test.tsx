import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api";
import { MarkdownAttachmentSheet } from "./MarkdownAttachmentSheet";

vi.mock("../lib/api", async (importOriginal) => {
  const original = await importOriginal<typeof import("../lib/api")>();
  return {
    ...original,
    api: {
      ...original.api,
      searchPaperlessDocuments: vi.fn(),
      uploadPaperlessDocument: vi.fn(),
      preparePaperlessImageForCrop: vi.fn(),
    },
  };
});

const mockedApi = vi.mocked(api, true);

describe("MarkdownAttachmentSheet", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("searches from the header or Enter without inserting a result automatically", async () => {
    mockedApi.searchPaperlessDocuments.mockResolvedValue([]);
    const onInsert = vi.fn();
    render(<MarkdownAttachmentSheet onInsert={onInsert} onClose={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Aus Paperless …" }));
    const search = screen.getByRole("button", { name: "Suchen" });
    expect(search.closest(".sheet-header")).not.toBeNull();
    expect(search).toBeDisabled();
    const field = screen.getByRole("searchbox");
    await userEvent.type(field, "Invoice");
    await userEvent.click(search);
    await userEvent.type(field, " 42{Enter}");
    expect(mockedApi.searchPaperlessDocuments.mock.calls).toEqual([["Invoice"], ["Invoice 42"]]);
    expect(onInsert).not.toHaveBeenCalled();
  });

  it("retries delivery with the resolved reference without uploading again", async () => {
    mockedApi.uploadPaperlessDocument.mockResolvedValue({
      id: 42,
      title: "Receipt",
      originalFileName: "receipt.jpg",
      mimeType: "image/jpeg",
    });
    const onInsert = vi
      .fn<(markdown: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error("Update failed"))
      .mockResolvedValueOnce();
    const onClose = vi.fn();
    render(<MarkdownAttachmentSheet onInsert={onInsert} onClose={onClose} />);

    await userEvent.upload(
      screen.getByLabelText("Bild auswählen"),
      new File(["image"], "receipt.jpg", { type: "image/jpeg" }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent("Update failed");
    expect(mockedApi.uploadPaperlessDocument).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onInsert).toHaveBeenCalledTimes(2);
    expect(onInsert).toHaveBeenLastCalledWith("![receipt.jpg](paperless:42)");
    expect(mockedApi.uploadPaperlessDocument).toHaveBeenCalledTimes(1);
  });

  it("offers retry without reuploading when delivery is unconfirmed", async () => {
    mockedApi.uploadPaperlessDocument.mockResolvedValue({
      id: 42, title: "Receipt", originalFileName: "receipt.jpg", mimeType: "image/jpeg",
    });
    const onInsert = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const onClose = vi.fn();
    render(<MarkdownAttachmentSheet onInsert={onInsert} onClose={onClose} />);
    await userEvent.upload(screen.getByLabelText("Bild auswählen"), new File(["image"], "receipt.jpg", { type: "image/jpeg" }));
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(onClose).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(onInsert).toHaveBeenCalledTimes(2);
    expect(mockedApi.uploadPaperlessDocument).toHaveBeenCalledTimes(1);
  });

  it("offers cropping before uploading a newly captured photo", async () => {
    mockedApi.preparePaperlessImageForCrop.mockReturnValue(
      new Promise(() => undefined),
    );
    mockedApi.uploadPaperlessDocument.mockResolvedValue({
      id: 43,
      title: "Photo",
      originalFileName: "photo.jpg",
      mimeType: "image/jpeg",
    });
    const onInsert = vi.fn().mockResolvedValue(undefined);
    render(<MarkdownAttachmentSheet onInsert={onInsert} onClose={vi.fn()} />);

    await userEvent.upload(
      screen.getByLabelText("Foto aufnehmen"),
      new File(["image"], "photo.jpg", { type: "image/jpeg" }),
    );

    expect(
      await screen.findByRole("button", { name: "Foto zuschneiden" }),
    ).toBeInTheDocument();
    expect(mockedApi.uploadPaperlessDocument).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Foto zuschneiden" }));
    expect(
      await screen.findByRole("dialog", { name: "Foto zuschneiden" }),
    ).toBeInTheDocument();
    expect(mockedApi.uploadPaperlessDocument).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Original verwenden" }));
    await waitFor(() =>
      expect(mockedApi.uploadPaperlessDocument).toHaveBeenCalledTimes(1),
    );
  });

  it("opens the bounded in-app camera for a new photo", async () => {
    render(<MarkdownAttachmentSheet onInsert={vi.fn()} onClose={vi.fn()} />);

    await userEvent.click(
      screen.getByRole("button", { name: "Foto aufnehmen" }),
    );

    expect(
      await screen.findByRole("dialog", { name: "Foto aufnehmen" }),
    ).toBeInTheDocument();
  });

  it("does not close a replacement attachment opening after an old delivery succeeds", async () => {
    mockedApi.uploadPaperlessDocument.mockResolvedValue({
      id: 42, title: "Receipt", originalFileName: "receipt.pdf", mimeType: "application/pdf",
    });
    let confirm!: () => void;
    const oldInsert = vi.fn(() => new Promise<void>(resolve => { confirm = resolve; }));
    const oldClose = vi.fn();
    const currentClose = vi.fn();
    const { rerender } = render(<MarkdownAttachmentSheet key="old" onInsert={oldInsert} onClose={oldClose} />);
    await userEvent.upload(screen.getByLabelText("Datei auswählen"), new File(["pdf"], "receipt.pdf", { type: "application/pdf" }));
    await waitFor(() => expect(oldInsert).toHaveBeenCalledOnce());
    rerender(<MarkdownAttachmentSheet key="replacement" onInsert={vi.fn()} onClose={currentClose} />);
    await act(async () => { confirm(); });
    expect(oldClose).not.toHaveBeenCalled();
    expect(currentClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Anhang" })).toBeVisible();
  });
});
