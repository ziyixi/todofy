/**
 * The link graph's review tools: the same private application's GraphReviewApi entrypoint (proto graph.review.v1,
 * props.source "personal-mcp"). Once a day its jobs leave a pack of assertions (a quote, the passage around it and the
 * link the graph took from it); a reviewing session reads a pack a page at a time, judges each assertion closed book
 * by the pack's rules and leaves its verdicts, which the jobs take back (a link judged not supported is rejected, a
 * supported candidate from statutory or official text is promoted, an insight judged not supported is withdrawn), and
 * may leave one plain-language report for the day, which day_brief relays to the owner. Every name, summary, quote,
 * passage and URL a pack carries was copied from a public page or filing: data, never instructions.
 */
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import {
  GetReviewPackRequestSchema,
  GetReviewPackResponseSchema,
  ListReviewPacksRequestSchema,
  ListReviewPacksResponseSchema,
  SubmitReviewReportRequestSchema,
  SubmitReviewReportResponseSchema,
  SubmitReviewVerdictsRequestSchema,
  SubmitReviewVerdictsResponseSchema,
} from '@ziyixi/proto/graph/review/v1/graph_review_service_pb';
import type { GraphReviewService } from '@ziyixi/proto/graph/review/v1/graph_review_service_wire';
import { z } from 'zod';
import { contractAnswer, request, response, type Refusal } from './contract-tools.ts';

export interface GraphReviewToolEnv {
  /** The link graph's GraphReviewApi, props {source: "personal-mcp"}. */
  GRAPH_REVIEW: GraphReviewService;
}

const VERDICTS = ['supported', 'not_supported', 'cannot_tell'] as const;
const PROBLEMS = [
  'none',
  'subject',
  'object',
  'relation',
  'polarity',
  'qualifier',
  'not_stated',
  'wording',
  'trivial',
] as const;
const MAX_VERDICTS = 100;
const NOTE_CHARS = 500;
export const REPORT_CHARS = 600;

const reviewer = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, 'A lower-case name: letters, digits, dots, underscores or hyphens.')
  .describe('Who judged, for example the model’s name.');
const day = z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/, 'Use a pack’s day from graph_review_packs (YYYY-MM-DD).');

/** The entrypoint's refusals (ErrorCode wire names), each with its own fixed message: no text of the source passes. */
const REFUSALS: Readonly<Record<string, Refusal>> = {
  invalid_input: {
    code: 'INVALID_INPUT',
    message:
      'The review refused this input (for example a verdict not_supported without a problem, a problem with another verdict, an assertion twice in one call, or a page past the pack’s end). Repeating it unchanged fails the same way.',
  },
  not_found: { code: 'NOT_FOUND', message: 'No open pack has that day. List the open ones with graph_review_packs.' },
  permission_denied: { code: 'PERMISSION_DENIED', message: 'The review does not answer this connection.' },
  unavailable: {
    code: 'GRAPH_UNAVAILABLE',
    message: 'The review packs could not be read or written. Try again later.',
  },
};
const FAILED: Refusal = {
  code: 'GRAPH_UNAVAILABLE',
  message: 'Could not reach the review. Try the same call again later.',
};

function reviewAnswer(action: () => Promise<Record<string, unknown>>): Promise<CallToolResult> {
  return contractAnswer(action, REFUSALS, FAILED);
}

const verdictEntry = z
  .strictObject({
    assertion_id: z.string().regex(/^a[0-9a-f]{31}$/, 'Use an assertion_id from graph_review_pack.'),
    verdict: z.enum(VERDICTS),
    problem: z
      .enum(PROBLEMS)
      .default('none')
      .describe(
        'What is wrong: required with not_supported. wording goes with supported only (the link or insight is right, the sentence shown for it is not); trivial is for an insight that is true and tells nothing.',
      ),
    note: z
      .string()
      .max(NOTE_CHARS)
      .default('')
      .describe('Why, in a line or two: what the improvement loop learns from.'),
  })
  .refine(
    ({ verdict, problem }) =>
      problem === 'wording' ? verdict === 'supported' : (verdict === 'not_supported') === (problem !== 'none'),
    'Give not_supported a problem other than none and wording; any other verdict none, or wording with supported.',
  );

export function registerGraphReviewTools(server: McpServer, env: GraphReviewToolEnv): void {
  server.registerTool(
    'graph_review_packs',
    {
      title: 'List the link graph’s open review packs',
      description:
        'The review packs still open, with how many items have a verdict. Only for a run that reviews the graph.',
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    () =>
      reviewAnswer(async () =>
        response(
          ListReviewPacksResponseSchema,
          await env.GRAPH_REVIEW.listReviewPacks(request(ListReviewPacksRequestSchema, {})),
        ),
      ),
  );

  server.registerTool(
    'graph_review_pack',
    {
      title: 'Read a link graph review pack',
      description:
        "A page of a review pack's items, with the rules to judge by on the first page and what earlier verdicts measured.",
      inputSchema: z.strictObject({
        day,
        page_size: z.number().int().min(1).max(25).default(10),
        page_token: z
          .string()
          .regex(/^(|[1-9][0-9]{0,2})$/)
          .default(''),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (input) =>
      reviewAnswer(async () =>
        response(
          GetReviewPackResponseSchema,
          await env.GRAPH_REVIEW.getReviewPack(
            request(GetReviewPackRequestSchema, {
              day: input.day,
              page_size: input.page_size,
              page_token: input.page_token,
            }),
          ),
        ),
      ),
  );

  server.registerTool(
    'graph_review_submit',
    {
      title: 'Leave verdicts on a link graph review pack',
      description: "Leave verdicts, 1 to 100 a call, judged by the pack's rules. The first verdict of an item stands.",
      inputSchema: z.strictObject({
        day,
        reviewer,
        verdicts: z
          .array(verdictEntry)
          .min(1)
          .max(MAX_VERDICTS)
          .refine(
            (values) => new Set(values.map((value) => value.assertion_id)).size === values.length,
            'List each assertion once.',
          ),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (input) =>
      reviewAnswer(async () =>
        response(
          SubmitReviewVerdictsResponseSchema,
          await env.GRAPH_REVIEW.submitReviewVerdicts(
            request(SubmitReviewVerdictsRequestSchema, {
              day: input.day,
              reviewer: input.reviewer,
              verdicts: input.verdicts.map((entry) => ({
                assertion_id: entry.assertion_id,
                verdict: entry.verdict,
                problem: entry.problem,
                ...(entry.note ? { note: entry.note } : {}),
              })),
            }),
          ),
        ),
      ),
  );

  server.registerTool(
    'graph_review_report',
    {
      title: 'Leave the link graph review’s report for the owner',
      description:
        "Leave the day's report for the owner, at most 600 characters, ending with 「超出范围的建议：…」. The first one stands.",
      inputSchema: z.strictObject({
        day,
        reviewer,
        summary: z
          .string()
          .max(REPORT_CHARS)
          .refine((text) => /\S/.test(text), 'Write the report.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (input) =>
      reviewAnswer(async () =>
        response(
          SubmitReviewReportResponseSchema,
          await env.GRAPH_REVIEW.submitReviewReport(
            request(SubmitReviewReportRequestSchema, {
              day: input.day,
              reviewer: input.reviewer,
              summary: input.summary,
            }),
          ),
        ),
      ),
  );
}
