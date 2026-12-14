import { useRef, useState } from 'react';

const draftKey = (id: string) => `chrona.chat.draft.${id}`;
const submittedKey = (id: string) => `chrona.chat.submitted.${id}`;

export function useDraftStorage() {
  const [unsaved, setUnsaved] = useState(new Set<string>());
  const [storage] = useState(() => {
    const drafts = new Map<string, string>();
    const listeners = new Set<() => void>();
    const storedDraft = (id: string) => drafts.get(id) ?? sessionStorage.getItem(draftKey(id));
    function persist(id: string, write: () => void) {
      let failed = false;
      try { write(); } catch { failed = true; }
      setUnsaved(previous => {
        if (previous.has(id) === failed) return previous;
        const next = new Set(previous);
        if (failed) next.add(id); else next.delete(id);
        return next;
      });
    }
    return {
      markSubmitted(id: string, key: string) {
        try { sessionStorage.setItem(submittedKey(id), key); } catch { /* Keep the in-memory edit identity. */ }
      },
      wasSubmitted(id: string, key: string) { return sessionStorage.getItem(submittedKey(id)) === key; },
      subscribe(onChange: () => void) {
        listeners.add(onChange);
        return () => { listeners.delete(onChange); };
      },
      readDraft(id: string, saved?: string) {
        return storedDraft(id) ?? saved ?? '';
      },
      saveDraft(id: string, text: string) {
        drafts.set(id, text);
        persist(id, () => {
          sessionStorage.removeItem(submittedKey(id));
          if (text || id) sessionStorage.setItem(draftKey(id), text);
          else sessionStorage.removeItem(draftKey(id));
        });
        for (const listener of listeners) listener();
      },
      deleteDraft(id: string) {
        persist(id, () => {
          sessionStorage.removeItem(submittedKey(id));
          sessionStorage.removeItem(draftKey(id));
        });
        drafts.delete(id);
        for (const listener of listeners) listener();
      },
      storedDraft,
    };
  });
  const draftEdits = useRef(new Map<string, number>());
  const draftVersion = useRef(0);
  return { ...storage, unsaved, draftEdits, draftVersion };
}
