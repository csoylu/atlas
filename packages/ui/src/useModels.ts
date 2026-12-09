import { useEffect, useState } from 'react';
import type { Model } from '@atlas/shared';
import { api } from './api.ts';
import { setModelNames } from './workflowView.ts';

/**
 * The model list for the workflow views (#561: a chat step picks a model), loaded once per mount; it also names the
 * models in the pure helpers (nodeMeta, the list's step chain). null while loading.
 */
export function useModels(onError: (e: unknown) => void): Model[] | null {
  const [models, setModels] = useState<Model[] | null>(null);
  useEffect(() => {
    let live = true;
    api.models().then((m) => {
      if (!live) return;
      setModelNames(m);
      setModels(m);
    }, onError);
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return models;
}
