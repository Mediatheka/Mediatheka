import { defineConfig, loadEnv, type ProxyOptions } from 'vite';
import react from '@vitejs/plugin-react-swc';
import checker from 'vite-plugin-checker';
import tailwindcss from '@tailwindcss/vite';
import { hostname } from 'node:os';
import { fileURLToPath, URL } from 'node:url';

// `npm run dev:test` proxies to a deployed instance (MEDIATHEKA_DEV_TARGET) with the API token from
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
  const env = loadEnv(mode, process.cwd(), 'MEDIATHEKA_DEV_');
  const target = env.MEDIATHEKA_DEV_TARGET;
  const token = env.MEDIATHEKA_DEV_TOKEN;
  if (target && !token) {
    throw new Error(
      'Set MEDIATHEKA_DEV_TOKEN in frontend/.env.local to your API token on ' + target,
    );
  }
  const proxy = target && token ? remoteProxy(target, token) : undefined;
  // Browsers send the host in lower case, whatever case the machine's name has.
  const host = hostname().toLowerCase();
  // `npm run dev:fixtures` targets the local fixture server, which also serves its sample images
  // and media under /__preview__.
  const fixtures = Boolean(target) && new URL(target).hostname === '127.0.0.1';

  return {
    plugins: [react(), tailwindcss(), checker({ typescript: true })],
    base: '/',
    resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
    // Same-origin requests through the proxy instead of a local backend on port 8000.
    define: proxy ? { 'import.meta.env.VITE_API_URL': JSON.stringify('') } : {},
    server: {
      host: true,
      // fs.deny replaces Vite's list. Preserve its defaults and protect older local snapshots.
      fs: {
        deny: [
          '.env',
          '.env.*',
          '*.{crt,pem,key,p12,pfx,cer,der}',
          '.npmrc',
          '.yarnrc.yml',
          '**/.git/**',
          '**/.dev-data/**',
        ],
      },
      // By IP and by this machine's own names only: keeps Vite's DNS-rebinding guard, which matters
      // more here because requests carry the token.
      allowedHosts: proxy ? [host, `${host.replace(/\.local$/, '')}.local`] : undefined,
      port: 3000,
      strictPort: Boolean(proxy),
      proxy: proxy
        ? { '/api': proxy, '/media': proxy, ...(fixtures ? { '/__preview__': proxy } : {}) }
        : undefined,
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
