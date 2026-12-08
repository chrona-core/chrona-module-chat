export function receiptWithMembers<T extends { member: unknown }>(receipt: T): Omit<T, 'member'> & { members: T['member'][] };
export function receiptWithMembers<T>(receipt: T): T;
export function receiptWithMembers(receipt: unknown): unknown {
  if (!receipt || typeof receipt !== 'object' || !('member' in receipt) || 'members' in receipt) return receipt;
  const { member, ...fields } = receipt;
  return { ...fields, members: [member] };
}

function exactRunReceipt(event: any, runId: string) {
  if (event?.kind !== 'tool-result' || event.payload?.type !== 'tool-result') return;
  const fact = event.payload.value;
  if (fact?.runId !== runId || fact.status !== 'succeeded') return;
  const receipt = receiptWithMembers(fact.outputState === 'complete' ? fact.output : fact.receipt);
  if (fact.target === 'modules.submit' || fact.target === 'modules.receipt') {
    if (fact.moduleId === 'system:modules') return receipt;
  } else if (fact.target?.moduleId === fact.moduleId && ['submit', 'receipt'].includes(fact.target?.tool) &&
    receipt?.submitter?.moduleId === fact.moduleId && receipt.submitter.hash === fact.hash) return receipt;
}

export function submittedReceipts(conversation: any) {
  const receipts = [...(conversation.deliveries ?? [])];
  const append = (value: any) => {
    if (typeof value?.receiptId !== 'string' || typeof value.requestKey !== 'string' || !Array.isArray(value.members) ||
      !value.members.length || !value.members.every((x: any) => typeof x.moduleId === 'string' && /^[a-f0-9]{40,64}$/.test(x.hash))) return;
    if (!receipts.some(x => x.receiptId === value.receiptId)) receipts.push({ receiptId: value.receiptId, original: value, state: '候选已提交，等待核对' });
  };
  for (const m of [...conversation.messages, ...(conversation.active ? [{ run: conversation.active }] : [])]) {
    for (const event of m.run?.events ?? []) append(exactRunReceipt(event, m.run.runId));
    for (const item of m.run?.transcript ?? []) {
      if (item.kind !== 'result' || item.error || !/^(?:m_)?(?:author|modules)[._:-]submit$/.test(item.tool)) continue;
      try {
        const raw = JSON.parse(item.text), r = receiptWithMembers(raw.result ?? raw);
        append(r);
      } catch (e: any) {
        console.error(JSON.stringify({ component: 'chat', event: 'incomplete-receipt', tool: item.tool, error: e.message }));
      }
    }
  }
  return receipts;
}
