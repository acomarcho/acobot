// Whether a chat keeps following the reply as it streams in, after the reader's view moved from `lastTop` to
// `top`. Any move up stops it, however small (a trackpad moves a few pixels at a time). The bottom keeps moving
// while the reply streams, so coming down near it is enough to start again. Moving up at the very bottom is the
// page getting shorter, not the reader.
export function follows(was: boolean, top: number, lastTop: number, fromBottom: number) {
  if (top > lastTop && fromBottom < 120) return true;
  if (top < lastTop && fromBottom >= 2) return false;
  return was;
}

// A message another chat sent starts "From acobot chat <id>:", so in a list they would all look the same.
// The list shows the message itself and says where it came from.
export function markerPreview(text: string) {
  const header = /^From acobot chat \S+:\n/.exec(text);
  return { relayed: !!header, text: text.slice(header?.[0].length ?? 0).trim() || 'Attachment' };
}

export function markerWindow<T>(markers: T[], active: number, count: number) {
  const start = Math.max(0, Math.min(active - Math.floor(count / 2), markers.length - count));
  return markers.slice(start, start + count);
}
