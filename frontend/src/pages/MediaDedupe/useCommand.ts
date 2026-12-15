import { useRef } from 'react';
import { useMutation } from '@tanstack/react-query';
import { getStructuredApiError } from '../../api/errors';

/** Guard rapid clicks before React has committed the disabled button state. */
export function useCommand() {
  const lock = useRef(false);
  const { mutate, isPending, error, reset } = useMutation({
    mutationFn: (run: () => Promise<void>) => run(),
    onSettled: () => { lock.current = false; },
    retry: false,
  });
  function run(command: () => Promise<void>) {
    if (lock.current || isPending) return;
    lock.current = true;
    mutate(command);
  }
  const issue = error ? getStructuredApiError(error) : undefined;
  return { run, busy: isPending, error: issue?.message, errorCode: issue?.code, reset };
}
