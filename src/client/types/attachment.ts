export interface AttachmentResponse {
  type: 'attachment';
  attachment_id: string;
  upload_url: string;
  view_url: string;
  created_at: string;
}

export type AttachmentUploadData = File | Blob | Buffer | Uint8Array | ArrayBuffer | NodeJS.ReadableStream | ReadableStream<Uint8Array>;

export interface AttachmentUploadOptions {
  timeout?: number;
  /** Overrides the File or Blob MIME type. Defaults to application/octet-stream for untyped data. */
  contentType?: string;
  signal?: AbortSignal;
}
