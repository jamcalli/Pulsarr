import { ImageZoom } from 'fumadocs-ui/components/image-zoom'
import defaultMdxComponents from 'fumadocs-ui/mdx'
import type { MDXComponents } from 'mdx/types'
import { CalloutContainer, CalloutDescription } from '@/components/callout'
import { AlertTitle } from '@/components/ui/alert'

export function getMDXComponents(components?: MDXComponents) {
  return {
    ...defaultMdxComponents,
    CalloutContainer,
    CalloutTitle: AlertTitle,
    CalloutDescription,
    img: ({ src, ...props }) => (
      <ImageZoom src={src instanceof Blob ? undefined : src} {...props} />
    ),
    ...components,
  } satisfies MDXComponents
}

export const useMDXComponents = getMDXComponents

declare global {
  type MDXProvidedComponents = ReturnType<typeof getMDXComponents>
}
