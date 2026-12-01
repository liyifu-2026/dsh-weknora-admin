/**
 * v0.7 FAQ tools. These endpoints only exist on `faq`-type knowledge bases;
 * calling them against a `document` base returns HTTP 400 from the server.
 */

import type { FaqEntryInput, WeknoraAdminClient } from './client.ts'
import type { ResolvedConfig } from './config.ts'
import { APPROVAL_TIME_BUDGET_MS, requireApprovalContext, requireDshApproval } from './document-approval.ts'
import { MAX_ORIGINAL_BYTES, safeDownloadName, saveDownload } from './file-download.ts'
import { assertKnowledgeBaseAllowed, resolveDownloadDirectory, resolveKnowledgeBaseId } from './guards.ts'
import type { JsonSchemaNode, RequestApproval, ToolDefinition, ToolRunContext } from './harness.ts'
import {
  STRING_ARRAY,
  argRecord,
  optionalBoolean,
  optionalIntArg,
  optionalPositiveInt,
  optionalString,
  optionalStringArray,
  requiredString,
  text,
} from './tools-common.ts'

const RAW_OBJECT_SCHEMA: JsonSchemaNode = { type: 'object', additionalProperties: true }

const FAQ_ENTRY_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  required: ['standard_question', 'answers'],
  properties: {
    standard_question: { type: 'string', description: 'One complete standard question.' },
    answers: { ...STRING_ARRAY, description: 'Answer paragraphs: symptom, confirmed root cause, steps, scope, source.' },
    similar_questions: { ...STRING_ARRAY, description: 'Optional natural paraphrases.' },
    negative_questions: { ...STRING_ARRAY, description: 'Optional near-miss questions that must not match.' },
    answer_strategy: { type: 'string', enum: ['all', 'random'], description: 'Answer selection strategy.' },
    tag_id: { type: 'integer', description: 'FAQ tag seq_id (not the tag UUID).' },
    is_enabled: { type: 'boolean', description: 'Whether the entry participates in retrieval.' },
    is_recommended: { type: 'boolean', description: 'Whether the entry is a recommended hit.' },
  },
}

const FAQ_ENTRY_OUTPUT_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  required: ['knowledge_base_id', 'entry_id', 'entry'],
  properties: {
    knowledge_base_id: { type: 'string' },
    entry_id: { type: 'integer' },
    entry: RAW_OBJECT_SCHEMA,
  },
}

function renderJson(value: unknown): ReturnType<typeof text> {
  const body = JSON.stringify(value, null, 2)
  return text(body.length > 8_000 ? `${body.slice(0, 8_000)}\n(payload truncated for display)` : body)
}

const ENTRY_OUTPUT = {
  schema: FAQ_ENTRY_OUTPUT_SCHEMA,
  render(_args: unknown, raw: unknown) {
    const value = raw as { entry: Record<string, unknown> }
    return renderJson(value.entry)
  },
}

function stringList(value: unknown, field: string, toolName: string, at: string): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new Error(`${toolName}: "${field}" must be an array of strings${at}`)
  }
  return value as string[]
}

