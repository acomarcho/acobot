// An image, shown small. A click opens it big over the page. Escape, the close button, or a click beside the image
// closes that. It is drawn over the page, so a bubble or the message box cannot clip it.
import { X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export function Picture({ src, alt = '', className }: { src: string; alt?: string; className: string }) {
  const popup = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (open && !popup.current?.open) popup.current?.showModal();
  }, [open]);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={alt ? `View ${alt}` : 'View image'}
        className="block w-full max-w-3xl"
      >
        <img src={src} alt={alt} className={`cursor-zoom-in ${className}`} />
      </button>
      {open &&
        createPortal(
          <dialog
            ref={popup}
            aria-label={alt ? `Image: ${alt}` : 'Image preview'}
            onClose={() => setOpen(false)}
            onClick={(e) => e.target === popup.current && popup.current?.close()}
            className="size-full max-h-none max-w-none items-center justify-center bg-black/80 p-4 open:flex"
          >
            <img src={src} alt={alt || 'Image'} className="max-h-full max-w-full rounded-md object-contain" />
            <button
              type="button"
              aria-label="Close"
              onClick={() => popup.current?.close()}
              className="absolute top-3 right-3 grid size-9 place-items-center rounded-full bg-black/60 text-white hover:bg-black"
            >
              <X size={18} />
            </button>
          </dialog>,
          document.body,
        )}
    </>
  );
}
