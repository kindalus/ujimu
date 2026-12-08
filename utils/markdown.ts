import rehypeSanitize, { defaultSchema } from 'rehype-sanitize'
import type { Options as SanitizeSchema } from 'rehype-sanitize'
import rehypeStringify from 'rehype-stringify'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import remarkRehype from 'remark-rehype'
import { unified } from 'unified'

function createProcessor(schema: SanitizeSchema) {
  return unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkRehype, { allowDangerousHtml: false })
    .use(rehypeSanitize, schema)
    .use(rehypeStringify)
}

const markdownProcessor = createProcessor(defaultSchema)
// Source excerpts never load images, so no third-party host is contacted.
const excerptProcessor = createProcessor({
  ...defaultSchema,
  tagNames: (defaultSchema.tagNames ?? []).filter((tagName) => tagName !== 'img')
})

function render(processor: ReturnType<typeof createProcessor>, markdown: string): string {
  const input = markdown.trim()
  return input ? String(processor.processSync(input)) : ''
}

export function renderMarkdownToSafeHtml(markdown: string): string {
  return render(markdownProcessor, markdown)
}

export function renderExcerptToSafeHtml(markdown: string): string {
  return render(excerptProcessor, markdown)
}
