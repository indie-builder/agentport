import { Plus, Trash2 } from 'lucide-react';
import {
  type Control,
  Controller,
  type FieldErrors,
  type UseFormClearErrors,
} from 'react-hook-form';
import { FormField, SelectInput } from '../../../components/form-fields.js';
import { Button } from '../../../components/ui/button.js';
import { FieldError } from '../../../components/ui/field.js';
import { Input } from '../../../components/ui/input.js';
import { Switch } from '../../../components/ui/switch.js';
import {
  type RangeDraft,
  type RangeKind,
  rangeKindLabel,
  type SourceFormValues,
  type SourceType,
} from './source-adapters.js';

export const RANGE_EXTERNAL_LABELS: Record<RangeKind, string> = {
  wiki_space: '空间 ID',
  wiki_node: '节点 Token',
  drive_folder: '目录 Token',
  gitlab_project: 'Project ID',
  github_repo: '仓库',
  feed: 'Feed 地址',
  notion_page: '页面 UUID',
  notion_database: '数据库 UUID',
  notion_data_source: '数据源 UUID',
  confluence_space: '空间 ID',
  confluence_page: '页面 ID',
  yuque_repo: '知识库 ID',
  dingtalk_workspace: '知识空间 ID',
  dingtalk_node: '节点 ID',
  ima_kb: '知识库 ID',
  seafile_repo: '库 ID',
  nextcloud_path: '目录路径',
};

export function seafilePathIssue(paths: string[]): string | null {
  if (paths.some((p) => p.trim() === '/')) return null;
  if (paths.length === 0 || paths.some((p) => p.trim().replace(/^\/+|\/+$/g, '') === '')) {
    return '每个 Seafile 范围都需要目录根；全库请填 /';
  }
  if (paths.some((p) => /[\\\0]/.test(p) || p.split('/').some((seg) => seg === '..'))) {
    return 'Seafile 路径不能包含反斜杠或 ..';
  }
  return null;
}

export function newRangeDraft(kind: RangeKind): RangeDraft {
  return {
    clientId: crypto.randomUUID(),
    kind,
    externalId: '',
    ref: null,
    paths: kind === 'seafile_repo' ? ['/'] : [],
    enabled: true,
  };
}

export function rangeIssue(type: SourceType, ranges: RangeDraft[]): string | null {
  if (ranges.length === 0) return '至少需要一个范围';
  if (ranges.some((r) => r.externalId.trim() === '')) return '每个范围都需要外部 ID';
  // GitLab 的来源级 config.ref 由范围回填；空 ref 会静默改到默认分支。
  if (type === 'gitlab' && ranges.some((r) => !r.ref?.trim())) return '每个 GitLab 范围都需要 Ref';
  if (type === 'yuque' && ranges.some((r) => !/^[1-9]\d*$/.test(r.externalId.trim()))) {
    return '语雀知识库 ID 需为正整数';
  }
  if (type === 'nextcloud' && ranges.some((r) => !r.externalId.trim().startsWith('/'))) {
    return 'Nextcloud 目录路径需以 / 开头';
  }
  if (type === 'seafile') {
    const issue = ranges.map((r) => seafilePathIssue(r.paths)).find((v) => v !== null);
    if (issue) return issue;
  }
  if (!ranges.some((r) => r.enabled)) return '至少需要一个启用的范围';
  return null;
}

