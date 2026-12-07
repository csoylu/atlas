import { describe, expect, it } from 'vitest';
import { deleteWorkflow, deleteWorkflowText } from './workflowDelete.ts';

const w = { id: 'wf_1', name: 'Morning brief' };

describe('deleteWorkflow (#526)', () => {
  it('asks with the name, then deletes', async () => {
    const asked: string[] = [];
    const deleted: string[] = [];
    const errors: unknown[] = [];
    const ok = await deleteWorkflow(w, (e) => errors.push(e), (t) => (asked.push(t), true), async (id) => void deleted.push(id));
    expect(ok).toBe(true);
    expect(asked).toEqual(['Delete workflow "Morning brief"? Its tasks stay.']);
    expect(asked[0]).toBe(deleteWorkflowText('Morning brief'));
    expect(deleted).toEqual(['wf_1']);
    expect(errors).toEqual([]);
  });

  it('deletes nothing when Master says no', async () => {
    const deleted: string[] = [];
    const ok = await deleteWorkflow(w, () => {}, () => false, async (id) => void deleted.push(id));
    expect(ok).toBe(false);
    expect(deleted).toEqual([]);
  });

  it('a refused delete reaches onError and gives false', async () => {
    const errors: unknown[] = [];
    const ok = await deleteWorkflow(w, (e) => errors.push(e), () => true, () => Promise.reject(new Error('workflow not found')));
    expect(ok).toBe(false);
    expect((errors[0] as Error).message).toBe('workflow not found');
  });
});
