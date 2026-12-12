import { useState } from 'react';

const draftKey = (id: string) => `chrona.chat.draft.${id}`;
const storedDraft = (id: string) => sessionStorage.getItem(draftKey(id));

export function useDraftStorage() {
  const [storage] = useState(() => {
    const drafts = new Map<string, string>();
    const listeners = new Set<() => void>();
    return {
      subscribe(onChange: () => void) {
        listeners.add(onChange);
        return () => { listeners.delete(onChange); };
      },
      readDraft(id: string, saved?: string) {
        return drafts.get(id) ?? storedDraft(id) ?? saved ?? '';
      },
      saveDraft(id: string, text: string) {
        if (text || id) sessionStorage.setItem(draftKey(id), text);
        else sessionStorage.removeItem(draftKey(id));
        drafts.set(id, text);
        for (const listener of listeners) listener();
      },
      deleteDraft(id: string) {
        sessionStorage.removeItem(draftKey(id));
        drafts.delete(id);
        for (const listener of listeners) listener();
      },
      storedDraft,
    };
  });
  return storage;
}
