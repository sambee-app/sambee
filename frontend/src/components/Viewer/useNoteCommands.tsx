import { type ReactNode, type RefObject, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import type { NoteIndexState } from "../../bases/noteIndexState";
import { createNoteCommands, type NoteCommandId, type ViewerCommand } from "../../config/viewerCommands";
import type { MarkdownRichEditorHandle } from "./MarkdownRichEditor";
import { NotePropertyDialog } from "./NotePropertyDialog";

interface NoteCommandsOptions {
  editorRef: RefObject<MarkdownRichEditorHandle | null>;
  /** The user can change this document, but the editor is not necessarily open. */
  available: boolean;
  isEditing: boolean;
  /** The editor is open and accepts changes. */
  editorReady: boolean;
  enterEdit: () => Promise<boolean>;
  index: NoteIndexState;
  /** Called before a dialog opens, so that suggestions can load. */
  onStart: (command: NoteCommandId) => void;
  /** A command from the file list. It runs one time, when the document is ready. */
  initialCommand?: NoteCommandId;
}

/** The commands for the properties of a document. From the preview, a command first opens the editor. */
export function useNoteCommands({
  editorRef,
  available,
  isEditing,
  editorReady,
  enterEdit,
  index,
  onStart,
  initialCommand,
}: NoteCommandsOptions): { commands: readonly ViewerCommand[]; dialog: ReactNode; active: boolean } {
  const [requested, setRequested] = useState<NoteCommandId | null>(null);
  const [opened, setOpened] = useState<{ command: NoteCommandId; source: string } | null>(null);

  const run = useEffectEvent((command: NoteCommandId) => {
    if (!available) return;
    onStart(command);
    setRequested(command);
    if (!isEditing) void enterEdit().then((entered) => !entered && setRequested(null));
  });
  const runCommand = useCallback((command: NoteCommandId) => run(command), []);
  const commands = useMemo(() => (available ? createNoteCommands(runCommand) : []), [available, runCommand]);

  useEffect(() => {
    if (!requested || !editorReady || !editorRef.current) return;
    setOpened({ command: requested, source: editorRef.current.getSource() });
    setRequested(null);
  }, [editorReady, editorRef, requested]);

  const pendingInitialCommand = useRef(initialCommand);
  useEffect(() => {
    if (!available || !pendingInitialCommand.current) return;
    run(pendingInitialCommand.current);
    pendingInitialCommand.current = undefined;
  }, [available]);

  return {
    commands,
    active: requested !== null || opened !== null,
    dialog: (
      <NotePropertyDialog
        command={opened?.command ?? null}
        source={opened?.source ?? ""}
        getSource={() => editorRef.current?.getSource() ?? opened?.source ?? ""}
        index={index}
        onApply={(change) => editorRef.current?.applyTextChange(change)}
        onClose={() => setOpened(null)}
      />
    ),
  };
}
