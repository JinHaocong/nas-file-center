import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => ({
  base: mode === 'demo' ? '/nas-file-center/' : '/',
  plugins: [react(), {
    name: 'static-demo-entry',
    transformIndexHtml: {
      order: 'pre',
      handler: html => html.replace('/src/main.tsx', '/src/demo/entry.ts'),
    },
    apply: () => mode === 'demo',
  }, {
    name: 'static-demo-content-security-policy',
    apply: 'build',
    transformIndexHtml: () => mode === 'demo' ? [{
      tag: 'meta', injectTo: 'head-prepend', attrs: {
        'http-equiv': 'Content-Security-Policy',
        content: "default-src 'self'; connect-src 'self'; img-src 'self' blob: data:; " +
          "media-src 'self' blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; form-action 'none'; base-uri 'none'",
      },
    }] : [],
  }],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 3000,
    proxy: mode === 'demo' ? undefined : {
      '/api': {
        target: 'http://127.0.0.1:8080',
        changeOrigin: true,
      },
      '/health': {
        target: 'http://127.0.0.1:8080',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: mode === 'demo' ? 'dist-demo' : 'dist',
    sourcemap: false,
    chunkSizeWarningLimit: 1500,
    rollupOptions: {
      output: {
        manualChunks: {
          'vendor-react': ['react', 'react-dom', 'react-router-dom'],
          'vendor-icons': ['lucide-react'],
          'vendor-query': ['@tanstack/react-query', 'dayjs'],
        },
      },
    },
  },
}));
