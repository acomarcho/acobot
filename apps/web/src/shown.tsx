// Files a bot shows in a reply, by writing `![name](path)`. An image shows as an image. An HTML page the bot made is an
// artifact and shows as a card (see artifacts.tsx). Any other page runs in a sandboxed frame, and any other shown kind
// falls back to an image view. The path is pointed at the app's own route, which reads the file and decides how it may
// be served.
import { useContext, type ComponentProps } from 'react';
import { defaultComponents, defaultRehypePlugins, type StreamdownProps } from 'streamdown';
import { ArtifactCard, InMessage } from './artifacts';
import { Picture } from './picture';
import { endpoint, useOwner } from './machines';

type RehypePlugins = NonNullable<StreamdownProps['rehypePlugins']>;
type Node = { type: string; tagName?: string; properties?: Record<string, unknown>; children?: Node[] };

const DefaultImage = defaultComponents.img;

export const shownUrl = (path: string) => `/api/shown?path=${encodeURIComponent(path)}`;
export const shownPrefix = () => `${location.origin}/api/shown?`;

// An address with a scheme or a host is not a file path.
const isPath = (src: string) => !/^([a-z][a-z\d+.-]*:|\/\/)/i.test(src) && !src.startsWith('/api/shown');

function pointAt() {
  return (tree: Node) => {
    const visit = (node: Node) => {
      const src = node.properties?.src;
      if (node.tagName === 'img' && typeof src === 'string' && isPath(src)) {
        try {
          node.properties!.src = `${location.origin}${shownUrl(decodeURI(src))}`;
        } catch {
          // A broken escape stays as it is. The browser will not load it, and harden drops it.
        }
      }
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}

// The plugins are made once: Streamdown shares one markdown processor between plugin lists that look the same.
let cached: RehypePlugins | undefined;
export function shownPlugins(): RehypePlugins {
  if (!cached) {
    const [harden, options] = defaultRehypePlugins.harden as [RehypePlugins[number], object];
    cached = [
      [pointAt, {}],
      ...Object.values({
        ...defaultRehypePlugins,
        harden: [
          harden,
          {
            ...options,
            defaultOrigin: location.origin,
            allowedImagePrefixes: [shownPrefix()],
            allowDataImages: false,
          },
        ],
      }),
    ] as RehypePlugins;
  }
  return cached;
}

const pathOf = (src: string) => new URL(src, location.origin).searchParams.get('path') ?? '';

export function ShownFile({ src, alt, ...rest }: ComponentProps<'img'>) {
  const owner = useOwner();
  const { artifacts, live } = useContext(InMessage);
  if (typeof src === 'string' && src.startsWith('streamdown:')) {
    return DefaultImage ? <DefaultImage src={src} alt={alt} {...rest} /> : null;
  }
  if (typeof src !== 'string') return null;
  if (owner && src.startsWith(shownPrefix())) src = endpoint(owner, src.slice(location.origin.length));
  const path = pathOf(src);
  const kind = path.split('.').at(-1)?.toLowerCase();
  const frame = 'block w-full max-w-3xl rounded-lg border border-border';
  if (kind === 'html' || kind === 'htm') {
    // Whether it is an artifact is known once the message is complete. Until then only its card's place is held.
    if (live || artifacts?.[path]) return <ArtifactCard id={artifacts?.[path]} name={alt} />;
    return (
      <span className="my-1 block">
        <iframe
          src={src}
          title={alt || 'Page'}
          sandbox="allow-scripts allow-popups"
          className={`${frame} h-[28rem] bg-white`}
        />
        <a
          href={src}
          target="_blank"
          rel="noopener"
          className="mt-1 inline-block text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
        >
          Open in a new tab
        </a>
      </span>
    );
  }
  return (
    <span className="my-1 block">
      <Picture src={src} alt={alt} className="rounded-lg border border-border bg-card" />
    </span>
  );
}

export const components = { img: ShownFile };
