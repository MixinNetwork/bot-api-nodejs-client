import axios from 'axios';
import type { AxiosInstance } from 'axios';
import type { AttachmentResponse } from './types/attachment';
import { buildClient } from './utils/client';
import { uuidParam } from './utils/path';

export const AttachmentKeystoreClient = (axiosInstance: AxiosInstance) => {
  const createAttachment = (): Promise<AttachmentResponse> => axiosInstance.post<unknown, AttachmentResponse>(`/attachments`);

  const uploadAttachmentTo = (uploadURL: string, file: File): Promise<any> =>
    axios.create()({
      url: uploadURL,
      method: 'PUT',
      data: file,
      headers: {
        'x-amz-acl': 'public-read',
        'Content-Type': 'application/octet-stream',
      },
      maxContentLength: 2147483648,
    });

  return {
    /** Get a specific attachment by attachmentID */
    fetch: async (attachmentID: string): Promise<AttachmentResponse> => axiosInstance.get<unknown, AttachmentResponse>(`/attachments/${uuidParam(attachmentID, 'attachment')}`),

    /** Create a new attachment before upload it */
    create: createAttachment,

    /** Upload a attachment */
    upload: async (file: File) => {
      const { view_url, upload_url, attachment_id } = await createAttachment();
      if (!upload_url) throw new Error('No upload URL');

      await uploadAttachmentTo(upload_url, file);
      return { view_url, attachment_id };
    },
  };
};

export const AttachmentClient = buildClient(AttachmentKeystoreClient);

export default AttachmentClient;
