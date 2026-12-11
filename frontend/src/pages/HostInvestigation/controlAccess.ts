import { controlResult } from '@/services/controlResults';
import { createUuidV4, deviceControl } from '@/services/deviceControl';

const pending = new Set(['queued', 'broker_acked', 'accepted', 'publish_unknown']);

export async function checkDeviceDisposition(customer: string, serial: string, signal: AbortSignal) {
  const transport = await deviceControl.readiness(customer, serial, signal);
  if (!transport.enabled || !transport.ready || signal.aborted) return false;

  const submitted = await deviceControl.submit(customer, serial, 'capabilities', {}, createUuidV4(), signal);
  for (let attempt = 0; attempt < 8 && !signal.aborted; attempt += 1) {
    const history = await deviceControl.history(customer, serial, signal);
    const result = history.find(row => row.requestId === submitted.requestId && row.action === 'capabilities');
    if (result?.phase === 'completed') {
      const actions = controlResult(result)?.actions;
      return Array.isArray(actions) && actions.includes('candidates.pull') && actions.includes('candidates.approve');
    }
    if (result && !pending.has(result.phase)) return false;
    await new Promise(resolve => window.setTimeout(resolve, 750));
  }
  return false;
}
