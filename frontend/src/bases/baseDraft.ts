import type { BlockedTransition } from "../hooks/useRoutedViewerEditing";
import { type BaseChanges, compareBases } from "./baseChanges";
import type { BaseFileText, BaseSaveProblem, SaveBase } from "./baseFile";
import { type BaseEdit, editBase, editShownBase } from "./editBase";
import { BaseFileError, parseBase } from "./engine/format/file";
import type { Base } from "./engine/query/base";

/** Why Sambee can show the changes, but cannot write them into the file. */
export type DraftObstacle = "layout" | "not-utf8";

/** What the page shows about the base and its unsaved changes. */
export interface BaseDraftState {
  /** The base with the unsaved changes. `null` if its text has an error, and until the file was read. */
  base: Base | null;
  /** `null` without unsaved changes. */
  changes: BaseChanges | null;
  obstacle: DraftObstacle | null;
  /** There are changes, and the user can write them into the file. */
  canSave: boolean;
  isSaving: boolean;
  /** Why the last save failed. A new object for each attempt. */
  problem: BaseSaveProblem | null;
  /** The user saves, but another program changed the file. The user must choose one of the two versions. */
  hasConflict: boolean;
  /** Another program changed the file, but the table still shows the changes of the user. */
  changedOutside: boolean;
  /** The user leaves. They must decide what happens with the unsaved changes. */
  isAsking: boolean;
  /** Increases each time the table gets the content of the file again, because the user gave up the changes. */
  resets: number;
}

interface BaseDraftOptions {
  save: SaveBase;
  /** The user changed the text that the table shows. */
  show: (text: string) => void;
}

const EMPTY: BaseDraftState = {
  base: null,
  changes: null,
  obstacle: null,
  canSave: false,
  isSaving: false,
  problem: null,
  hasConflict: false,
  changedOutside: false,
  isAsking: false,
  resets: 0,
};

/** Returns `null` for a text with an error. The worker tells the user where the error is. */
function parseIfValid(text: string): Base | null {
  try {
    return parseBase(text);
  } catch (error) {
    if (error instanceof BaseFileError) return null;
    throw error;
  }
}

/**
 * The text of a base with the unsaved changes of the user. Nothing locks the file while the user changes the view. Only a
 * save compares and writes it. The draft stays in memory while the user reads a note from the base.
 */
export class BaseDraft {
  private readonly listeners = new Set<() => void>();
  /** The content of the file when the changes started, or after the last save. */
  private saved: BaseFileText | null = null;
  /** What another program wrote in the meantime. */
  private newer: BaseFileText | null = null;
  private shownText = "";
  private readOnly = false;
  private saving: Promise<boolean> | null = null;
  private question: BlockedTransition | null = null;
  private current: BaseDraftState = EMPTY;

  constructor(private readonly options: BaseDraftOptions) {}

  readonly getState = (): BaseDraftState => this.current;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** The text that the table shows. */
  get text(): string {
    return this.shownText;
  }

  /** The content of the file as Sambee knows it. It is another object after each save. */
  get file(): BaseFileText | null {
    return this.saved;
  }

  /** If the page closes now, large changes or a running save would get lost. */
  get mustAsk(): boolean {
    const { canSave, changes, isSaving } = this.current;
    return isSaving || (canSave && changes?.areLarge === true);
  }

  /** Without write access, the user can change the view for themselves, but there is nothing to save. */
  setReadOnly(readOnly: boolean): void {
    if (this.readOnly === readOnly) return;
    this.readOnly = readOnly;
    this.update({});
  }

  /**
   * Takes the content of the file. `known` is {@link file} at the start of the reading. If the user saved in the meantime,
   * this content can be older than the saved one.
   */
  fileRead(file: BaseFileText, known: BaseFileText | null): void {
    if (known !== this.saved) return;
    if (!this.current.changes || file.text === this.shownText) this.takeFile(file);
    else if (file.text !== known?.text) this.takeNewer(file);
    else {
      this.saved = file;
      this.takeNewer(null);
    }
  }

  /** Changes the base, and returns it. `null`: no change is possible now, for example while a save runs. */
  change(edit: BaseEdit): Base | null {
    const { saved } = this;
    if (!saved || !this.current.base || this.saving) return null;
    let { obstacle } = this.current;
    if (!saved.isUtf8) obstacle = "not-utf8";
    let text = obstacle ? null : editBase(this.shownText, edit);
    if (text === null) {
      obstacle ??= "layout";
      text = editShownBase(this.shownText, edit);
    }
    const base = parseBase(text);
    const changes = compareBases(parseIfValid(saved.text), base);
    if (changes) {
      this.show(text, { base, changes, obstacle, problem: null });
    } else if (this.newer) {
      this.showFile(this.newer);
    } else {
      // The table shows the file again, also after a change that Sambee cannot write.
      this.show(saved.text, { base, changes, obstacle: null, problem: null });
    }
    return this.current.base;
  }

