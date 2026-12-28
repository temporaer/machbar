import { useLayoutEffect, useRef } from "react";
import { paperlessAttachmentBlock, uploadPaperlessFile, type UploadedPaperlessAttachment } from "./paperlessAttachments";
import { appendTextBlock } from "./shareTarget";

/** One upload per staged file, shared by the draft's manual destinations, never AI. */
export function useCaptureNotes(files: readonly File[], annotation = "") {
  const uploads = useRef(new Map<File, Promise<UploadedPaperlessAttachment>>());
  useLayoutEffect(() => {
    for (const file of uploads.current.keys()) {
      if (!files.includes(file)) uploads.current.delete(file);
    }
  }, [files]);
  return async (notes: string) => {
    const attachments = await Promise.all(files.map(file => {
      const cached = uploads.current.get(file);
      if (cached) return cached;
      const upload = uploadPaperlessFile(file).catch(cause => {
        if (uploads.current.get(file) === upload) uploads.current.delete(file);
        throw cause;
      });
      uploads.current.set(file, upload);
      return upload;
    }));
    return appendTextBlock(appendTextBlock(notes, paperlessAttachmentBlock(attachments)), annotation);
  };
}
