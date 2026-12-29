export class ResponseError extends Error {
  constructor(
    public code: number,
    public description: string,
    public status: number,
    public extra: object | undefined,
    public requestId: string | undefined,
    public originalError: unknown,
  ) {
    super(
      `code: ${code}, description: ${description}, status: ${status}, extra: ${JSON.stringify(extra)}, requestId: ${requestId} originalError: ${JSON.stringify(originalError)}`,
    );
    this.name = 'ResponseError';
  }
}

export default ResponseError;
