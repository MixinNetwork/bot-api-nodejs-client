import type { AxiosInstance } from 'axios';
import type {
  BaseClient,
  BaseInnerClient,
  BuildClient,
  BuildPublicClient,
  GenericRequestConfig,
  HTTPConfig,
  PublicBaseClient,
  PublicHTTPConfig,
  UnionKeystoreClient,
  RequestClient,
  RequestConfig,
} from '../types/client';
import type { Keystore } from '../types/keystore';
import { http } from '../http';

export const createAxiosClient = (keystore?: Keystore, requestConfig?: RequestConfig) => http(keystore, requestConfig);

export const createRequestClient = (axiosInstance: AxiosInstance): RequestClient => ({
  // The HTTP response interceptor unwraps the API payload.
  httpRequest: <T>(config: GenericRequestConfig) => axiosInstance.request<unknown, T>(config) as Promise<T>,
});

export const buildClient: BuildClient =
  <KeystoreReturnType extends object>(KeystoreClient: UnionKeystoreClient<KeystoreReturnType>): BaseClient<KeystoreReturnType> =>
  (config: HTTPConfig) => {
    if (!KeystoreClient) throw new Error('keystore client is required');

    const { keystore, requestConfig } = config;
    const axiosInstance = createAxiosClient(keystore, requestConfig);
    const requestClient = createRequestClient(axiosInstance);
    const keystoreClient = KeystoreClient(axiosInstance, keystore);

    return Object.assign(keystoreClient, requestClient);
  };

export const buildPublicClient: BuildPublicClient =
  <KeystoreReturnType extends object>(KeystoreClient: BaseInnerClient<KeystoreReturnType>): PublicBaseClient<KeystoreReturnType> =>
  (config: PublicHTTPConfig = {}) => {
    if (!KeystoreClient) throw new Error('keystore client is required');

    const { keystore, requestConfig } = config;
    const axiosInstance = createAxiosClient(keystore, requestConfig);
    const requestClient = createRequestClient(axiosInstance);
    const keystoreClient = KeystoreClient(axiosInstance);

    return Object.assign(keystoreClient, requestClient);
  };
