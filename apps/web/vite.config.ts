import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { defineConfig, type Plugin } from 'vite';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';

/** Сжатые копии файлов сборки: сервер отдаёт их сразу, не тратя процессор на каждый запрос. */
const precompress = (): Plugin => ({
  name: 'precompress',
  apply: 'build',
  writeBundle(o) {
    const dir = join(o.dir!, 'assets');
    for (const name of readdirSync(dir)) {
      if (!/\.(js|css|svg|json)$/.test(name)) continue;
      const data = readFileSync(join(dir, name));
      if (data.length < 1024) continue;
      writeFileSync(join(dir, `${name}.br`), brotliCompressSync(data));
      writeFileSync(join(dir, `${name}.gz`), gzipSync(data, { level: 9 }));
    }
  },
});

export default defineConfig({
  plugins: [vue(), tailwindcss(), precompress()],
  // версия интерфейса в сборке: после обновления сервера вкладка со старым интерфейсом видит расхождение
  define: {
    __APP_VERSION__: JSON.stringify(
      readFileSync(new URL('../../VERSION', import.meta.url), 'utf8').trim(),
    ),
  },
  server: { proxy: { '/api': 'http://127.0.0.1:8080' } },
  build: {
    outDir: 'dist',
    sourcemap: false,
    // шрифты отдаются отдельными файлами: data:-ссылки запрещены политикой содержимого (CSP font-src → 'self')
    assetsInlineLimit: (file) => (file.endsWith('.woff2') ? false : undefined),
  },
});
