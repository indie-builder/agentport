import { z } from 'zod';
import { nonBlankStr, reqStr } from './schema-helpers.js';

export const QUESTION_LIMITS = {
  questions: 4,
  options: 4,
  header: 12,
  question: 2_000,
  optionLabel: 200,
  optionDescription: 1_000,
  answer: 2_000,
  responseBytes: 8 * 1_024,
} as const;

export const nativeQuestionSchema = z.object({
  question: nonBlankStr(QUESTION_LIMITS.question),
  header: nonBlankStr(QUESTION_LIMITS.header),
  options: z
    .array(
      z.object({
        label: nonBlankStr(QUESTION_LIMITS.optionLabel),
        description: z.string().max(QUESTION_LIMITS.optionDescription),
      }),
    )
    .min(2)
    .max(QUESTION_LIMITS.options),
  multiSelect: z.boolean(),
});
export type NativeQuestion = z.infer<typeof nativeQuestionSchema>;

export const nativeQuestionsSchema = z
  .array(nativeQuestionSchema)
  .min(1)
  .max(QUESTION_LIMITS.questions)
  .superRefine((questions, ctx) => {
    const seen = new Set<string>();
    for (const [index, item] of questions.entries()) {
      if (seen.has(item.question)) {
        ctx.addIssue({
          code: 'custom',
          path: [index, 'question'],
          message: '问题文本重复，回答无法按问题区分',
        });
      }
      seen.add(item.question);
    }
  });
export type NativeQuestions = z.infer<typeof nativeQuestionsSchema>;

export const nativeQuestionInputSchema = z.object({ questions: nativeQuestionsSchema });

const questionAnswersRecord = z.record(
  nonBlankStr(QUESTION_LIMITS.question),
  nonBlankStr(QUESTION_LIMITS.answer),
);

const answersSchema = questionAnswersRecord
  .refine((answers) => Object.keys(answers).length <= QUESTION_LIMITS.questions, {
    message: `一次最多回答 ${QUESTION_LIMITS.questions} 个问题`,
  })
  .refine((answers) => JSON.stringify(answers).length <= QUESTION_LIMITS.responseBytes, {
    message: '回答内容超出大小限制',
  });

export const questionResponseSchema = z.union([
  z.strictObject({ answers: answersSchema }),
  z.strictObject({ decline: z.literal(true) }),
]);
export type QuestionResponse = z.infer<typeof questionResponseSchema>;

const questionIndexSchema = z.string().regex(new RegExp(`^[0-${QUESTION_LIMITS.questions - 1}]$`));
export const publicQuestionResponseSchema = z.union([
  z
    .strictObject({
      answers: z.record(questionIndexSchema, nonBlankStr(QUESTION_LIMITS.answer)),
      choices: z
        .record(
          questionIndexSchema,
          z.array(questionIndexSchema).min(1).max(QUESTION_LIMITS.options),
        )
        .optional(),
    })
    .refine((response) => JSON.stringify(response).length <= QUESTION_LIMITS.responseBytes, {
      message: '回答内容超出大小限制',
    }),
  z.strictObject({ decline: z.literal(true) }),
]);
export type PublicQuestionResponse = z.infer<typeof publicQuestionResponseSchema>;

export const runQuestionStatusSchema = z.enum([
  'pending',
  'answered',
  'declined',
  'closed',
  'expired',
]);
export type RunQuestionStatus = z.infer<typeof runQuestionStatusSchema>;

export function questionPhase(
  question: { status: RunQuestionStatus; expiresAt: Date },
  now: Date = new Date(),
): RunQuestionStatus {
  if (question.status !== 'pending') return question.status;
  return question.expiresAt.getTime() <= now.getTime() ? 'expired' : 'pending';
}

export const runQuestionSchema = z.object({
  requestId: reqStr.max(256),
  runId: reqStr,
  toolUseId: reqStr.max(256),
  questions: nativeQuestionsSchema,
  status: runQuestionStatusSchema,
  answers: questionAnswersRecord.nullable(),
  createdAt: z.string(),
  resolvedAt: z.string().nullable(),
  expiresAt: z.string(),
  closeReason: z.string().max(1_000).nullable(),
});
export type RunQuestion = z.infer<typeof runQuestionSchema>;

export const publicRunQuestionSchema = runQuestionSchema.extend({
  questions: z.array(
    z.object({
      question: z.string(),
      header: z.string(),
      multiSelect: z.boolean(),
      options: z.array(
        z.object({ value: questionIndexSchema, label: z.string(), description: z.string() }),
      ),
    }),
  ),
  answers: z.record(questionIndexSchema, z.string()).nullable(),
});
export type PublicRunQuestion = z.infer<typeof publicRunQuestionSchema>;

export const sandboxInputCommandSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('question_response'),
    requestId: reqStr.max(256),
    response: questionResponseSchema,
  }),
  z.object({ type: z.literal('user_message'), text: reqStr.max(32000), uuid: z.uuid() }),
]);
export type SandboxInputCommand = z.infer<typeof sandboxInputCommandSchema>;
