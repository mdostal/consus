/**
 * PANT-3298 (consus#231): files on conversation messages, web side.
 *
 * A file is uploaded the moment it is pasted, dropped or picked
 * (POST /api/drafts/:itemType/:itemId/attachments), so it waits on the
 * server with the draft text and survives a closed tab. Sending names it in
 * `attachmentIds`. The server decides each file's type; this side only
 * renders what it says.
 */

/** A file on a message, or waiting in a compose box. */
export interface MessageAttachment {
  id: string;
  fileName: string;
  mimeType: string;
  size: number;
  createdAt: string;
  /** Same-origin path: /api/attachments/:id. */
  path: string;
  /** Absolute URL for agents; the UI uses `path`. */
  url?: string;
}

/** Same allowlist the server enforces; the picker offers only these. */
export const ACCEPTED_FILE_TYPES = ".png,.jpg,.jpeg,.gif,.webp,.pdf,.txt,.md,.csv,.json,.zip";

const INLINE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export function isInlineImage(mimeType: string): boolean {
  return INLINE_IMAGE_TYPES.has(mimeType);
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const EXT_FOR_TYPE: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

/**
 * A pasted screenshot has no real name ("image.png" in Chrome, "" in some
 * browsers). Give it one that says what it is and doesn't collide; the
 * server still takes the type from the extension, so it must match.
 */
export function namePastedFile(file: File, now = new Date()): File {
  const generic = !file.name || /^image\.(png|jpe?g|gif|webp)$/i.test(file.name);
  if (!generic) return file;
  const ext = EXT_FOR_TYPE[file.type] ?? file.name.split(".").pop() ?? "png";
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  return new File([file], `pasted-${stamp}.${ext}`, { type: file.type });
}

/** Uploads one file to a conversation's compose box. */
export async function uploadPendingFile(draftUrl: string, file: File, actor: string): Promise<MessageAttachment> {
  const form = new FormData();
  // The actor field goes before the file part; the server reads fields in
  // stream order.
  form.append("actor", actor);
  form.append("file", file, file.name);
  const res = await fetch(`${draftUrl}/attachments`, { method: "POST", body: form });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(res.status === 413 ? "file is over 10 MB" : (err.error ?? `HTTP ${res.status}`));
  }
  return (await res.json()) as MessageAttachment;
}

/** The files of one sent message: images inline (click opens full size), other files as links. */
export function MessageAttachments({ attachments }: { attachments: MessageAttachment[] | undefined }) {
  if (!attachments?.length) return null;
  return (
    <ul className="message-files" aria-label="Files">
      {attachments.map((a) =>
        isInlineImage(a.mimeType) ? (
          <li key={a.id} className="message-files__image">
            <a href={a.path} target="_blank" rel="noreferrer" title={`Open ${a.fileName} full size`}>
              <img src={a.path} alt={a.fileName} loading="lazy" />
            </a>
          </li>
        ) : (
          <li key={a.id} className="message-files__file">
            <a href={a.path} target="_blank" rel="noreferrer" download={a.fileName}>
              {a.fileName}
            </a>{" "}
            <span className="message-files__size">{formatSize(a.size)}</span>
          </li>
        ),
      )}
    </ul>
  );
}
