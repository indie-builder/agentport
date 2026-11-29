import { Search } from 'lucide-react';
import { useState } from 'react';
import { useKnowledgeFaqTest } from '../../../lib/queries.js';
import { FormField, NumberField } from '../../form-fields.js';
import { ListStateBoundary } from '../../list-scaffold.js';
import { PageSection } from '../../page.js';
import { SearchInput } from '../../search-input.js';
import { Button } from '../../ui/button.js';
import { Switch } from '../../ui/switch.js';
import { FaqRetrievalControls } from '../knowledge-search.js';
import { KnowledgeSearchResults } from '../knowledge-search-results.js';

export function FaqTest({ baseId }: { baseId: string }) {
  const [draft, setDraft] = useState('');
  const [term, setTerm] = useState('');
  const [rerank, setRerank] = useState(true);
  const [minVectorScore, setMinVectorScore] = useState(0.3);
  const [faqOptions, setFaqOptions] = useState<{
    onlyRecommended?: boolean | undefined;
    faqPriority?: boolean | undefined;
    faqDirectAnswerThreshold?: number | undefined;
  }>({});
  const result = useKnowledgeFaqTest(baseId, {
    q: term,
    rerank,
    minVectorScore,
    ...faqOptions,
  });
  return (
    <PageSection title="命中测试" divided>
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const next = draft.trim();
          if (next === term) {
            if (next !== '') void result.refetch();
            return;
          }
          setTerm(next);
        }}
      >
        <SearchInput
          label="FAQ 命中测试"
          placeholder="输入用户问法…"
          value={draft}
          onChange={setDraft}
          className="min-w-48 flex-1 sm:max-w-md"
        />
        <span className="flex items-center gap-2 text-sm text-muted-foreground">
          <Switch checked={rerank} onCheckedChange={setRerank} aria-label="启用重排" /> 重排
        </span>
        <FormField label="向量门槛" htmlFor="faq-test-threshold" className="w-32 gap-1">
          <NumberField
            id="faq-test-threshold"
            min={-1}
            max={1}
            step={0.05}
            value={minVectorScore}
            onValueChange={(next) => setMinVectorScore(next ?? 0.3)}
          />
        </FormField>
        <FaqRetrievalControls
          idPrefix="faq-test"
          value={faqOptions}
          onChange={(patch) => setFaqOptions((current) => ({ ...current, ...patch }))}
        />
        <Button type="submit" disabled={draft.trim() === ''}>
          <Search data-icon="inline-start" aria-hidden="true" /> 测试
        </Button>
      </form>
      {term === '' ? null : (
        <ListStateBoundary
          isLoading={result.isPending}
          error={result.error}
          onRetry={() => void result.refetch()}
          loadingRows={2}
          isEmpty={false}
        >
          {result.data ? (
            <KnowledgeSearchResults result={result.data} emptyTitle="没有命中 FAQ" />
          ) : null}
        </ListStateBoundary>
      )}
    </PageSection>
  );
}
