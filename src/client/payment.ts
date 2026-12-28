import type { AxiosInstance } from 'axios';
import type { PaymentRequestResponse, RawTransactionRequest, TransferRequest } from './types';
import { buildClient } from './utils/client';

export const PaymentBaseClient = (axiosInstance: AxiosInstance) => ({
  // Generate code id for transaction/transfer or verify payments by trace id
  payment: (params: TransferRequest | RawTransactionRequest) => axiosInstance.post<unknown, PaymentRequestResponse>('/payments', params),
});

export const PaymentClient = buildClient(PaymentBaseClient);

export default PaymentClient;
