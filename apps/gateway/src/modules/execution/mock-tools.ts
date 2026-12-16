export interface MockTools {
  readonly kind: 'mock';
  readonly realExecutionEnabled: false;
  echo(input: string): { kind: 'mock'; output: string };
}

export function createMockTools(): MockTools {
  return {
    kind: 'mock',
    realExecutionEnabled: false,
    echo(input) {
      return { kind: 'mock', output: input };
    },
  };
}
