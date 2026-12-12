import { createContext, useContext, useEffect } from 'react';

export interface DocumentTitleApi {
  active: boolean;
  setTitle: (owner: symbol, title: string | null) => void;
}

const NOOP_API: DocumentTitleApi = {
  active: false,
  setTitle: () => undefined,
};

export const DocumentTitleContext = createContext<DocumentTitleApi>(NOOP_API);

export function useDocumentTitle(title: string | null | undefined): void {
  const api = useContext(DocumentTitleContext);
  const trimmed = title?.trim() || null;
  useEffect(() => {
    if (!api.active) return;
    const owner = Symbol();
    api.setTitle(owner, trimmed);
    return () => api.setTitle(owner, null);
  }, [api, trimmed]);
}
