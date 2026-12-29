import { ResponseError } from '../../src/client/error';

describe('ResponseError', () => {
  test('preserves the API error and request ID and formats the details as JSON', () => {
    const extra = { path: '/safe/outputs' };
    const originalError = { description: 'Invalid <amount>' };
    const err = new ResponseError(100, 'invalid', 400, extra, 'request-id', originalError);

    expect(err.name).toBe('ResponseError');
    expect(err).toMatchObject({ code: 100, requestId: 'request-id', extra, originalError });
    expect(err.message).toContain('extra: {"path":"/safe/outputs"}');
    expect(err.message).toContain('originalError: {"description":"Invalid <amount>"}');
  });
});
