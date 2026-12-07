import { api } from './api.ts';

/** The confirm every « Delete workflow » asks (#526): the list row, the workflow's ⋯ and the trigger's panel. */
export const deleteWorkflowText = (name: string) => `Delete workflow "${name}"? Its tasks stay.`;

/**
 * The one way the UI deletes a workflow (#526): ask, then DELETE it. True once deleted, false when Master said no;
 * a refused delete calls onError and gives false. `ask` and `del` are there for the test.
 */
export async function deleteWorkflow(
  w: { id: string; name: string },
  onError: (e: unknown) => void,
  ask: (text: string) => boolean = (t) => window.confirm(t),
  del: (id: string) => Promise<void> = api.deleteWorkflow,
): Promise<boolean> {
  if (!ask(deleteWorkflowText(w.name))) return false;
  try {
    await del(w.id);
    return true;
  } catch (e) {
    onError(e);
    return false;
  }
}
