function formatDetail(value: unknown) {
  try {
    return JSON.stringify(value);
  } catch (error) {
    // A valid response can be deeper than JSON.stringify's call stack.
    // Keep the original fields available to the caller.
    if (error instanceof RangeError) return '[too deeply nested]';
    throw error;
  }
}

export class ResponseError<Extra = object | undefined> extends Error {
  constructor(
    public code: number,
    public description: string,
    public status: number,
    public extra: Extra,
    public requestId: string | undefined,
    public originalError: unknown,
  ) {
    super(`code: ${code}, description: ${description}, status: ${status}, extra: ${formatDetail(extra)}, requestId: ${requestId} originalError: ${formatDetail(originalError)}`);
    this.name = 'ResponseError';
  }
}

export default ResponseError;
