import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

/**
 * 轻量 Markdown 渲染器（用于 AI 回复 / 错误分析文本）。
 *
 * - 仅渲染标准 markdown 元素，不启用 rehype-raw，模型输出中的 HTML 会被转义，避免 XSS。
 * - 链接统一新窗口打开。
 * - 段落保留模型输出中的单换行（.white-space: pre-wrap），
 *   因为 AI 分析文本常用单换行分段，而非空行。
 */
export function Markdown({ text, className }: { text: string; className?: string }) {
  return (
    <div className={'md' + (className ? ' ' + className : '')}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noreferrer noopener">
              {children}
            </a>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
}
