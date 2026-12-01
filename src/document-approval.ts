import type { KnowledgeRecord, WeknoraAdminClient } from './client.ts'
import type { RequestApproval, ToolRunContext } from './harness.ts'

export const APPROVAL_TIME_BUDGET_MS = 120_000

export function requireApprovalContext(
  requestApproval: RequestApproval | undefined,
  exec: ToolRunContext,
  toolName: string,
) {
  const { agent, callId, signal } = exec
  signal.throwIfAborted()
  if (requestApproval === undefined || agent === undefined || callId === undefined) {
    throw new Error(`${toolName}: this operation requires an interactive DSH approval`)
  }
  return { requestApproval, agent, callId, signal }
}

export async function requireDshApproval(
  requestApproval: RequestApproval | undefined,
  exec: ToolRunContext,
  toolName: string,
  reason: string,
): Promise<void> {
  const context = requireApprovalContext(requestApproval, exec, toolName)
  const outcome = await context.requestApproval({
    agent: context.agent, toolName, callId: context.callId, reason, signal: context.signal,
  })
  context.signal.throwIfAborted()
  if (outcome !== 'allowed-once') throw new Error(`${toolName}: DSH approval ${outcome}`)
}

/** Review the current targets and reject stale approvals before sending any write. */
export async function approveDocumentChange(
  client: WeknoraAdminClient,
  requestApproval: RequestApproval | undefined,
  exec: ToolRunContext,
  toolName: string,
  documents: readonly [KnowledgeRecord, ...KnowledgeRecord[]],
  effect: string,
): Promise<void> {
  requireApprovalContext(requestApproval, exec, toolName)
  const { signal } = exec

  const kbId = documents[0].knowledge_base_id
  const kb = await client.getKnowledgeBase(kbId, signal)
  const targets = documents.map(doc => `- ${JSON.stringify(doc.title || doc.file_name || doc.id)} (${doc.id})`)
  const reason = [
    effect,
    `Knowledge base: ${JSON.stringify(kb.name || kbId)} (${kbId})`,
    ...targets,
  ].join('\n')
  await requireDshApproval(requestApproval, exec, toolName, reason)

  await Promise.all(documents.map(async doc => {
    const current = await client.getDocument(doc.id, signal)
    if (
      current.id !== doc.id || current.knowledge_base_id !== kbId
      || current.updated_at !== doc.updated_at || current.title !== doc.title
    ) {
      throw new Error(`${toolName}: document "${doc.id}" changed during approval. Review the new state and try again.`)
    }
  }))
  signal.throwIfAborted()
}
