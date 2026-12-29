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
  const createAttachment = (): Promise<AttachmentResponse> => axiosInstance.post<unknown, AttachmentResponse>(`/attachments`);

  const uploadAttachmentTo = (uploadURL: string, file: AttachmentUploadData, options: AttachmentUploadOptions = {}): Promise<any> =>
    axios.create()({
      url: uploadURL,
      method: 'PUT',
      // Axios's Node HTTP adapter only accepts Node streams. Fetch can stream Web bodies directly.
      ...(typeof ReadableStream !== 'undefined' && file instanceof ReadableStream ? { adapter: 'fetch' } : {}),
      data: uploadBody(file),
      headers: {
        'x-amz-acl': 'public-read',
        'Content-Type': options.contentType ?? 'application/octet-stream',
      },
      timeout: options.timeout ?? DefaultAttachmentUploadTimeout,
      signal: options.signal,
      maxContentLength: DefaultAttachmentMaxBytes,
      maxBodyLength: DefaultAttachmentMaxBytes,
    });

  return {
    /** Get a specific attachment by attachmentID */
    fetch: async (attachmentID: string): Promise<AttachmentResponse> => axiosInstance.get<unknown, AttachmentResponse>(`/attachments/${uuidParam(attachmentID, 'attachment')}`),

    /** Create a new attachment before upload it */
    create: createAttachment,

    /** Upload a attachment */
    upload: async (file: AttachmentUploadData, options?: AttachmentUploadOptions) => {
      const { view_url, upload_url, attachment_id } = await createAttachment();
      if (!upload_url) throw new Error('No upload URL');

      await uploadAttachmentTo(upload_url, file, options);
      return { view_url, attachment_id };
    },
  };
};

export const AttachmentClient = buildClient(AttachmentKeystoreClient);

export default AttachmentClient;
