import { useCallback, useEffect, useRef, useState, type ChangeEvent } from "react";
import { useRefresh } from "../lib/refresh";
import { useStrings } from "../lib/strings";
import { BottomSheet } from "./BottomSheet";
import { CaptureForm } from "./CaptureForm";
import { appendTextBlock } from "../lib/shareTarget";
import {
  uploadPaperlessFile,
  type UploadedPaperlessAttachment,
} from "../lib/paperlessAttachments";
import { ImageCropSheet } from "./ImageCropSheet";
import { CameraCaptureSheet } from "./CameraCaptureSheet";
import { useOptionalInteractionScope } from "../lib/interactionScope";
import { IntakeComposer } from "./IntakeComposer";
import { PendingMaterialPreview } from "./PendingMaterialPreview";
import { useWorkItemCommands } from "../lib/useWorkItemCommands";
import { MaterialCapture } from "./MaterialCapture";
import { CaptureExitGuard } from "./CaptureExitGuard";

/**
 * Global quick-add: a single always-reachable floating button. Essential
 * because task creation must not depend on navigating into a specific
 * project or list first — a bare title is enough and the task lands in
 * Eingang (inbox) for later clarification/refile.
 */
export function QuickAdd({
  autoOpen = false,
  onAutoOpenClose,
  defaultScope,
}: {
  autoOpen?: boolean;
  onAutoOpenClose?: (captured?: boolean) => void;
  /** Set on capture only when the mounting page's active view is the Work
   * scope; omitted (server default `"household"` applies) otherwise. */
  defaultScope?: "work";
}) {
  const strings = useStrings();
  // Contextual capture target: whichever `InteractionScopeProvider` this
  // `QuickAdd` instance is mounted inside of (a project/story outline
  // declares `captureTarget: {kind:"story", storyId}`; every compiled
  // view -- Today, Inbox -- leaves it at the default `{kind:"inbox"}`).
  // Replaces the previous `projectId`/`parentTaskId` props every caller
  // had to thread through by hand; every production `QuickAdd` mount
  // already sat inside a scope whose `captureTarget` said exactly the
  // same thing those props did.
  const scope = useOptionalInteractionScope();
  const dispatch = useWorkItemCommands();
  const projectId =
    scope?.captureTarget.kind === "story" ? scope.captureTarget.storyId : null;
  const [open, setOpen] = useState(autoOpen);
  const [captureStep, setCaptureStep] = useState<"form" | "intake" | "media" | "material">("form");
  const [materialOpened, setMaterialOpened] = useState(false);
  const [mediaIntent, setMediaIntent] = useState<"manual" | "assisted" | null>(null);
  const [captureFormKey, setCaptureFormKey] = useState(0);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const updatePending = useCallback((value: boolean) => {
    pendingRef.current = value;
    setPending(value);
  }, []);
  const [headerActionContainer, setHeaderActionContainer] = useState<HTMLElement | null>(null);
  const [latestCapture, setLatestCapture] = useState<{
    id: number;
    title: string;
    material: boolean;
  } | null>(null);
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [taskDirty, setTaskDirty] = useState(false);
  const [materialDirty, setMaterialDirty] = useState(false);
  const [textDirty, setTextDirty] = useState(false);
  const [mediaDirty, setMediaDirty] = useState(false);
  const [exit, setExit] = useState<"close" | "view" | null>(null);
  const dirty = taskDirty || materialDirty || textDirty || mediaDirty || pendingFile !== null;
  const [cropTarget, setCropTarget] = useState<{
    file: File;
    onApply?: (croppedFile: File) => void;
  } | null>(null);
  const [cameraOpen, setCameraOpen] = useState(false);
  const cameraRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const textModeRef = useRef<HTMLButtonElement>(null);
  const mediaAssistedRef = useRef<HTMLButtonElement>(null);
  const uploadedAttachmentRef =
    useRef<Promise<UploadedPaperlessAttachment> | null>(null);
  const { bump } = useRefresh();
  const openCapture = useCallback((intent?: "material") => {
    if (pendingRef.current) return;
    if (intent === "material") setMaterialOpened(true);
    setCaptureStep(intent ?? "form");
    setMediaIntent(null);
    setOpen(true);
  }, []);

  useEffect(() => {
    if (autoOpen && !pendingRef.current) {
      setCaptureStep("form");
      setOpen(true);
    }
  }, [autoOpen]);

  useEffect(() => {
    if (!scope) return undefined;
    scope.setCaptureOpen(() => openCapture);
    return () => scope.setCaptureOpen(null);
  }, [scope, openCapture]);

  const close = (action: "close" | "view") => {
    if (pendingRef.current) return;
    setExit(null);
    setTaskDirty(false);
    setMaterialDirty(false);
    setTextDirty(false);
    setMediaDirty(false);
    setOpen(false);
    setMaterialOpened(false);
    setLatestCapture(null);
    setCaptureStep("form");
    clearFile();
    setCropTarget(null);
    setCameraOpen(false);
    if (autoOpen) onAutoOpenClose?.(action === "view");
    if (action === "view" && latestCapture) dispatch({ type: "task.open", taskId: latestCapture.id });
  };
  const requestClose = (action: "close" | "view") => {
    if (pendingRef.current) return;
    if (dirty) setExit(action);
    else close(action);
  };

  const selectMaterial = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setPendingFile(file);
    uploadedAttachmentRef.current = null;
    setCaptureStep("media");
  };

  const clearFile = () => {
    setPendingFile(null);
    uploadedAttachmentRef.current = null;
  };
  const preview = pendingFile ? (
    <PendingMaterialPreview files={[pendingFile]} disabled={pending}
      onCrop={(file) => setCropTarget({ file })} onRemove={clearFile} />
  ) : null;

  const prepareMaterialNotes = async (notes: string) => {
    if (!pendingFile) return notes;
    if (!uploadedAttachmentRef.current) {
      const upload = uploadPaperlessFile(pendingFile);
      uploadedAttachmentRef.current = upload;
      void upload.catch(() => {
        if (uploadedAttachmentRef.current === upload) {
          uploadedAttachmentRef.current = null;
        }
      });
    }
    const attachment = await uploadedAttachmentRef.current;
    if (!attachment) return notes;
    return appendTextBlock(notes, attachment.markdown);
  };

  return (
    <>
      <button
        type="button"
        className="quick-add-fab"
        onClick={() => {
          openCapture();
        }}
        aria-label={strings.quickAdd}
      >
        +
      </button>
      {open ? (
        <BottomSheet
          title={captureStep === "material" ? strings.shareIntentMaterial : strings.captureTask}
          onClose={() => requestClose("close")}
          closeDisabled={pending}
          labelledBy="quick-add-title"
          headerActions={<span ref={setHeaderActionContainer} />}
          headerStatus={
            <div className="choice-group capture-mode-selector" role="group" aria-label={strings.captureMode}>
              {([
                ["form", strings.captureModeDirect],
                ["intake", strings.captureModeText],
                ["media", strings.captureModeMedia],
                ["material", strings.shareIntentMaterial],
              ] as const).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  ref={mode === "intake" ? textModeRef : undefined}
                  className="choice-chip"
                  aria-pressed={captureStep === mode}
                  disabled={pending}
                  onClick={() => {
                    if (pendingRef.current) return;
                    if (captureStep !== mode) {
                      const body = fileRef.current?.closest<HTMLElement>(".sheet-body");
                      if (body) body.scrollTop = 0;
                    }
                    if (mode === "material") setMaterialOpened(true);
                    setCaptureStep(mode);
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          }
        >
          <input
            ref={cameraRef}
            disabled={pending}
            className="visually-hidden"
            tabIndex={-1}
            type="file"
            accept="image/*"
            capture="environment"
            aria-label={strings.takePhoto}
            onChange={selectMaterial}
          />
          <input
            ref={fileRef}
            disabled={pending}
            className="visually-hidden"
            tabIndex={-1}
            type="file"
            aria-label={captureStep !== "intake" ? strings.chooseFile : strings.captureFile}
            onChange={selectMaterial}
          />
          {latestCapture ? (
            <div className="quick-add-captured" role="status" aria-live="polite">
              <span>
                {latestCapture.material
                  ? strings.materialSaved(latestCapture.title)
                  : strings.captureSaved(latestCapture.title)}
              </span>
              <button
                type="button"
                className="btn btn-sm"
                disabled={pending}
                onClick={() => requestClose("view")}
              >
                {latestCapture.material ? strings.viewMaterial : strings.openCapturedItem}
              </button>
            </div>
          ) : null}
          <IntakeComposer
            active={captureStep === "intake"}
            onDirtyChange={setTextDirty}
            onPendingChange={updatePending}
            primaryActionContainer={headerActionContainer}
            initialFile={pendingFile}
            onRemovePendingFile={clearFile}
            {...(defaultScope ? { defaultScope } : {})}
            onCropPendingFile={(file, onApply, seeded) => setCropTarget({
              file,
              onApply: (croppedFile) => {
                onApply(croppedFile);
                if (seeded) {
                  setPendingFile(croppedFile);
                  uploadedAttachmentRef.current = null;
                }
              },
            })}
            onCancel={() => {
              setCaptureStep("form");
              requestAnimationFrame(() => textModeRef.current?.focus());
            }}
          />
          {captureStep === "media" ? (
            <div className="stack">
              <p className="text-muted">{strings.captureMediaHint}</p>
              <div className="row">
                <button type="button" className="btn" disabled={pending} onClick={() => setCameraOpen(true)}>{strings.capturePhoto}</button>
                <button type="button" className="btn" disabled={pending} onClick={() => fileRef.current?.click()}>{strings.captureFile}</button>
              </div>
              {preview}
              <div className="choice-group" role="group" aria-label={strings.captureMediaHint}>
                <button type="button" className="choice-chip" aria-pressed={mediaIntent === "manual"} disabled={pending} onClick={() => setMediaIntent("manual")}>{strings.captureMediaManual}</button>
                <button type="button" ref={mediaAssistedRef} className="choice-chip" aria-pressed={mediaIntent === "assisted"} disabled={pending} onClick={() => setMediaIntent("assisted")}>{strings.captureMediaAssisted}</button>
              </div>
            </div>
          ) : null}
          <IntakeComposer
            active={captureStep === "media" && mediaIntent === "assisted"}
            mediaSource
            onDirtyChange={setMediaDirty}
            initialFile={pendingFile}
            onPendingChange={updatePending}
            primaryActionContainer={headerActionContainer}
            {...(defaultScope ? { defaultScope } : {})}
            onCancel={() => {
              setMediaIntent(null);
              requestAnimationFrame(() => mediaAssistedRef.current?.focus());
            }}
          />
          {captureStep === "form" || captureStep === "material" ? preview : null}
          {materialOpened ? (
            <div hidden={captureStep !== "material"}>
              <MaterialCapture
                onDirtyChange={setMaterialDirty}
                projectId={projectId}
                defaultScope={defaultScope}
                pending={pending}
                onPendingChange={updatePending}
                header={captureStep === "material" ? headerActionContainer : null}
                prepareNotes={prepareMaterialNotes}
                onSaved={(task) => {
                  setLatestCapture({ id: task.id, title: task.title, material: true });
                  clearFile();
                  bump();
                }}
              />
            </div>
          ) : null}
          <div hidden={captureStep === "material" || captureStep === "intake" || (captureStep === "media" && mediaIntent !== "manual")}>
            <CaptureForm
              key={captureFormKey}
              autoFocus={captureStep === "form"}
              onDirtyChange={setTaskDirty}
              onSavingChange={updatePending}
              primaryActionContainer={captureStep === "form" || (captureStep === "media" && mediaIntent === "manual") ? headerActionContainer : null}
              projectId={projectId}
              parentTaskId={null}
              showNotes
              {...(captureStep !== "intake" && pendingFile
                ? { prepareNotes: prepareMaterialNotes }
                : {})}
              {...(defaultScope ? { defaultScope } : {})}
              onCancel={() => requestClose("close")}
              onCaptured={(result) => {
                bump();
                setLatestCapture({ id: result.task.id, title: result.task.title, material: false });
                clearFile();
                setCaptureFormKey((current) => current + 1);
              }}
            />
          </div>
        </BottomSheet>
      ) : null}
      {open && (dirty || pending || exit) ? (
        <CaptureExitGuard
          pending={pending}
          onStay={() => setExit(null)}
          {...(exit ? { onDiscard: () => close(exit) } : {})}
        />
      ) : null}
      {cropTarget ? (
        <ImageCropSheet
          file={cropTarget.file}
          onClose={() => setCropTarget(null)}
          onUseOriginal={() => setCropTarget(null)}
          onApply={(croppedFile) => {
            if (cropTarget.onApply) cropTarget.onApply(croppedFile);
            else {
              setPendingFile(croppedFile);
              uploadedAttachmentRef.current = null;
            }
            setCropTarget(null);
          }}
        />
      ) : null}
      {cameraOpen ? (
        <CameraCaptureSheet
          onClose={() => setCameraOpen(false)}
          onFallback={() => {
            setCameraOpen(false);
            cameraRef.current?.click();
          }}
          onCapture={(file) => {
            setCameraOpen(false);
            setPendingFile(file);
            uploadedAttachmentRef.current = null;
            setCaptureStep("media");
          }}
        />
      ) : null}
    </>
  );
}
