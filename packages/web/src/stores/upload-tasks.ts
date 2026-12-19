import { create } from 'zustand';

export type UploadTaskPhase = 'queued' | 'uploading' | 'processing' | 'succeeded' | 'failed' | 'cancelled';

export interface UploadTaskItem {
  id: string;
  baseId: string;
  baseName: string;
  filename: string;
  sizeBytes: number;
  folderId: string | null;
  tags: string[];
  phase: UploadTaskPhase;
  progress: number;
  step?: string | null | undefined;
  documentId?: string | undefined;
  jobId?: string | undefined;
  error?: string | undefined;
  createdAt: number;
  updatedAt: number;
}

export interface EnqueueUploadTaskInput {
  id?: string;
  baseId: string;
  baseName: string;
  filename: string;
  sizeBytes?: number;
  folderId?: string | null;
  tags?: string[];
  phase?: UploadTaskPhase;
  progress?: number;
  documentId?: string;
  jobId?: string;
  retryUpload?: () => Promise<void>;
}

const retryHandlers = new Map<string, () => Promise<void>>();
const MAX_TASKS = 80;

export const isActiveUploadPhase = (phase: UploadTaskPhase): boolean =>
  phase === 'queued' || phase === 'uploading' || phase === 'processing';

interface UploadTasksState {
  tasks: UploadTaskItem[];
  expanded: boolean;
  enqueueTasks: (items: readonly EnqueueUploadTaskInput[]) => string[];
  updateTask: (id: string, patch: Partial<Omit<UploadTaskItem, 'id' | 'createdAt'>>) => void;
  removeTask: (id: string) => void;
  clearFinished: () => void;
  setExpanded: (expanded: boolean) => void;
  retryTaskUpload: (id: string) => Promise<boolean>;
  hasUploadRetry: (id: string) => boolean;
}

export const useUploadTasksStore = create<UploadTasksState>((set) => ({
  tasks: [],
  expanded: false,
  enqueueTasks: (inputs) => {
    const now = Date.now();
    const created: UploadTaskItem[] = inputs.map((input) => {
      const id = input.id ?? `ut_${crypto.randomUUID()}`;
      if (input.retryUpload) retryHandlers.set(id, input.retryUpload);
      return {
        id,
        baseId: input.baseId,
        baseName: input.baseName,
        filename: input.filename,
        sizeBytes: input.sizeBytes ?? 0,
        folderId: input.folderId ?? null,
        tags: input.tags ?? [],
        phase: input.phase ?? 'queued',
        progress: input.progress ?? 0,
        ...(input.documentId ? { documentId: input.documentId } : {}),
        ...(input.jobId ? { jobId: input.jobId } : {}),
        createdAt: now,
        updatedAt: now,
      };
    });
    set((state) => {
      const next = [...created, ...state.tasks].slice(0, MAX_TASKS);
      const kept = new Set(next.map((t) => t.id));
      for (const k of retryHandlers.keys()) {
        if (!kept.has(k)) retryHandlers.delete(k);
      }
      return { tasks: next };
    });
    return created.map((t) => t.id);
  },
  updateTask: (id, patch) =>
    set((state) => ({
      tasks: state.tasks.map((t) => (t.id === id ? { ...t, ...patch, updatedAt: Date.now() } : t)),
    })),
  removeTask: (id) => {
    retryHandlers.delete(id);
    set((state) => ({ tasks: state.tasks.filter((t) => t.id !== id) }));
  },
  clearFinished: () =>
    set((state) => {
      const next = state.tasks.filter((t) => isActiveUploadPhase(t.phase));
      const kept = new Set(next.map((t) => t.id));
      for (const k of retryHandlers.keys()) {
        if (!kept.has(k)) retryHandlers.delete(k);
      }
      return { tasks: next };
    }),
  setExpanded: (expanded) => set({ expanded }),
  retryTaskUpload: async (id) => {
    const handler = retryHandlers.get(id);
    if (!handler) return false;
    await handler();
    return true;
  },
  hasUploadRetry: (id) => retryHandlers.has(id),
}));
