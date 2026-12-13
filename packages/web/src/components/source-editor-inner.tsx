import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { bracketMatching, indentOnInput } from '@codemirror/language';
import { search, searchKeymap } from '@codemirror/search';
import { Compartment, EditorState, type Extension, Transaction } from '@codemirror/state';
import { EditorView, keymap, lineNumbers } from '@codemirror/view';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import type { SourceEditorProps } from './source-editor-props.js';

type InnerProps = Omit<SourceEditorProps, 'className'>;
const langCache = new Map<'json' | 'markdown', Promise<Extension>>();
const loadLangExt = (l: InnerProps['language']): Promise<Extension> => {
  if (l !== 'json' && l !== 'markdown') return Promise.resolve([]);
  const cached = langCache.get(l);
  if (cached) return cached;
  const loader =
    l === 'json'
      ? import('@codemirror/lang-json').then((m) => m.json())
      : import('@codemirror/lang-markdown').then((m) => m.markdown());
  const promise = loader.catch((err) => {
    langCache.delete(l);
    throw err;
  });
  langCache.set(l, promise);
  return promise;
};

const editorTheme = EditorView.theme({
  '&': { color: 'var(--color-fg)', backgroundColor: 'transparent' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: 'inherit', overflow: 'auto' },
  '.cm-content': { padding: '0.5rem 0.625rem', caretColor: 'var(--color-fg)', minHeight: '4rem', outline: 'none' },
  '.cm-gutters': { backgroundColor: 'transparent', color: 'var(--color-muted-foreground)', border: 'none' },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 0.25rem 0 0.5rem', minWidth: '1.5rem' },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'transparent' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: 'var(--color-selected)' },
  '.cm-cursor': { borderLeftColor: 'var(--color-fg)' },
  '.cm-panels': { backgroundColor: 'var(--color-surface)', color: 'var(--color-fg)' },
  '.cm-panel.cm-search': {
    backgroundColor: 'var(--color-surface)',
    borderTop: '1px solid var(--color-line)',
    padding: '0.25rem 0.5rem',
    fontSize: 'var(--text-sm)',
  },
  '.cm-panel.cm-search input, .cm-panel.cm-search button': {
    fontFamily: 'inherit',
    fontSize: 'inherit',
    color: 'var(--color-fg)',
    backgroundColor: 'transparent',
    borderRadius: 'var(--radius-md)',
  },
  '.cm-panel.cm-search .cm-textfield': { padding: '0.125rem 0.375rem', border: '1px solid var(--color-input)' },
  '.cm-panel.cm-search .cm-textfield:focus-visible': { borderColor: 'var(--color-input-focus)', outline: 'none' },
  '.cm-panel.cm-search button': { border: '1px solid var(--color-line)' },
  '.cm-searchMatch, .cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'var(--color-selected)' },
  '.cm-selectionMatch': { backgroundColor: 'var(--color-hover)' },
  '&.cm-focused .cm-matchingBracket': {
    backgroundColor: 'var(--color-selected)',
    outline: '1px solid var(--color-line-strong)',
  },
  '&.cm-focused .cm-nonmatchingBracket': { backgroundColor: 'var(--color-danger-soft)' },
});

const phrases = EditorState.phrases.of({
  Find: '查找',
  Replace: '替换',
  next: '下一个',
  previous: '上一个',
  all: '全部',
  'match case': '区分大小写',
  regexp: '正则',
  'by word': '整词',
  replace: '替换',
  'replace all': '全部替换',
  close: '关闭',
  'Go to line': '跳转到行',
  go: '跳转',
});

export function SourceEditorInner({
  value,
  onChange,
  id,
  'aria-label': label,
  'aria-describedby': describedBy,
  'aria-invalid': invalid = false,
  disabled = false,
  readOnly = false,
  language = 'text',
  onBlur,
  onModEnter,
}: InnerProps) {
  const host = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const syncing = useRef(false);
  const handlers = useRef({ onChange, onBlur, onModEnter });
  useEffect(() => {
    handlers.current = { onChange, onBlur, onModEnter };
  }, [onChange, onBlur, onModEnter]);

  const [c] = useState(() => ({
    ro: new Compartment(),
    ed: new Compartment(),
    lang: new Compartment(),
    attrs: new Compartment(),
  }));
  const attrs = useMemo(
    () => ({
      ...(id ? { id } : {}),
      ...(label ? { 'aria-label': label } : {}),
      ...(describedBy ? { 'aria-describedby': describedBy } : {}),
      ...(invalid ? { 'aria-invalid': 'true' } : {}),
      ...(disabled ? { 'aria-disabled': 'true' } : {}),
    }),
    [id, label, describedBy, invalid, disabled],
  );
  const [init] = useState(() => ({ value, disabled, readOnly, attrs }));

  useLayoutEffect(() => {
    if (!host.current) return;
    const view = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: init.value,
        extensions: [
          lineNumbers(),
          history(),
          bracketMatching(),
          indentOnInput(),
          search(),
          keymap.of([
            {
              key: 'Mod-Enter',
              run: () => {
                if (!handlers.current.onModEnter) return false;
                handlers.current.onModEnter();
                return true;
              },
            },
            ...defaultKeymap,
            ...historyKeymap,
            ...searchKeymap,
          ]),
          phrases,
          EditorView.lineWrapping,
          editorTheme,
          c.ro.of(EditorState.readOnly.of(init.disabled || init.readOnly)),
          c.ed.of(EditorView.editable.of(!init.disabled)),
          c.lang.of([]),
          c.attrs.of(EditorView.contentAttributes.of(init.attrs)),
          EditorView.updateListener.of(
            (u) => u.docChanged && !syncing.current && handlers.current.onChange(u.state.doc.toString()),
          ),
          EditorView.domEventHandlers({ blur: () => (handlers.current.onBlur?.(), false) }),
        ],
      }),
    });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [c, init]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || view.state.doc.toString() === value) return;
    syncing.current = true;
    try {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: value },
        annotations: Transaction.addToHistory.of(false),
      });
    } finally {
      syncing.current = false;
    }
  }, [value]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: [
        c.ro.reconfigure(EditorState.readOnly.of(disabled || readOnly)),
        c.ed.reconfigure(EditorView.editable.of(!disabled)),
        c.attrs.reconfigure(EditorView.contentAttributes.of(attrs)),
      ],
    });
  }, [c, attrs, disabled, readOnly]);

  useEffect(() => {
    if (language !== 'json' && language !== 'markdown') {
      viewRef.current?.dispatch({ effects: c.lang.reconfigure([]) });
      return;
    }
    let cancelled = false;
    void loadLangExt(language)
      .then((ext) => {
        if (!cancelled) viewRef.current?.dispatch({ effects: c.lang.reconfigure(ext) });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [c, language]);

  return <div ref={host} className="min-w-0 flex-1" />;
}
