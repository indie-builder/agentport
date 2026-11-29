import { nativePluginInstallInputSchema, slugSchema } from '@agentport/shared';
import { Link } from '@tanstack/react-router';
import { Puzzle, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { z } from 'zod';
import { FormDialog, FormField } from '../../components/form-fields.js';
import { ListStateBoundary } from '../../components/list-scaffold.js';
import { Badge } from '../../components/ui/badge.js';
import { Button } from '../../components/ui/button.js';
import { FieldGroup } from '../../components/ui/field.js';
import { Input } from '../../components/ui/input.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs.js';
import {
  useImportNativePlugin,
  useInstallNativePlugin,
  useNativePlugins,
} from '../../lib/queries.js';
import { toast, toastError, toastSuccess } from '../../lib/toast.js';
import { useZodForm } from '../../lib/use-zod-form.js';

const installFormSchema = nativePluginInstallInputSchema.extend({
  slug: slugSchema.or(z.literal('')),
});

export function InstallPluginDialog({
  open,
  onClose,
  finalFocus,
  canImport,
}: {
  open: boolean;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
  canImport: boolean;
}) {
  const install = useInstallNativePlugin();
  const importNative = useImportNativePlugin();
  const [tab, setTab] = useState<'market' | 'installed'>('market');
  const [results, setResults] = useState<Array<{ id: string; name: string }>>([]);
  const remember = (plugin: { id: string; name: string }): void => {
    setResults((previous) =>
      previous.some((item) => item.id === plugin.id)
        ? previous
        : [...previous, { id: plugin.id, name: plugin.name }],
    );
  };
  const native = useNativePlugins(open && tab === 'installed');
  const pending = install.isPending || importNative.isPending;
  const form = useZodForm(installFormSchema, {
    defaultValues: { marketplace: '', plugin: '', slug: '' },
  });
  const errors = form.formState.errors;

  const submit = form.handleSubmit((values) => {
    if (pending) return;
    install.mutate(
      {
        marketplace: values.marketplace,
        plugin: values.plugin,
        ...(values.slug === '' ? {} : { slug: values.slug }),
      },
      {
        onSuccess: ({ plugin, warnings, reused }) => {
          toastSuccess(reused ? '已在插件库' : '已安装');
          for (const warning of warnings) toast.warning(warning);
          remember(plugin);
        },
        onError: toastError,
      },
    );
  });

  const addToLibrary = (pluginId: string): void => {
    if (pending) return;
    importNative.mutate(
      { pluginId },
      {
        onSuccess: ({ plugin, warnings, reused }) => {
          toastSuccess(reused ? '已在插件库' : '已加入插件库');
          for (const warning of warnings) toast.warning(warning);
          remember(plugin);
        },
        onError: toastError,
      },
    );
  };

  return (
    <FormDialog
      open={open}
      onClose={onClose}
      title="安装插件"
      formId="plugin-install-form"
      finalFocus={finalFocus}
      isSubmitting={pending}
      submitLabel="安装"
      submittingLabel="安装中…"
      {...(tab === 'market' ? { onSubmit: submit } : { footer: null })}
    >
      {results.length > 0 ? (
        <div role="status" className="flex flex-col gap-1 border-y py-2 text-sm">
          <span className="text-xs text-muted-foreground">已加入插件库，可继续打开详情：</span>
          {results.map((item) => (
            <Link
              key={item.id}
              to="/plugins/$pluginId"
              params={{ pluginId: item.id }}
              className="w-fit rounded-sm text-fg underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              打开「{item.name}」
            </Link>
          ))}
        </div>
      ) : null}
      <Tabs value={tab} onValueChange={(next) => setTab(next as 'market' | 'installed')}>
        <TabsList variant="line" aria-label="安装方式">
          <TabsTrigger value="market" disabled={pending}>
            从市场安装
          </TabsTrigger>
          <TabsTrigger value="installed" disabled={pending}>
            已安装
          </TabsTrigger>
        </TabsList>
        <TabsContent value="market">
          <FieldGroup>
            <FormField
              label="市场来源"
              htmlFor="plugin-marketplace"
              required
              disabled={pending}
              error={errors.marketplace?.message}
            >
              <Input
                id="plugin-marketplace"
                {...form.register('marketplace')}
                disabled={pending}
                required
                aria-required="true"
                aria-invalid={errors.marketplace ? true : undefined}
                placeholder="owner/repo 或 https://…"
              />
            </FormField>
            <FormField
              label="插件名"
              htmlFor="plugin-name-input"
              required
              disabled={pending}
              error={errors.plugin?.message}
            >
              <Input
                id="plugin-name-input"
                {...form.register('plugin')}
                disabled={pending}
                required
                aria-required="true"
                aria-invalid={errors.plugin ? true : undefined}
                placeholder="plugin-name"
              />
            </FormField>
            <FormField
              label="标识"
              htmlFor="plugin-slug-input"
              disabled={pending}
              error={errors.slug?.message}
            >
              <Input
                id="plugin-slug-input"
                {...form.register('slug')}
                disabled={pending}
                aria-invalid={errors.slug ? true : undefined}
                placeholder="可选，默认用插件清单里的名字"
              />
            </FormField>
          </FieldGroup>
        </TabsContent>
        <TabsContent value="installed">
          <div className="flex flex-col gap-3">
            <div className="flex justify-end">
              <Button
                variant="outline"
                size="sm"
                onClick={() => void native.refetch()}
                disabled={native.isFetching || pending}
              >
                <RefreshCw
                  data-icon="inline-start"
                  className={native.isFetching ? 'animate-spin' : undefined}
                  aria-hidden="true"
                />
                {native.isFetching ? '刷新中…' : '刷新'}
              </Button>
            </div>
            <ListStateBoundary
              isLoading={native.isPending}
              error={native.error}
              onRetry={() => void native.refetch()}
              loadingRows={2}
              isEmpty={native.data?.installed.length === 0}
              empty={{
                scale: 'inline',
                icon: <Puzzle aria-hidden="true" />,
                title: '还没有已安装的插件',
                action: (
                  <Button variant="outline" size="sm" onClick={() => setTab('market')}>
                    去市场浏览
                  </Button>
                ),
              }}
            >
              <ul aria-label="已安装的插件" className="divide-y divide-line border-y">
                {(native.data?.installed ?? []).map((item) => {
                  const importing =
                    importNative.isPending && importNative.variables?.pluginId === item.pluginId;
                  return (
                    <li
                      key={item.pluginId}
                      className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5 text-sm"
                    >
                      <span className="min-w-0 truncate font-mono" title={item.pluginId}>
                        {item.pluginId}
                      </span>
                      {item.version ? (
                        <span className="text-xs text-muted-foreground">{item.version}</span>
                      ) : null}
                      <div className="ml-auto">
                        {item.imported ? (
                          <Badge variant="secondary">已加入</Badge>
                        ) : canImport ? (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={pending}
                            aria-busy={importing}
                            onClick={() => addToLibrary(item.pluginId)}
                          >
                            {importing ? '加入中…' : '加入插件库'}
                          </Button>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </ListStateBoundary>
          </div>
        </TabsContent>
      </Tabs>
    </FormDialog>
  );
}
