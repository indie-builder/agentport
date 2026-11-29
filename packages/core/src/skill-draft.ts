interface DraftStep {
  kind: 'user' | 'assistant' | 'tool';
  text?: string;
  name?: string | null;
}

function slugify(value: string, fallback: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (cleaned === '') return fallback.slice(0, 64);
  return (/^[a-z0-9]/.test(cleaned) ? cleaned : `skill-${cleaned}`).slice(0, 64);
}

export function buildSkillDraft(input: { agentName: string; runId: string; steps: DraftStep[] }): {
  slug: string;
  name: string;
  description: string;
  body: string;
} {
  const prompt = input.steps.find((s) => s.kind === 'user' && s.text?.trim())?.text?.trim() ?? '';
  const assistantText = input.steps
    .filter((s) => s.kind === 'assistant' && s.text?.trim())
    .map((s) => s.text?.trim() ?? '')
    .join('\n\n')
    .trim();
  const tools = [
    ...new Set(input.steps.filter((s) => s.kind === 'tool' && s.name).map((s) => s.name ?? '')),
  ];

  const task =
    (prompt.split('\n').find((line) => line.trim() !== '') ?? prompt).trim() ||
    `运行 ${input.runId}`;
  const name = `${input.agentName} · ${task}`.slice(0, 120);
  const description =
    (task.length > 140 ? `${task.slice(0, 137)}…` : task) || '从一次运行沉淀的技能';

  const sections = ['## 适用场景', prompt || '（原始任务已不可用）'];
  if (tools.length > 0) sections.push('## 使用到的工具', tools.map((t) => `- \`${t}\``).join('\n'));
  if (assistantText) {
    sections.push(
      '## 参考做法',
      assistantText.length > 4000 ? `${assistantText.slice(0, 4000)}…` : assistantText,
    );
  }
  return {
    slug: slugify(`${input.agentName}-${task}`, `run-${input.runId.slice(-8)}`),
    name,
    description,
    body: `# ${name}\n\n${sections.join('\n\n')}\n`,
  };
}
