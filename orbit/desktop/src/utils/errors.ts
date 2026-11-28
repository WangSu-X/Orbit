export function messageFor(error: unknown) {
  return error instanceof Error ? error.message : typeof error === 'string' ? error : '操作失败，请重试。';
}
