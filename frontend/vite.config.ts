import { defineConfig, loadEnv, type ProxyOptions } from 'vite';
import react from '@vitejs/plugin-react-swc';
import checker from 'vite-plugin-checker';
import tailwindcss from '@tailwindcss/vite';
import { hostname } from 'node:os';
import { fileURLToPath, URL } from 'node:url';

// `npm run dev:test` proxies to a deployed instance (ARCHIVAR_DEV_TARGET) with the API token from
// .env.local. The token is added on the dev server and never shipped to the browser. The server is
// reachable on the LAN, so everyone there acts with that account's rights through it.
function remoteProxy(target: string, token: string): ProxyOptions {
  return {
    target,
    changeOrigin: true,
    secure: true,
    configure: proxy => {
      proxy.on('proxyReq', request => {
        for (const header of ['cookie', 'origin', 'referer']) request.removeHeader(header);
        request.setHeader('Authorization', `Token ${token}`);
      });
      proxy.on('proxyRes', response => {
        delete response.headers['set-cookie'];
      });
    },
  };
}

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'ARCHIVAR_DEV_');
  const target = env.ARCHIVAR_DEV_TARGET;
  const token = env.ARCHIVAR_DEV_TOKEN;
  if (target && !token) {
    throw new Error('Set ARCHIVAR_DEV_TOKEN in frontend/.env.local to your API token on ' + target);
  }
  const proxy = target && token ? remoteProxy(target, token) : undefined;

  return {
    plugins: [react(), tailwindcss(), checker({ typescript: true })],
    base: '/',
    resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
    // Same-origin requests through the proxy instead of a local backend on port 8000.
    define: proxy ? { 'import.meta.env.VITE_API_URL': JSON.stringify('') } : {},
    server: {
      host: true,
      // By IP and by this machine's own names only: keeps Vite's DNS-rebinding guard, which matters
      // more here because requests carry the token.
      allowedHosts: proxy ? [hostname(), `${hostname().replace(/\.local$/, '')}.local`] : undefined,
      port: 3000,
      strictPort: Boolean(proxy),
      proxy: proxy ? { '/api': proxy, '/media': proxy } : undefined,
      watch: {
        usePolling: true,
      },
    },
    build: {
      sourcemap: true,
      outDir: 'dist',
      assetsDir: 'assets',
      // Keep bundled fonts compatible with font-src 'self'.
      assetsInlineLimit: file => (/\.woff2?$/.test(file) ? false : undefined),
      manifest: true,
      rollupOptions: {
        input: 'index.html',
        output: {
          entryFileNames: 'assets/[name].[hash].js',
          chunkFileNames: 'assets/[name].[hash].js',
          assetFileNames: 'assets/[name].[hash].[ext]',
        },
      },
    },
  };
});
