import { EvalFromRunDialog } from '../../components/run/eval-from-run-dialog.js';
import type { EvalCase, EvalSampleCandidate } from '../../lib/api.js';
import { CaseDialog } from './case-dialog.js';
import { DeleteCaseDialog } from './delete-case-dialog.js';
import { SampleRunsDialog } from './sample-runs-dialog.js';

export type EvalModal =
  | { kind: 'create'; agentId: string }
  | { kind: 'edit'; testCase: EvalCase }
  | { kind: 'sample'; agentId: string }
  | { kind: 'from-run'; candidate: EvalSampleCandidate }
  | { kind: 'delete'; testCase: EvalCase }
  | null;

export function EvalDialogs({
  modal,
  setModal,
  finalFocus,
}: {
  modal: EvalModal;
  setModal: (next: EvalModal) => void;
  finalFocus: () => HTMLElement | null;
}) {
  const close = (): void => setModal(null);
  if (!modal) return null;

  switch (modal.kind) {
    case 'create':
      return <CaseDialog agentId={modal.agentId} finalFocus={finalFocus} onClose={close} />;
    case 'edit':
      return <CaseDialog testCase={modal.testCase} finalFocus={finalFocus} onClose={close} />;
    case 'sample':
      return (
        <SampleRunsDialog
          agentId={modal.agentId}
          finalFocus={finalFocus}
          onConvert={(candidate) => setModal({ kind: 'from-run', candidate })}
          onClose={close}
        />
      );
    case 'from-run':
      return (
        <EvalFromRunDialog
          runId={modal.candidate.runId}
          conversationTitle={modal.candidate.title}
          prompt={modal.candidate.prompt}
          finalFocus={finalFocus}
          onClose={close}
        />
      );
    case 'delete':
      return <DeleteCaseDialog testCase={modal.testCase} finalFocus={finalFocus} onClose={close} />;
  }
}
