/** Error 取其 message；不是 Error 时用 fallback，没给 fallback 则 String(error)。 */
export const errorMessage = (error: unknown, fallback?: string): string =>
  error instanceof Error ? error.message : fallback ?? String(error);