  /** Writes the changes into the file. Returns false if they are not saved. Then the state contains the reason. */
  save(): Promise<boolean> {
    if (this.saving) return this.saving;
    const { saved, shownText: text } = this;
    const { canSave, changes } = this.current;
    if (!saved || !canSave) return Promise.resolve(changes === null);
    this.saving = this.write(text, saved);
    this.update({ isSaving: true, problem: null });
    return this.saving;
  }

  /** Gives up the unsaved changes, and shows the content of the file. */
  reset(): void {
    const file = this.newer ?? this.saved;
    if (!file || this.saving || (!this.newer && !this.current.changes)) return;
    this.showFile(file);
  }

  /** The user uses the version of the other program. They stay here, because they did not see this version yet. */
  acceptSavedFile(): void {
    this.cancel();
    this.reset();
  }

  /** The next save writes the version of the user. */
  keepDraft(): void {
    const file = this.newer ?? this.saved;
    const { base } = this.current;
    if (!file || !base) return;
    const changes = compareBases(parseIfValid(file.text), base);
    if (!changes) {
      this.showFile(file);
      return;
    }
    this.saved = file;
    this.newer = null;
    this.update({ changes, hasConflict: false, changedOutside: false });
  }

  /** Asks the user before large changes get lost, and then continues. A running save ends first. */
  async ask(step: BlockedTransition): Promise<void> {
    // The router replaces the step before this one, so that one needs no answer.
    this.question = step;
    const hasFailed = this.saving !== null && !(await this.saving);
    if (this.question !== step) return;
    if (hasFailed || this.mustAsk) this.update({ isAsking: true });
    else this.proceed();
  }

  /** Ends the unsaved changes, and then runs `then`. */
  end(then: () => void = () => {}): void {
    void this.ask({
      proceed: () => {
        this.reset();
        then();
      },
      reset: () => {},
    });
  }

  /** Answer to the question: the user stays. */
  cancel(): void {
    const { question } = this;
    this.question = null;
    this.update({ isAsking: false });
    question?.reset();
  }

  /** Answer to the question: the changes are not important. */
  discard(): void {
    this.reset();
    this.proceed();
  }

  /** Answer to the question: save the changes first. After a problem, the question stays. */
  async saveAndProceed(): Promise<void> {
    if (await this.save()) this.proceed();
  }

  private proceed(): void {
    const { question } = this;
    this.question = null;
    this.update({ isAsking: false });
    question?.proceed();
  }

  private async write(text: string, known: BaseFileText): Promise<boolean> {
    const result = await this.options.save(text, known);
    this.saving = null;
    this.update({ isSaving: false });
    switch (result.status) {
      case "saved":
        this.takeFile({ text, revision: result.revision, isUtf8: true });
        return true;
      case "changed":
        this.newer = result.current;
        this.update({ hasConflict: true });
        return false;
      case "failed":
        this.update({ problem: result.problem });
        return false;
    }
  }

  /** From now on, there are no unsaved changes. */
  private takeFile(file: BaseFileText): void {
    const isShown = this.saved !== null && file.text === this.shownText && !this.current.changes;
    this.saved = file;
    this.newer = null;
    if (isShown) return;
    this.shownText = file.text;
    this.update({ base: parseIfValid(file.text), changes: null, obstacle: null, problem: null, hasConflict: false, changedOutside: false });
  }

  private showFile(file: BaseFileText): void {
    this.takeFile(file);
    this.update({ resets: this.current.resets + 1 });
    this.options.show(file.text);
  }

  private takeNewer(file: BaseFileText | null): void {
    this.newer = file;
    if (this.current.changedOutside !== (file !== null)) this.update({ changedOutside: file !== null });
  }

  private show(text: string, state: Partial<BaseDraftState>): void {
    this.shownText = text;
    this.update(state);
    this.options.show(text);
  }

  private update(change: Partial<BaseDraftState>): void {
    const next = { ...this.current, ...change };
    this.current = { ...next, canSave: !this.readOnly && next.changes !== null && next.obstacle === null };
    for (const listener of this.listeners) listener();
  }
}
