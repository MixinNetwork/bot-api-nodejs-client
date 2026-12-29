import axios from 'axios';
import type { AxiosInstance } from 'axios';
import type { AttachmentResponse, AttachmentUploadData, AttachmentUploadOptions } from './types/attachment';
import { buildClient } from './utils/client';
import { uuidParam } from './utils/path';

const DefaultAttachmentMaxBytes = 2147483648;
const DefaultAttachmentUploadTimeout = 60000;

const uploadBody = (file: AttachmentUploadData) => {
  // Axios sends the entire backing buffer for typed arrays, but respects Node Buffer slices.
  if (!ArrayBuffer.isView(file) || file.byteLength === file.buffer.byteLength || (typeof Buffer !== 'undefined' && Buffer.isBuffer(file))) return file;
  return new Uint8Array(file).buffer;
};

export const AttachmentKeystoreClient = (axiosInstance: AxiosInstance) => {
  const createAttachment = (signal?: AbortSignal): Promise<AttachmentResponse> => axiosInstance.post<unknown, AttachmentResponse>('/attachments', undefined, { signal });

  const uploadAttachmentTo = (uploadURL: string, file: AttachmentUploadData, options: AttachmentUploadOptions) => {
    const blob = typeof Blob !== 'undefined' && file instanceof Blob ? file : undefined;
    const contentType = options.contentType?.trim() || blob?.type || 'application/octet-stream';
    // Axios's Node adapter replaces Content-Type with the Blob's type, including for File.
    const data = blob && blob.type !== contentType ? blob.slice(0, blob.size, contentType) : uploadBody(file);

    return axios.create()({
      url: uploadURL,
      method: 'PUT',
      // Axios's Node HTTP adapter only accepts Node streams. Fetch can stream Web bodies directly.
      ...(typeof ReadableStream !== 'undefined' && file instanceof ReadableStream ? { adapter: 'fetch' } : {}),
      data,
      headers: {
        'x-amz-acl': 'public-read',
        'Content-Type': contentType,
      },
      timeout: options.timeout ?? DefaultAttachmentUploadTimeout,
      signal: options.signal,
      maxContentLength: DefaultAttachmentMaxBytes,
      maxBodyLength: DefaultAttachmentMaxBytes,
    });
  };

  return {
    /** Get a specific attachment by attachmentID */
    fetch: async (attachmentID: string): Promise<AttachmentResponse> => axiosInstance.get<unknown, AttachmentResponse>(`/attachments/${uuidParam(attachmentID, 'attachment')}`),

    /** Create a new attachment before upload it */
    create: () => createAttachment(),

    /** Upload a attachment */
    upload: async (file: AttachmentUploadData, options: AttachmentUploadOptions = {}) => {
      const uploadOptions = { ...options };
      const { signal } = uploadOptions;
      if (signal?.aborted) throw new axios.CanceledError();
      const { view_url, upload_url, attachment_id } = await createAttachment(signal);
      if (signal?.aborted) throw new axios.CanceledError();
      if (!upload_url) throw new Error('No upload URL');

      await uploadAttachmentTo(upload_url, file, uploadOptions);
      return { view_url, attachment_id };
    },
  };
};

export const AttachmentClient = buildClient(AttachmentKeystoreClient);

export default AttachmentClient;
