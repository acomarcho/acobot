// Getting a file from this device to the server, where the agent can read it.
import { FILE_MAX_BYTES, FILES_PATH, imageType, type FileRef } from '@acobot/shared';
import { endpoint } from './machines';

// Pictures sent from this page, by file id, so it can show them without downloading them again. The address only works
// in this page, so it must not be saved or sent.
const sent = new Map<string, string>();
export const fileUrl = (id: string, owner: string) => sent.get(id) ?? endpoint(owner, `${FILES_PATH}/${id}`);
export const isImage = (name: string) => imageType(name) !== undefined;

// Sends one file as it is and gives back what the server stored.
export async function uploadFile(file: File, owner: string): Promise<FileRef> {
  if (file.size > FILE_MAX_BYTES) throw new Error(`${file.name} is bigger than 50MB.`);
  // A copy, because the browser stops showing a picked file once it is changed or deleted on this device.
  const type = imageType(file.name);
  const picture = type && new Blob([await file.arrayBuffer()], { type });
  const res = await fetch(endpoint(owner, FILES_PATH), {
    method: 'POST',
    body: picture || file,
    headers: { 'x-file-name': encodeURIComponent(file.name) },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  if (picture) sent.set(data.id, URL.createObjectURL(picture));
  return data;
}
