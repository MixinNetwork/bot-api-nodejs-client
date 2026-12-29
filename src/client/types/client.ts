import { AxiosInstance, AxiosRequestConfig } from 'axios';
import type { Keystore } from './keystore';

export interface RequestConfig extends Partial<
  Pick<AxiosRequestConfig, 'baseURL' | 'headers' | 'timeout' | 'httpAgent' | 'httpsAgent' | 'onDownloadProgress' | 'onUploadProgress' | 'proxy'>
> {
  /** User-Agent header for HTTP requests made by this client. */
  userAgent?: string;
  responseCallback?: (rep: unknown) => void; // deprecated
  errorMap?: (error: any) => void;
  retry?: number;
}

export interface PublicHTTPConfig {
  keystore?: Keystore;
  requestConfig?: RequestConfig;
}

export interface HTTPConfig {
  keystore: Keystore;
  requestConfig?: RequestConfig;
}

export interface BaseClient<KeystoreReturnType> {
  (config: HTTPConfig): KeystoreReturnType & RequestClient;
}

export interface PublicBaseClient<KeystoreReturnType> {
  (config?: PublicHTTPConfig): KeystoreReturnType & RequestClient;
}

export type KeystoreClient<KeystoreReturnType extends object> = (axiosInstance: AxiosInstance, keystore: Keystore) => KeystoreReturnType;
export type BaseInnerClient<KeystoreReturnType extends object> = (axiosInstance: AxiosInstance) => KeystoreReturnType;
export type UnionKeystoreClient<KeystoreReturnType extends object> = BaseInnerClient<KeystoreReturnType> | KeystoreClient<KeystoreReturnType>;

export interface BuildClient {
  <KeystoreReturnType extends object>(KeystoreClient: UnionKeystoreClient<KeystoreReturnType>): BaseClient<KeystoreReturnType>;
}

export interface BuildPublicClient {
  <KeystoreReturnType extends object>(KeystoreClient: BaseInnerClient<KeystoreReturnType>): PublicBaseClient<KeystoreReturnType>;
}

export type GenericRequestConfig = Partial<
  Pick<
    AxiosRequestConfig<unknown>,
    'url' | 'method' | 'data' | 'params' | 'headers' | 'proxy' | 'httpAgent' | 'httpsAgent' | 'cancelToken' | 'baseURL' | 'onDownloadProgress' | 'onUploadProgress'
  >
>;

export interface RequestClient {
  /** Sends an optional JSON body. Use the attachment client for file uploads. */
  httpRequest: <T>(config: GenericRequestConfig) => Promise<T>;
}
