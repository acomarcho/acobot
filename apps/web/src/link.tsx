// A link in a reply. A plain click shows where it goes first, to copy or open. It is a real link, so Ctrl or Cmd click
// and the middle button open a new tab as they do anywhere else.
import { Check, Copy, ExternalLink } from 'lucide-react';
import { useState, type ComponentProps } from 'react';
import { createPortal } from 'react-dom';
import { Button, Kbd, MOD, Modal, ModalFooter, notify } from './kit';

export function Link({ href, children }: ComponentProps<'a'>) {
  const [open, setOpen] = useState(false);
  // While a reply is being written, a link can be there before its address is.
  const url = href === 'streamdown:incomplete-link' ? undefined : href;
  return (
    <>
      <a
        href={url}
        target="_blank"
        rel="noreferrer"
        data-streamdown="link"
        className="wrap-anywhere text-primary underline"
        onClick={(event) => {
          if (!url || event.ctrlKey || event.metaKey) return;
          event.preventDefault();
          setOpen(true);
        }}
      >
        {children}
      </a>
      {open && url && createPortal(<LinkDialog url={url} onClose={() => setOpen(false)} />, document.body)}
    </>
  );
}

function LinkDialog({ url, onClose }: { url: string; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <Modal title="Open external link?" onClose={onClose}>
      {(close) => (
        <>
          <p className="max-h-40 overflow-y-auto p-4 font-mono text-sm break-all scroll-thin">{url}</p>
          <ModalFooter>
            <span className="mr-auto text-xs text-muted-foreground pointer-coarse:hidden">
              <Kbd>{MOD.trim()}</Kbd> + click skips this
            </span>
            <Button onClick={() => void navigator.clipboard.writeText(url).then(() => setCopied(true), notify)}>
              {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
              {copied ? 'Copied' : 'Copy link'}
            </Button>
            <Button
              tone="primary"
              onClick={() => {
                window.open(url, '_blank', 'noreferrer');
                close();
              }}
            >
              <ExternalLink className="size-4" /> Open link
            </Button>
          </ModalFooter>
        </>
      )}
    </Modal>
  );
}
