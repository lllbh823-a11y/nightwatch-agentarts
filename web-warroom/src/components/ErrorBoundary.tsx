import { Component } from 'react'
import type { ReactNode } from 'react'
import { AlertCircle } from 'lucide-react'

export class ErrorBoundary extends Component<{ children: ReactNode; label: string; resetKey?: string }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidUpdate(previous: Readonly<typeof this.props>) {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) this.setState({ failed: false })
  }

  render() {
    if (!this.state.failed) return this.props.children
    return <section className="panel panel-error" aria-label={this.props.label}>
      <p role="alert"><AlertCircle size={18} />{this.props.label}暂时无法显示。</p>
      <button className="button" onClick={() => this.setState({ failed: false })}>重试显示</button>
    </section>
  }
}
