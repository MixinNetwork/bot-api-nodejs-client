import type { AxiosInstance } from 'axios';
import type { BaseClient, BuildClient, HTTPConfig, UnionKeystoreClient, RequestClient, RequestConfig } from '../types/client';
import type { Keystore } from '../types/keystore';
import { http } from '../http';

export const createAxiosClient = (keystore: Keystore, requestConfig?: RequestConfig) => http(keystore, requestConfig);

export const createRequestClient = (axiosInstance: AxiosInstance): RequestClient => {
  // The HTTP response interceptor unwraps the API payload.
  const httpRequest: RequestClient['httpRequest'] = <T>(config: Parameters<RequestClient['httpRequest']>[0]) => axiosInstance.request<unknown, T>(config) as Promise<T>;
  return {
    httpRequest,
    request: httpRequest,
  };
};

export const buildClient: BuildClient =
  <KeystoreReturnType extends object>(KeystoreClient: UnionKeystoreClient<KeystoreReturnType>): BaseClient<KeystoreReturnType> =>
  (config: HTTPConfig) => {
    if (!KeystoreClient) throw new Error('keystore client is required');

    const { keystore, requestConfig } = config;
    const axiosInstance = createAxiosClient(keystore, requestConfig);
    const requestClient = createRequestClient(axiosInstance);
    const keystoreClient = KeystoreClient(axiosInstance, keystore);

    return { ...requestClient, ...keystoreClient };
  };
