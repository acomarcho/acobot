// Getting a file from this device to the server, where the agent can read it.
import { FILE_MAX_BYTES, FILES_PATH, imageType, type FileRef } from '@acobot/shared';
import { endpoint } from './machines';

export const fileUrl = (id: string, owner: string) => endpoint(owner, `${FILES_PATH}/${id}`);
export const isImage = (name: string) => imageType(name) !== undefined;

// Sends one file as it is and gives back what the server stored.
export async function uploadFile(file: File, owner: string): Promise<FileRef> {
  if (file.size > FILE_MAX_BYTES) throw new Error(`${file.name} is bigger than 50MB.`);
  const res = await fetch(endpoint(owner, FILES_PATH), {
    method: 'POST',
    body: file,
    headers: { 'x-file-name': encodeURIComponent(file.name) },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}
