import type { AxiosInstance } from 'axios';
import type { CodeResponse, SchemeResponse } from './types/code';
import { buildPublicClient } from './utils/client';
import { uuidParam } from './utils/path';

/**
 * Some information in Mixin is non-public, through codes/:id you can share it.
 * It also facilitates privacy protection
 */
export const CodeKeystoreClient = (axiosInstance: AxiosInstance) => ({
  fetch: async (codeID: string): Promise<CodeResponse> => axiosInstance.get<unknown, CodeResponse>(`/codes/${uuidParam(codeID, 'code')}`),

  schemes: (target: string): Promise<SchemeResponse> => axiosInstance.post<unknown, SchemeResponse>(`/schemes`, { target }),
});

export const CodeClient = buildPublicClient(CodeKeystoreClient);

export default CodeClient;
