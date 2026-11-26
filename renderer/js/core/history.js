// Linear undo/redo stack used by DocModel (ARCHITECTURE.md §4.3).
// Entries are opaque to this module: { label, before, after, beforeRev, afterRev } (structural snapshots).
// The stack is bounded: once `limit` steps are stored the oldest one is dropped.

export const DEFAULT_HISTORY_LIMIT = 100;

export function createHistory({ limit = DEFAULT_HISTORY_LIMIT } = {}) {
  const undoStack = [];
  const redoStack = [];

  return {
    limit,
    /** Records a new step; anything that could be redone is discarded. */
    push(entry) {
      undoStack.push(entry);
      redoStack.length = 0;
      while (undoStack.length > limit) undoStack.shift();
    },
    /** Moves the latest step to the redo stack and returns it (null when there is nothing to undo). */
    undo() {
      const entry = undoStack.pop() || null;
      if (entry) redoStack.push(entry);
      return entry;
    },
    redo() {
      const entry = redoStack.pop() || null;
      if (entry) undoStack.push(entry);
      return entry;
    },
    clear() {
      undoStack.length = 0;
      redoStack.length = 0;
    },
    get canUndo() {
      return undoStack.length > 0;
    },
    get canRedo() {
      return redoStack.length > 0;
    },
    get undoLabel() {
      return undoStack.length ? undoStack[undoStack.length - 1].label : '';
    },
    get redoLabel() {
      return redoStack.length ? redoStack[redoStack.length - 1].label : '';
    },
    get size() {
      return undoStack.length;
    },
  };
}
