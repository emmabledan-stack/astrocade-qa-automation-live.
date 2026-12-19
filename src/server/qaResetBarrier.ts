/** Wait for active QA operations to finish before clearing their persisted state. */
export async function waitForActiveBatchToSettle(activeOperation: Promise<unknown> | null): Promise<void> {
  if (activeOperation) await activeOperation;
}
