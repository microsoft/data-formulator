import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react-swc';
import path from 'path';
import { dfReactRuntime } from './vite-plugins/dfReactRuntime';

// Get port from environment variable with fallback to 5567
const apiPort = process.env.API_PORT || 5567;

export default defineConfig({
  plugins: [react(), dfReactRuntime({ root: __dirname, flintChartLocal: process.env.FLINT_CHART_LOCAL })],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      // Advanced dev only: point `flint-chart` at a local checkout for HMR co-dev.
      //   FLINT_CHART_LOCAL=../flint-chart/packages/flint-js/src yarn start
      // Unset (default) → the bare `flint-chart` import resolves to the installed npm package.
      ...(process.env.FLINT_CHART_LOCAL
        ? { 'flint-chart': path.resolve(__dirname, process.env.FLINT_CHART_LOCAL) }
        : {}),
    },
    // Keep a single copy of React and Flint's (optional) peer deps.
    dedupe: ['react', 'react-dom', 'vega', 'vega-lite', 'echarts', 'chart.js'],
  },
  build: {
    outDir: path.join(__dirname, 'py-src', 'data_formulator', "dist"),
    rollupOptions: {
      output: {
        entryFileNames: `DataFormulator.js`,  // specific name for the main JS bundle
        chunkFileNames: `assets/[name]-[hash].js`, // keep default naming for chunks
        assetFileNames: `assets/[name]-[hash].[ext]`, // keep default naming for other assets
        manualChunks: {
          // Separate vendor chunks for better caching and parallel loading
          'vendor-react': ['react', 'react-dom', 'react-redux', 'redux', '@reduxjs/toolkit'],
          'vendor-mui': ['@mui/material', '@mui/icons-material', '@emotion/react', '@emotion/styled'],
          'vendor-vega': ['vega', 'vega-lite', 'vega-embed'],
          'vendor-d3': ['d3'],
          'vendor-utils': ['lodash', 'localforage', 'dompurify'],
          'vendor-editor': ['prismjs'],
          'vendor-markdown': ['markdown-to-jsx', 'katex', 'react-katex'],
          'vendor-misc': ['exceljs', 'html2canvas', 'allotment', 'react-dnd', 'react-dnd-html5-backend', 'react-virtuoso'],
        }
      }
    },
    chunkSizeWarningLimit: 1000, // Warn if chunks exceed 1MB
  },
  server: {
    proxy: {
      '/api/configurations/terminal': {
        target: `http://localhost:${apiPort}`,
        changeOrigin: false,
      },
      '/api/workflows': {
        target: `http://localhost:${apiPort}`,
        changeOrigin: false,
      },
      '/api/agent/analyst-streaming': {
        target: `http://localhost:${apiPort}`,
        changeOrigin: false,
        configure(proxy) {
          // A backend reload can cut off NDJSON after headers. Piping alone leaves the client waiting.
          proxy.on('proxyRes', (upstream, _request, downstream) => {
            upstream.once('close', () => {
              if (!upstream.complete) downstream.destroy();
            });
          });
        },
      },
      // MCP settings check that requests come from the app's own origin; OAuth also redirects back here.
      '/api/mcp': {
        target: `http://localhost:${apiPort}`,
        changeOrigin: false,
      },
      // The browser's settings and tab focus check for the app's own origin too.
      '/api/browser': {
        target: `http://localhost:${apiPort}`,
        changeOrigin: false,
      },
      // So do sign-ins to data providers.
      '/api/accounts': {
        target: `http://localhost:${apiPort}`,
        changeOrigin: false,
      },
      // So does wormhole session sharing: its codes are secrets.
      '/api/sessions/wormhole': {
        target: `http://localhost:${apiPort}`,
        changeOrigin: false,
      },
      '/api': {
        target: `http://localhost:${apiPort}`,
        changeOrigin: true,
      },
      // A share's phone page and image (only these exact paths: Vite serves /src/… itself).
      '^/s/[A-Za-z0-9_-]+(\\.png)?$': {
        target: `http://localhost:${apiPort}`,
        changeOrigin: false,
      },
      '/auth/callback': {
        target: `http://localhost:${apiPort}`,
        changeOrigin: true,
      }
    }
  }
});
