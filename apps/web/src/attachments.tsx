// The files of a message, being written or sent. However many there are, they take a fixed amount of room: what does
// not fit is behind a "+28" that opens all of them.
import type { FileRef } from '@acobot/shared';
import { File as FileIcon, Trash2, X } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { Draft } from './drafts';
import { Button, Modal, Ring } from './kit';
import { useOwner } from './machines';
import { Picture } from './picture';
import { fileUrl, isImage } from './upload';

type Upload = Draft['uploads'][number];

// Widths in the message box, in px: a picture or the "+28", any other file, and the space between two.
const PICTURE = 56;
const FILE = 128;
const GAP = 8;

// How many tiles fit in one row of `room` px. When not all do, there is room left for the "+28".
export function fitTiles(widths: number[], room: number) {
  if (widths.reduce((sum, width) => sum + width + GAP, -GAP) <= room) return widths.length;
  let left = room - PICTURE;
  return widths.findIndex((width) => (left -= width + GAP) < 0);
}

const More = ({
  count,
  total,
  busy,
  className,
  onClick,
}: {
  count: number;
  total: number;
  busy?: boolean;
  className: string;
  onClick: () => void;
}) => (
  <button
    type="button"
    aria-label={`Show all ${total} files`}
    aria-haspopup="dialog"
    onClick={onClick}
    className={`num flex shrink-0 flex-col items-center justify-center gap-1 border border-border bg-muted text-sm font-medium text-muted-foreground hover:border-strong hover:text-foreground ${className}`}
  >
    +{count}
    {busy && <Ring />}
  </button>
);

// Sits on the corner of a tile. A finger can press a bit beside it.
const Remove = ({ name, onClick }: { name: string; onClick: () => void }) => (
  <button
    type="button"
    aria-label={`Remove ${name}`}
    onClick={onClick}
    className="absolute -top-1.5 -right-1.5 grid size-5 place-items-center rounded-full border border-border bg-card text-muted-foreground after:absolute after:-inset-1.5 hover:border-strong hover:text-foreground"
  >
    <X className="size-3" />
  </button>
);

function Thumb({ file, className }: { file: Upload; className: string }) {
  const owner = useOwner();
  const box = `rounded-md border border-border ${className}`;
  return file.ref ? (
    <Picture src={fileUrl(file.ref.id, owner)} alt={file.name} className={`object-cover ${box}`} />
  ) : (
    <span role="img" aria-label={`Uploading ${file.name}`} className={`grid place-items-center bg-muted ${box}`}>
      <Ring className="size-4 text-muted-foreground" />
    </span>
  );
}

const fileRow = 'flex h-ctl min-w-0 items-center gap-2 rounded-md border border-border px-2.5 text-sm';
function FileLink({ file, className = '' }: { file: FileRef; className?: string }) {
  const owner = useOwner();
  return (
    <a href={fileUrl(file.id, owner)} className={`${fileRow} hover:border-strong ${className}`}>
      <FileIcon className="size-4 shrink-0 text-muted-foreground" />
      <span className="truncate">{file.name}</span>
    </a>
  );
}

// Every file of a message: the pictures in a grid, then the others by name.
function AllFiles({
  files,
  onRemove,
  onClose,
}: {
  files: Upload[];
  onRemove?: (keys: string[]) => void;
  onClose: () => void;
}) {
  const corner = (file: Upload): ReactNode =>
    onRemove && <Remove name={file.name} onClick={() => onRemove([file.key])} />;
  const pictures = files.filter((f) => isImage(f.name));
  const others = files.filter((f) => !isImage(f.name));
  return (
    <Modal
      title={files.length === 1 ? '1 file' : `${files.length} files`}
      onClose={onClose}
      className="w-[min(36rem,calc(100%-2rem))]"
    >
      {() => (
        <>
          <div className="min-h-0 space-y-4 overflow-y-auto p-4">
            {pictures.length > 0 && (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(4rem,1fr))] gap-3">
                {pictures.map((f) => (
                  <span key={f.key} className="relative grid">
                    <Thumb file={f} className="aspect-square w-full" />
                    {corner(f)}
                  </span>
                ))}
              </div>
            )}
            {others.length > 0 && (
              <div className="grid gap-3">
                {others.map((f) => (
                  <span key={f.key} className="relative grid">
                    {f.ref ? (
                      <FileLink file={f.ref} />
                    ) : (
                      <span className={fileRow}>
                        <Ring className="size-4 text-muted-foreground" />
                        <span className="truncate">{f.name}</span>
                      </span>
                    )}
                    {corner(f)}
                  </span>
                ))}
              </div>
            )}
          </div>
          {/* Not a footer: the dialog would put the focus on its button, and Enter would remove everything. */}
          {onRemove && (
            <div className="flex shrink-0 justify-end border-t border-border px-4 py-3">
              <Button tone="danger" onClick={() => onRemove(files.map((f) => f.key))}>
                <Trash2 className="size-3.5" />
                Remove all
              </Button>
            </div>
          )}
        </>
      )}
    </Modal>
  );
}