export function SourceRangesField({
  control,
  type,
  kinds,
  disabled,
  errors,
  clearErrors,
}: {
  control: Control<SourceFormValues>;
  type: SourceType;
  kinds: RangeKind[];
  disabled: boolean;
  errors: FieldErrors<SourceFormValues>;
  clearErrors: UseFormClearErrors<SourceFormValues>;
}) {
  return (
    <Controller
      control={control}
      name="ranges"
      render={({ field }) => {
        const rangesErrors = errors.ranges;
        const ranges = field.value;
        const patch = (index: number, next: Partial<RangeDraft>) => {
          if (errors.ranges) clearErrors('ranges');
          field.onChange(ranges.map((r, i) => (i === index ? { ...r, ...next } : r)));
        };
        const structuralIssue =
          ranges.length === 0
            ? '至少需要一个范围'
            : !ranges.some((r) => r.enabled)
              ? '至少需要一个启用的范围'
              : null;
        const bannerError = structuralIssue ?? rangesErrors?.root?.message ?? null;
        return (
          <>
            <div className="flex flex-col gap-2">
              {ranges.map((range, index) => {
                const err = rangesErrors?.[index];
                return (
                  <div
                    key={range.clientId}
                    className="flex flex-col gap-2 rounded-item border border-line p-2.5"
                  >
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-muted-foreground">范围 {index + 1}</span>
                      <Switch
                        id={`source-range-${index}-enabled`}
                        size="sm"
                        checked={range.enabled}
                        disabled={disabled}
                        aria-label={`启用范围 ${index + 1}`}
                        onCheckedChange={(checked) => patch(index, { enabled: checked })}
                      />
                      <span className="text-xs text-muted-foreground">
                        {range.enabled ? '启用' : '停用'}
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className="ml-auto"
                        aria-label={`删除范围 ${index + 1}`}
                        disabled={disabled}
                        onClick={() => {
                          if (errors.ranges) clearErrors('ranges');
                          field.onChange(ranges.filter((_, i) => i !== index));
                        }}
                      >
                        <Trash2 />
                      </Button>
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2">
                      {kinds.length > 1 ? (
                        <FormField
                          label="类型"
                          htmlFor={`source-range-${index}-kind`}
                          className="gap-1.5"
                        >
                          <SelectInput
                            id={`source-range-${index}-kind`}
                            value={range.kind}
                            disabled={disabled}
                            onValueChange={(next) => patch(index, { kind: next as RangeKind })}
                            options={kinds.map((k) => ({ value: k, label: rangeKindLabel[k] }))}
                          />
                        </FormField>
                      ) : null}
                      <FormField
                        label={RANGE_EXTERNAL_LABELS[range.kind]}
                        htmlFor={`source-range-${index}-external`}
                        required
                        error={err?.externalId?.message}
                        className="gap-1.5"
                      >
                        <Input
                          id={`source-range-${index}-external`}
                          value={range.externalId}
                          disabled={disabled}
                          aria-invalid={Boolean(err?.externalId)}
                          onChange={(e) => patch(index, { externalId: e.target.value })}
                          placeholder={
                            range.kind === 'github_repo'
                              ? 'owner/repo'
                              : range.kind === 'nextcloud_path'
                                ? '/培训资料'
                                : undefined
                          }
                          className="font-mono"
                        />
                      </FormField>
                      {type === 'github' || type === 'gitlab' ? (
                        <>
                          <FormField
                            label="Ref"
                            htmlFor={`source-range-${index}-ref`}
                            required={type === 'gitlab'}
                            error={err?.ref?.message}
                            className="gap-1.5"
                          >
                            <Input
                              id={`source-range-${index}-ref`}
                              value={range.ref ?? ''}
                              disabled={disabled}
                              aria-invalid={Boolean(err?.ref)}
                              onChange={(e) => patch(index, { ref: e.target.value.trim() || null })}
                              placeholder={type === 'github' ? '留空使用默认分支' : '例如 main'}
                              className="font-mono"
                            />
                          </FormField>
                          <FormField
                            label="Paths"
                            htmlFor={`source-range-${index}-paths`}
                            description={`目录或文件前缀；留空读取${type === 'gitlab' ? '整个项目' : '整个仓库'}；仅同步文本文件。`}
                            className="gap-1.5 sm:col-span-2"
                          >
                            <Input
                              id={`source-range-${index}-paths`}
                              value={range.paths.join(', ')}
                              disabled={disabled}
                              onChange={(e) =>
                                patch(index, {
                                  paths: e.target.value
                                    .split(',')
                                    .map((p) => p.trim())
                                    .filter(Boolean),
                                })
                              }
                              placeholder={
                                type === 'github'
                                  ? '用逗号分隔，留空表示仓库全部路径'
                                  : '用逗号分隔，留空表示项目全部路径'
                              }
                              className="font-mono"
                            />
                          </FormField>
                        </>
                      ) : null}
                      {type === 'seafile' ? (
                        <FormField
                          label="目录根"
                          htmlFor={`source-range-${index}-paths`}
                          description="/ 表示整个库；子目录按库内相对路径填写，例如 /Documents。"
                          error={err?.paths?.message}
                          className="gap-1.5 sm:col-span-2"
                        >
                          <Input
                            id={`source-range-${index}-paths`}
                            value={range.paths.join(', ')}
                            disabled={disabled}
                            aria-invalid={Boolean(err?.paths)}
                            onChange={(e) =>
                              patch(index, {
                                paths: e.target.value.split(',').map((p) => p.trim()),
                              })
                            }
                            placeholder="/ 表示整个库，或用逗号分隔多个库内相对目录"
                            className="font-mono"
                          />
                        </FormField>
                      ) : null}
                    </div>
                  </div>
                );
              })}
              <div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={disabled}
                  onClick={() => {
                    if (errors.ranges) clearErrors('ranges');
                    field.onChange([...ranges, newRangeDraft(kinds[0] as RangeKind)]);
                  }}
                >
                  <Plus data-icon="inline-start" aria-hidden="true" /> 添加范围
                </Button>
              </div>
            </div>
            {bannerError ? (
              <FieldError id="knowledge-source-ranges-error">{bannerError}</FieldError>
            ) : null}
          </>
        );
      }}
    />
  );
}
