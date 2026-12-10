import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App.tsx'
import { ErrorBoundary } from './components/ErrorBoundary.tsx'
import './styles/fonts/fonts.css'
import './styles/theme.css'

createRoot(document.getElementById('root')!).render(<StrictMode><ErrorBoundary label="作战室"><App /></ErrorBoundary></StrictMode>)
