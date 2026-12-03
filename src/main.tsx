import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { useStore } from './store'
import './styles.css'

/**
 * 按界面语言作为 key 重挂载整棵组件树：
 * 文案采用模块级 t()（无需层层传 hook），切换语言时靠重挂载一次性重译全部文本。
 * 重挂载只影响视图层，连接/对话/结果等状态均在 zustand store 中，不会丢失。
 */
function Root() {
  const locale = useStore((s) => s.locale)
  return <App key={locale} />
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <Root />
  </React.StrictMode>
)