function requireText(value: unknown, field: string, toolName: string, at: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${toolName}: "${field}" is required and must be a non-empty string${at}`)
  }
  return value.trim()
}

function optionalStringList(value: unknown, field: string, toolName: string, at: string): string[] | undefined {
  if (value === undefined) return undefined
  return stringList(value, field, toolName, at)
}

function optionalInt(value: unknown, field: string, toolName: string, at: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`${toolName}: "${field}" must be an integer >= 0${at}`)
  }
  return value
}

function optionalFlag(value: unknown, field: string, toolName: string, at: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new Error(`${toolName}: "${field}" must be a boolean${at}`)
  return value
}

/** Build a validated entry from an untrusted record. */
function entryFromRecord(raw: unknown, toolName: string, index?: number): FaqEntryInput {
  const at = index === undefined ? '' : ` (entries[${index}])`
  const record = argRecord(raw)
  const entry: FaqEntryInput = {
    standard_question: requireText(record['standard_question'], 'standard_question', toolName, at),
    answers: stringList(record['answers'], 'answers', toolName, at),
  }
  if (entry.answers.length === 0) throw new Error(`${toolName}: "answers" must not be empty${at}`)
  const similar = optionalStringList(record['similar_questions'], 'similar_questions', toolName, at)
  const negative = optionalStringList(record['negative_questions'], 'negative_questions', toolName, at)
  const strategy = record['answer_strategy']
  if (strategy !== undefined && strategy !== 'all' && strategy !== 'random') {
    throw new Error(`${toolName}: "answer_strategy" must be "all" or "random"${at}`)
  }
  const tagId = optionalInt(record['tag_id'], 'tag_id', toolName, at)
  const enabled = optionalFlag(record['is_enabled'], 'is_enabled', toolName, at)
  const recommended = optionalFlag(record['is_recommended'], 'is_recommended', toolName, at)
  if (similar !== undefined) entry.similar_questions = similar
  if (negative !== undefined) entry.negative_questions = negative
  if (strategy !== undefined) entry.answer_strategy = strategy
  if (tagId !== undefined) entry.tag_id = tagId
  if (enabled !== undefined) entry.is_enabled = enabled
  if (recommended !== undefined) entry.is_recommended = recommended
  return entry
}

/** Read the fields this plugin understands out of a server FAQ record. */
function entryFromServer(raw: Record<string, unknown>): FaqEntryInput {
  const standard = typeof raw['standard_question'] === 'string' ? raw['standard_question'] : ''
  const answers = Array.isArray(raw['answers'])
    ? (raw['answers'] as unknown[]).filter((item): item is string => typeof item === 'string')
    : []
  const entry: FaqEntryInput = { standard_question: standard, answers }
  const similar = Array.isArray(raw['similar_questions'])
    ? (raw['similar_questions'] as unknown[]).filter((item): item is string => typeof item === 'string')
    : undefined
  const negative = Array.isArray(raw['negative_questions'])
    ? (raw['negative_questions'] as unknown[]).filter((item): item is string => typeof item === 'string')
    : undefined
  if (similar !== undefined) entry.similar_questions = similar
  if (negative !== undefined) entry.negative_questions = negative
  const strategy = raw['answer_strategy']
  if (strategy === 'all' || strategy === 'random') entry.answer_strategy = strategy
  const tagId = raw['tag_id']
  if (typeof tagId === 'number') entry.tag_id = tagId
  if (typeof raw['is_enabled'] === 'boolean') entry.is_enabled = raw['is_enabled']
  if (typeof raw['is_recommended'] === 'boolean') entry.is_recommended = raw['is_recommended']
  return entry
}

async function verifyFaqEntryUnchanged(
  client: WeknoraAdminClient,
  kbId: string,
  entryId: number,
  before: Record<string, unknown>,
  signal: AbortSignal,
): Promise<void> {
  const after = await client.getFaqEntry(kbId, entryId, signal)
  if (after['id'] !== before['id'] || after['knowledge_base_id'] !== before['knowledge_base_id']
    || after['updated_at'] !== before['updated_at']
    || JSON.stringify(entryFromServer(after)) !== JSON.stringify(entryFromServer(before))) {
    throw new Error(`FAQ entry ${entryId} changed during approval. Review the new state and try again.`)
  }
  signal.throwIfAborted()
}

function sessionCwd(exec: ToolRunContext): string | undefined {
  return exec.agent?.session?.header?.cwd
}

export function createFaqTools(
  client: WeknoraAdminClient,
  config: ResolvedConfig,
  requestApproval?: RequestApproval,
): ToolDefinition[] {
  const prefix = config.toolPrefix
  const tools: ToolDefinition[] = []

  async function describeBase(kbId: string, signal: AbortSignal): Promise<string> {
    const kb = await client.getKnowledgeBase(kbId, signal)
    return `${JSON.stringify(kb.name || kbId)} (${kbId})`
  }

  async function readImportProgress(taskId: string, signal: AbortSignal, expectedKbId?: string) {
    const progress = await client.getFaqImportProgress(taskId, signal)
    if (!progress.kb_id || (expectedKbId !== undefined && progress.kb_id !== expectedKbId)) {
      throw new Error('FAQ import progress did not identify the expected knowledge base')
    }
    assertKnowledgeBaseAllowed(progress.kb_id, config)
    return progress
  }

  if (config.tools.faqRead) {
    {
      const name = `${prefix}_list_faq_entries`
      tools.push({
        name,
        description:
          'List FAQ entries of a faq-type knowledge base. Only faq knowledge bases expose this endpoint; '
          + 'a document base answers HTTP 400.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            knowledge_base_id: { type: 'string', description: 'FAQ knowledge base ID (uses default if omitted).' },
            page: { type: 'integer', description: '1-based page number (default 1).' },
            page_size: { type: 'integer', description: 'Entries per page (default 20, max 100).' },
            keyword: { type: 'string', description: 'Optional keyword filter.' },
            tag_id: { type: 'integer', description: 'Optional FAQ tag seq_id filter.' },
            is_enabled: { type: 'boolean', description: 'Optional enabled-state filter.' },
          },
        },
        output: { schema: RAW_OBJECT_SCHEMA, render(_args, raw) { return renderJson(raw) } },
        isConcurrencySafe: () => true,
        async execute(args, exec) {
          const kbId = resolveKnowledgeBaseId(optionalString(args, 'knowledge_base_id'), config, name)
          assertKnowledgeBaseAllowed(kbId, config)
          const keyword = optionalString(args, 'keyword')
          const enabled = optionalBoolean(args, 'is_enabled')
          const tagId = optionalIntArg(args, 'tag_id', 0, name)
          const query: Record<string, string | number | boolean> = {
            page: optionalPositiveInt(args, 'page', 1, 10_000),
            page_size: optionalPositiveInt(args, 'page_size', 20, 100),
          }
          if (keyword !== undefined) query['keyword'] = keyword
          if (enabled !== undefined) query['is_enabled'] = enabled
          if (tagId !== undefined) query['tag_id'] = tagId
          return client.listFaqEntries(kbId, query, exec.signal)
        },
      })
    }

    {
      const name = `${prefix}_get_faq_entry`
      tools.push({
        name,
        description: 'Read one FAQ entry of a faq-type knowledge base.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['knowledge_base_id', 'entry_id'],
          properties: {
            knowledge_base_id: { type: 'string', description: 'FAQ knowledge base ID.' },
            entry_id: { type: 'integer', description: 'FAQ entry ID.' },
          },
        },
        output: ENTRY_OUTPUT,
        isConcurrencySafe: () => true,
        async execute(args, exec) {
          const kbId = requiredString(args, 'knowledge_base_id', name)
          assertKnowledgeBaseAllowed(kbId, config)
          const entryId = requiredInt(args, 'entry_id', name)
          const entry = await client.getFaqEntry(kbId, entryId, exec.signal)
          return { knowledge_base_id: kbId, entry_id: entryId, entry }
        },
      })
    }

    {
      const name = `${prefix}_search_faq`
      tools.push({
        name,
        description: 'Search FAQ entries of a faq-type knowledge base and return the matching entries with scores.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['knowledge_base_id', 'query'],
          properties: {
            knowledge_base_id: { type: 'string', description: 'FAQ knowledge base ID.' },
            query: { type: 'string', description: 'Question text to match.' },
            max_results: { type: 'integer', description: 'Maximum entries to return (default 8, max 20).' },
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            required: ['knowledge_base_id', 'query', 'count', 'entries'],
            properties: {
              knowledge_base_id: { type: 'string' },
              query: { type: 'string' },
              count: { type: 'integer' },
              entries: { type: 'array', items: RAW_OBJECT_SCHEMA },
            },
          },
          render(_args, raw) {
            const value = raw as { knowledge_base_id: string, query: string, count: number, entries: Record<string, unknown>[] }
            if (value.count === 0) return text(`No FAQ entry matched "${value.query}" in ${value.knowledge_base_id}.`)
            return text(
              `${value.count} FAQ entry(ies) for "${value.query}":\n`
              + value.entries.map(entry => renderJson(entry)).map(block => block.map(part => part.text).join('')).join('\n\n'),
            )
          },
        },
        isConcurrencySafe: () => true,
        async execute(args, exec) {
          const kbId = requiredString(args, 'knowledge_base_id', name)
          assertKnowledgeBaseAllowed(kbId, config)
          const query = requiredString(args, 'query', name)
          const count = optionalPositiveInt(args, 'max_results', 8, 20)
          const entries = await client.searchFaq(kbId, query, count, exec.signal)
          return { knowledge_base_id: kbId, query, count: entries.length, entries }
        },
      })
    }

    {
      const name = `${prefix}_export_faq_entries`
      tools.push({
        name,
        description:
          'Export all FAQ entries of a faq-type knowledge base as CSV or JSON into a directory inside the session workspace. '
          + 'Never overwrites an existing file.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['knowledge_base_id'],
          properties: {
            knowledge_base_id: { type: 'string', description: 'FAQ knowledge base ID.' },
            format: { type: 'string', enum: ['csv', 'json'], description: 'Export format (default json).' },
            dir: { type: 'string', description: 'Existing directory inside the session workspace (default ".").' },
            file_name: { type: 'string', description: 'Optional file name override.' },
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            required: ['knowledge_base_id', 'format', 'path', 'bytes'],
            properties: {
              knowledge_base_id: { type: 'string' },
              format: { type: 'string' },
              path: { type: 'string' },
              bytes: { type: 'integer' },
            },
          },
          render(_args, raw) {
            const value = raw as { format: string, path: string, bytes: number }
            return text(`Exported FAQ entries as ${value.format} (${value.bytes} bytes) to ${value.path}`)
          },
        },
        timeoutMs: 4 * config.uploadTimeoutMs,
        isConcurrencySafe: () => false,
        async execute(args, exec) {
          const kbId = requiredString(args, 'knowledge_base_id', name)
          assertKnowledgeBaseAllowed(kbId, config)
          const formatChoice = optionalString(args, 'format')
          const format = formatChoice === 'csv' ? 'csv' : 'json'
          if (formatChoice !== undefined && formatChoice !== 'csv' && formatChoice !== 'json') {
            throw new Error(`${name}: "format" must be "csv" or "json"`)
          }
          const directory = await resolveDownloadDirectory(optionalString(args, 'dir') ?? '.', sessionCwd(exec))
          const fallback = optionalString(args, 'file_name') ?? `faq-${kbId.slice(0, 8)}.${format}`
          const saved = await saveDownload(
            () => client.openFaqExport(kbId, format, exec.signal),
            directory,
            safeDownloadName(fallback),
            format === 'csv' ? 'text/csv' : 'application/json',
            MAX_ORIGINAL_BYTES,
            exec.signal,
          )
          return { knowledge_base_id: kbId, format, path: saved.path, bytes: saved.bytes }
        },
      })
    }
  }

  if (config.tools.faqRead || config.tools.faqWrite) {
    const name = `${prefix}_get_faq_import_progress`
    tools.push({
      name,
      description: 'Read the progress of a submitted FAQ import task.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['task_id'],
        properties: { task_id: { type: 'string', description: 'Task ID returned by import_faq_entries.' } },
      },
      output: { schema: RAW_OBJECT_SCHEMA, render(_args, raw) { return renderJson(raw) } },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const taskId = requiredString(args, 'task_id', name)
        return readImportProgress(taskId, exec.signal)
      },
    })
  }

  if (config.tools.faqWrite) {
    {
      const name = `${prefix}_create_faq_entry`
      tools.push({
        name,
        description: 'Create one new FAQ entry in the specified FAQ knowledge base.',
        parameters: {
          ...FAQ_ENTRY_SCHEMA,
          required: ['knowledge_base_id', 'standard_question', 'answers'],
          properties: {
            knowledge_base_id: { type: 'string', description: 'FAQ knowledge base ID.' },
            ...FAQ_ENTRY_SCHEMA.properties,
          },
        },
        output: ENTRY_OUTPUT,
        isConcurrencySafe: () => false,
        async execute(args, exec) {
          const kbId = requiredString(args, 'knowledge_base_id', name)
          assertKnowledgeBaseAllowed(kbId, config)
          const entry = await client.createFaqEntry(kbId, entryFromRecord(args, name), exec.signal)
          const entryId = requiredInt({ entry_id: entry['id'] }, 'entry_id', name)
          return { knowledge_base_id: kbId, entry_id: entryId, entry }
        },
      })
    }

    {
      const name = `${prefix}_import_faq_entries`
      tools.push({
        name,
        description:
          'Import FAQ entries into a faq-type knowledge base. Runs as a dry run unless "dry_run" is false; '
          + 'the real import requires the operator\'s approval in DSH and is never run automatically after a dry run.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['knowledge_base_id', 'entries'],
          properties: {
            knowledge_base_id: { type: 'string', description: 'FAQ knowledge base ID.' },
            entries: { type: 'array', items: FAQ_ENTRY_SCHEMA, description: 'Entries to import.' },
            dry_run: { type: 'boolean', description: 'Validate only (default true). Pass false to actually write.' },
            wait: { type: 'boolean', description: 'Wait for the import task to finish (default false).' },
          },
        },
        timeoutMs: APPROVAL_TIME_BUDGET_MS + 4 * config.requestTimeoutMs + config.pollTimeoutMs,
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            required: ['knowledge_base_id', 'task_id', 'dry_run', 'submitted'],
            properties: {
              knowledge_base_id: { type: 'string' },
              task_id: { type: 'string' },
              dry_run: { type: 'boolean' },
              submitted: { type: 'integer' },
              status: { type: 'string' },
              progress: RAW_OBJECT_SCHEMA,
              polling_error: { type: 'string' },
            },
          },
          render(_args, raw) {
            const value = raw as {
              knowledge_base_id: string, task_id: string, dry_run: boolean, submitted: number,
              status?: string, progress?: Record<string, unknown>, polling_error?: string,
            }
            const mode = value.dry_run ? 'dry run' : 'import'
            const tail = value.status === undefined ? '' : `, status: ${value.status}`
            return text(`${mode} of ${value.submitted} FAQ entry(ies) in ${value.knowledge_base_id} (task_id: ${value.task_id}${tail})`
              + (value.progress ? `\n${renderJson(value.progress)[0]?.text ?? ''}` : '')
              + (value.polling_error ? `\nSubmitted, but progress could not be read. Use get_faq_import_progress. ${value.polling_error}` : ''))
          },
        },
        isConcurrencySafe: () => false,
        async execute(args, exec) {
          const kbId = requiredString(args, 'knowledge_base_id', name)
          assertKnowledgeBaseAllowed(kbId, config)
          const rawEntries = argRecord(args)['entries']
          if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
            throw new Error(`${name}: "entries" must be a non-empty array`)
          }
          const entries = rawEntries.map((raw, index) => entryFromRecord(raw, name, index))
          const dryRun = optionalBoolean(args, 'dry_run') !== false
          if (!dryRun) {
            requireApprovalContext(requestApproval, exec, name)
            await requireDshApproval(
              requestApproval,
              exec,
              name,
              [
                `Import ${entries.length} FAQ entries into ${await describeBase(kbId, exec.signal)}.`,
                ...entries.slice(0, 20).map(entry => `- ${JSON.stringify(entry.standard_question)}`),
                entries.length > 20 ? `... and ${entries.length - 20} more` : '',
              ].filter(line => line !== '').join('\n'),
            )
          }
          const { task_id: taskId } = await client.submitFaqImport(kbId, entries, dryRun, exec.signal)
          const result: Record<string, unknown> = {
            knowledge_base_id: kbId,
            task_id: taskId,
            dry_run: dryRun,
            submitted: entries.length,
          }
          if (optionalBoolean(args, 'wait') === true) {
            try {
              const progress = await client.waitForTask(signal => readImportProgress(taskId, signal, kbId), exec.signal)
              if (progress !== undefined) {
                result['status'] = progress.status
                result['progress'] = progress
              }
            } catch (error) {
              exec.signal.throwIfAborted()
              result['polling_error'] = error instanceof Error ? error.message : String(error)
            }
          }
          return result
        },
      })
    }

    {
      const name = `${prefix}_update_faq_entry`
      tools.push({
        name,
        description:
          'Update one FAQ entry. The current entry is read first and the given fields are merged on top, '
          + 'so omitted fields keep their existing values. Requires the operator\'s approval in DSH.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['knowledge_base_id', 'entry_id'],
          properties: {
            knowledge_base_id: { type: 'string', description: 'FAQ knowledge base ID.' },
            entry_id: { type: 'integer', description: 'FAQ entry ID.' },
            standard_question: { type: 'string', description: 'New standard question.' },
            answers: { ...STRING_ARRAY, description: 'Replacement answer paragraphs.' },
            similar_questions: { ...STRING_ARRAY, description: 'Replacement similar questions.' },
            negative_questions: { ...STRING_ARRAY, description: 'Replacement negative questions.' },
            answer_strategy: { type: 'string', enum: ['all', 'random'], description: 'Answer selection strategy.' },
            tag_id: { type: 'integer', description: 'FAQ tag seq_id.' },
            is_enabled: { type: 'boolean', description: 'Whether the entry participates in retrieval.' },
            is_recommended: { type: 'boolean', description: 'Whether the entry is a recommended hit.' },
          },
        },
        timeoutMs: APPROVAL_TIME_BUDGET_MS + 4 * config.requestTimeoutMs,
        output: ENTRY_OUTPUT,
        isConcurrencySafe: () => false,
        async execute(args, exec) {
          const kbId = requiredString(args, 'knowledge_base_id', name)
          assertKnowledgeBaseAllowed(kbId, config)
          const entryId = requiredInt(args, 'entry_id', name)
          requireApprovalContext(requestApproval, exec, name)
          const current = await client.getFaqEntry(kbId, entryId, exec.signal)
          const merged = entryFromServer(current)
          const record = argRecord(args)
          if (record['standard_question'] !== undefined) {
            merged.standard_question = requireText(record['standard_question'], 'standard_question', name, '')
          }
          if (record['answers'] !== undefined) {
            const answers = stringList(record['answers'], 'answers', name, '')
            if (answers.length === 0) throw new Error(`${name}: "answers" must not be empty`)
            merged.answers = answers
          }
          const similar = optionalStringList(record['similar_questions'], 'similar_questions', name, '')
          const negative = optionalStringList(record['negative_questions'], 'negative_questions', name, '')
          if (similar !== undefined) merged.similar_questions = similar
          if (negative !== undefined) merged.negative_questions = negative
          const strategy = record['answer_strategy']
          if (strategy === 'all' || strategy === 'random') {
            merged.answer_strategy = strategy
          } else if (strategy !== undefined) {
            throw new Error(`${name}: "answer_strategy" must be "all" or "random"`)
          }
          const tagId = optionalInt(record['tag_id'], 'tag_id', name, '')
          if (tagId !== undefined) merged.tag_id = tagId
          const enabled = optionalFlag(record['is_enabled'], 'is_enabled', name, '')
          if (enabled !== undefined) merged.is_enabled = enabled
          const recommended = optionalFlag(record['is_recommended'], 'is_recommended', name, '')
          if (recommended !== undefined) merged.is_recommended = recommended

          await requireDshApproval(
            requestApproval,
            exec,
            name,
            `Overwrite FAQ entry ${entryId} in ${await describeBase(kbId, exec.signal)}.\n`
            + `- current: ${JSON.stringify(current['standard_question'] ?? '')}\n`
            + `- new: ${JSON.stringify(merged.standard_question)}`,
          )

          await verifyFaqEntryUnchanged(client, kbId, entryId, current, exec.signal)
          const entry = await client.updateFaqEntry(kbId, entryId, merged, exec.signal)
          return { knowledge_base_id: kbId, entry_id: entryId, entry }
        },
      })
    }

    {
      const name = `${prefix}_delete_faq_entry`
      tools.push({
        name,
        description: 'Delete one FAQ entry. Requires the operator\'s approval in DSH.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['knowledge_base_id', 'entry_id'],
          properties: {
            knowledge_base_id: { type: 'string', description: 'FAQ knowledge base ID.' },
            entry_id: { type: 'integer', description: 'FAQ entry ID.' },
          },
        },
        timeoutMs: APPROVAL_TIME_BUDGET_MS + 4 * config.requestTimeoutMs,
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            required: ['deleted', 'knowledge_base_id', 'entry_id'],
            properties: {
              deleted: { type: 'boolean' },
              knowledge_base_id: { type: 'string' },
              entry_id: { type: 'integer' },
            },
          },
          render(_args, raw) {
            const value = raw as { knowledge_base_id: string, entry_id: number }
            return text(`Deleted FAQ entry ${value.entry_id} from ${value.knowledge_base_id}.`)
          },
        },
        isConcurrencySafe: () => false,
        async execute(args, exec) {
          const kbId = requiredString(args, 'knowledge_base_id', name)
          assertKnowledgeBaseAllowed(kbId, config)
          const entryId = requiredInt(args, 'entry_id', name)
          requireApprovalContext(requestApproval, exec, name)
          const current = await client.getFaqEntry(kbId, entryId, exec.signal)
          await requireDshApproval(
            requestApproval,
            exec,
            name,
            `Delete FAQ entry ${entryId} from ${await describeBase(kbId, exec.signal)}.\n`
            + `- ${JSON.stringify(current['standard_question'] ?? '')}`,
          )
          await verifyFaqEntryUnchanged(client, kbId, entryId, current, exec.signal)
          await client.deleteFaqEntry(kbId, entryId, exec.signal)
          return { deleted: true, knowledge_base_id: kbId, entry_id: entryId }
        },
      })
    }
  }

  return tools
}

function requiredInt(args: unknown, field: string, toolName: string): number {
  const value = argRecord(args)[field]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${toolName}: "${field}" is required and must be a positive safe integer`)
  }
  return value
}

/** Re-exported so tests can build fixtures without duplicating the schema. */
export { FAQ_ENTRY_SCHEMA }
