import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

const offlineJsonModules: Plugin = {
  name: 'nightwatch-offline-json-modules',
  apply: 'serve',
  enforce: 'pre',
  transform(source, id) {
    if (!id.endsWith('/src/services/mockEngine.ts')) return
    // Vite serves JSON as JavaScript in dev. Keep the attributes in source for Node.
    return source.replace(/(import\('\.\/offline[A-Za-z0-9]+\.json'), \{ with: \{ type: 'json' \} \}\)/g, '$1)')
  },
}

export default defineConfig({
  plugins: [offlineJsonModules, react()],
  build: {
    rollupOptions: { output: { manualChunks: { motion: ['gsap', 'gsap/Flip'] } } },
  },
})
