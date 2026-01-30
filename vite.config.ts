
import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import crypto from 'crypto'

// POLYFILL: Node 16 compatibility for Vite 4+
if (typeof globalThis.crypto === 'undefined') {
  // @ts-ignore
  globalThis.crypto = {
    getRandomValues: (arr: any) => crypto.randomFillSync(arr)
  }
}

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, (process as any).cwd(), '');
  
  // robust key detection
  const apiKey = env.API_KEY || env.VITE_API_KEY || env.GEMINI_API_KEY || '';

  return {
    plugins: [react()],
    define: {
      'process.env.API_KEY': JSON.stringify(apiKey),
      'process.env': {}, // Prevent "process is not defined" crashes
    },
    server: {
      strictPort: false,
    }
  }
})
