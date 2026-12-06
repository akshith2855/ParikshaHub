import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/svc/identity': {
        target: process.env.VITE_IDENTITY_URL ?? 'http://127.0.0.1:4001',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/svc\/identity/, ''),
      },
      '/svc/payments': {
        target: process.env.VITE_PAYMENTS_URL ?? 'http://127.0.0.1:4002',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/svc\/payments/, ''),
      },
      '/svc/exam-ops': {
        target: process.env.VITE_EXAM_OPS_URL ?? 'http://127.0.0.1:4003',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/svc\/exam-ops/, ''),
      },
      '/svc/assessment': {
        target: process.env.VITE_ASSESSMENT_URL ?? 'http://127.0.0.1:4004',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/svc\/assessment/, ''),
      },
      '/svc/notifications': {
        target: process.env.VITE_NOTIFICATIONS_URL ?? 'http://127.0.0.1:4005',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/svc\/notifications/, ''),
      },
    },
  },
});
