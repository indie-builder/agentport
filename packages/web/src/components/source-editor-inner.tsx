import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { bracketMatching, indentOnInput } from '@codemirror/language';
import { search, searchKeymap } from '@codemirror/search';
import { Compartment, EditorState, type Extension, Transaction } from '@codemirror/state';
import { EditorView, keymap, lineNumbers } from '@codemirror/view';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import type { SourceEditorProps } from './source-editor-props.js';

type InnerProps = Omit<SourceEditorProps, 'className'>;
const langExt = (l: InnerProps['language']): Extension => (l === 'json' ? json() : l === 'markdown' ? markdown() : []);

const editorTheme = EditorView.theme({
  '&': { color: 'var(--color-fg)', backgroundColor: 'transparent' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: 'inherit', overflow: 'auto' },
  '.cm-content': {
    padding: '0.5rem 0.625rem',
    caretColor: 'var(--color-fg)',
    minHeight: '4rem',
    outline: 'none',
  },
  '.cm-gutters': {
    backgroundColor: 'transparent',
    color: 'var(--color-muted-foreground)',
    border: 'none',
  },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 0.25rem 0 0.5rem', minWidth: '1.5rem' },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'transparent' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': {
    backgroundColor: 'var(--color-selected)',
  },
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
  '.cm-panel.cm-search .cm-textfield': {
    padding: '0.125rem 0.375rem',
    border: '1px solid var(--color-input)',
  },
  '.cm-panel.cm-search .cm-textfield:focus-visible': {
    borderColor: 'var(--color-input-focus)',
    outline: 'none',
  },
  '.cm-panel.cm-search button': { border: '1px solid var(--color-line)' },
  '.cm-searchMatch, .cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'var(--color-selected)',
  },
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
}: InnerProps) {
  const host = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const syncing = useRef(false);
  const handlers = useRef({ onChange, onBlur });
  useEffect(() => {
    handlers.current = { onChange, onBlur };
  }, [onChange, onBlur]);

  const [c] = useState(() => ({
    ro: new Compartment(),
    ed: new Compartment(),
    lang: new Compartment(),
    attrs: new Compartment(),
  }));
  const attrs = useMemo(() => {
    const out: Record<string, string> = {};
    if (id) out.id = id;
    if (label) out['aria-label'] = label;
    if (describedBy) out['aria-describedby'] = describedBy;
    if (invalid) out['aria-invalid'] = 'true';
    if (disabled) out['aria-disabled'] = 'true';
    return out;
  }, [id, label, describedBy, invalid, disabled]);
  const [init] = useState(() => ({ value, disabled, readOnly, language, attrs }));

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
          keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
          phrases,
          EditorView.lineWrapping,
          editorTheme,
          c.ro.of(EditorState.readOnly.of(init.disabled || init.readOnly)),
          c.ed.of(EditorView.editable.of(!init.disabled)),
          c.lang.of(langExt(init.language)),
          c.attrs.of(EditorView.contentAttributes.of(init.attrs)),
          EditorView.updateListener.of((u) => {
            if (u.docChanged && !syncing.current) handlers.current.onChange(u.state.doc.toString());
          }),
          EditorView.domEventHandlers({
            blur: () => {
              handlers.current.onBlur?.();
              return false;
            },
          }),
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
        c.lang.reconfigure(langExt(language)),
        c.attrs.reconfigure(EditorView.contentAttributes.of(attrs)),
      ],
    });
  }, [c, attrs, disabled, readOnly, language]);

  return <div ref={host} className="min-w-0 flex-1" />;
}
