import { ariaKeyshortcuts, formatShortcut, type shortcuts } from '@ui-sdk/react/shortcuts';

import { DialogShell } from './dialog-shell.js';
import { Dialog } from './ui/dialog.js';

const isMac = formatShortcut('mod').includes('⌘');
const LABELS: Record<string, string> = {
  Meta: isMac ? '⌘' : 'Ctrl',
  Control: isMac ? '⌃' : 'Ctrl',
  Alt: isMac ? '⌥' : 'Alt',
  Shift: isMac ? '⇧' : 'Shift',
  Enter: 'Enter',
  Escape: 'Esc',
  Backspace: isMac ? '⌫' : 'Backspace',
  Delete: isMac ? '⌦' : 'Del',
  Tab: 'Tab',
  Space: 'Space',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  PageUp: 'PgUp',
  PageDown: 'PgDn',
  Home: 'Home',
  End: 'End',
};

export function KeyboardShortcutsDialog({
  open,
  onOpenChange,
  items,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: ReturnType<typeof shortcuts.list>;
}) {
  const groups = [
    {
      title: '全局',
      items: items.flatMap((i) => (i.description ? [{ label: i.description, keys: i.keys }] : [])),
    },
    {
      title: '对话输入',
      items: [
        { label: '发送消息', keys: 'enter' },
        { label: '换行', keys: 'shift+enter' },
      ],
    },
    { title: '通用', items: [{ label: '关闭弹层', keys: 'escape' }] },
  ].filter((g) => g.items.length > 0);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogShell title="键盘快捷键">
        <div className="flex flex-col gap-4">
          {groups.map((g) => (
            <section key={g.title} className="flex flex-col gap-1">
              <h3 className="text-xs text-muted-foreground">{g.title}</h3>
              {g.items.map((item) => (
                <div key={item.keys} className="flex items-center justify-between gap-4 py-1.5">
                  <span className="text-sm text-fg">{item.label}</span>
                  <span className="flex items-center gap-1">
                    {item.keys.split('+').map((t) => {
                      const c = ariaKeyshortcuts(t);
                      return (
                        <kbd
                          key={t}
                          className="inline-flex h-[22px] min-w-[22px] items-center justify-center rounded-tag border border-line bg-sunken px-1.5 font-mono text-2xs leading-none text-fg"
                        >
                          {LABELS[c] ?? c}
                        </kbd>
                      );
                    })}
                  </span>
                </div>
              ))}
            </section>
          ))}
        </div>
      </DialogShell>
    </Dialog>
  );
}