// What is attached to the message being written, always in one row. Pictures come first, as in the sent message.
export function PendingUploads({ uploads, onRemove }: { uploads: Upload[]; onRemove: (keys: string[]) => void }) {
  const row = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(320);
  const [all, setAll] = useState(false);
  // Measured before the first paint, and again when the box gets wider or narrower.
  useLayoutEffect(() => {
    const el = row.current!;
    const measure = () => setRoom(el.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const files = [...uploads.filter((u) => isImage(u.name)), ...uploads.filter((u) => !isImage(u.name))];
  const fits = fitTiles(
    files.map((u) => (isImage(u.name) ? PICTURE : FILE)),
    room,
  );
  const hidden = files.slice(fits);
  return (
    <div className="px-3 pt-3">
      <div ref={row} className="flex gap-2">
        {files.slice(0, fits).map((u) => (
          <span key={u.key} className="relative shrink-0">
            {isImage(u.name) ? (
              <Thumb file={u} className="size-14" />
            ) : (
              <span className="flex h-14 w-32 items-center gap-2 rounded-md border border-border px-2.5 text-xs">
                {u.ref ? (
                  <FileIcon className="size-4 shrink-0 text-muted-foreground" />
                ) : (
                  <Ring className="size-4 text-muted-foreground" />
                )}
                <span className="line-clamp-2 min-w-0 wrap-anywhere">{u.name}</span>
              </span>
            )}
            <Remove name={u.name} onClick={() => onRemove([u.key])} />
          </span>
        ))}
        {hidden.length > 0 && (
          <More
            count={hidden.length}
            total={uploads.length}
            busy={hidden.some((u) => !u.ref)}
            className="size-14 rounded-md"
            onClick={() => setAll(true)}
          />
        )}
      </div>
      {all && <AllFiles files={uploads} onRemove={onRemove} onClose={() => setAll(false)} />}
    </div>
  );
}

// At most two rows of four pictures, and three other files.
const PICTURES = 8;
const FILES = 3;
const cap = <T,>(list: T[], most: number) => (list.length > most ? list.slice(0, most - 1) : list);

// What was sent with a message. One picture shows big, more of them as a grid.
export function FileChips({ files }: { files: FileRef[] }) {
  const owner = useOwner();
  const [all, setAll] = useState(false);
  const uploads = files.map((ref) => ({ key: ref.id, name: ref.name, ref }));
  const pictures = uploads.filter((f) => isImage(f.name));
  const others = files.filter((f) => !isImage(f.name));
  const shownPictures = cap(pictures, PICTURES);
  const shownOthers = cap(others, FILES);
  const more = (count: number, className: string) =>
    count > 0 && <More count={count} total={files.length} className={className} onClick={() => setAll(true)} />;
  return (
    <div className="flex w-full max-w-[85%] flex-col items-end gap-2">
      {pictures.length === 1 && (
        <Picture
          src={fileUrl(pictures[0].ref.id, owner)}
          alt={pictures[0].name}
          className="max-h-96 rounded-lg border border-border"
        />
      )}
      {pictures.length > 1 && (
        <div
          className="grid w-full justify-end gap-2"
          style={{ gridTemplateColumns: `repeat(${Math.min(pictures.length, 4)}, minmax(0, 8rem))` }}
        >
          {shownPictures.map((f) => (
            <Thumb key={f.key} file={f} className="aspect-square w-full" />
          ))}
          {more(pictures.length - shownPictures.length, 'aspect-square rounded-md')}
        </div>
      )}
      {others.length > 0 && (
        <div className="flex max-w-full flex-wrap justify-end gap-2">
          {shownOthers.map((f) => (
            <FileLink key={f.id} file={f} className="max-w-60" />
          ))}
          {more(others.length - shownOthers.length, 'h-ctl rounded-md px-2.5')}
        </div>
      )}
      {all && <AllFiles files={uploads} onClose={() => setAll(false)} />}
    </div>
  );
}
